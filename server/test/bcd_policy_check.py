"""Builds a small registry hive shaped like a BCD store and runs bcd_policy() from vme-guestnet.py against it.
Needs python3-hivex. guestfs is not needed: its hivex calls are mapped onto the hivex module here."""
import importlib.util
import os
import shutil
import struct
import sys
import tempfile

import hivex

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('guestnet', os.path.join(HERE, '..', 'scripts', 'vme-guestnet.py'))
gn = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gn)


def cell(data):
    size = (4 + len(data) + 7) & ~7
    return struct.pack('<i', -size) + data + b'\0' * (size - 4 - len(data))


def empty_hive(path):
    """regf header, one hbin with a root key and a security cell; hivex fills in the rest."""
    hb = bytearray(b'hbin' + struct.pack('<III', 0, 0x1000, 0) + b'\0' * 16)
    root_off, name = len(hb), b'ROOT'
    sk_off = root_off + ((4 + 0x4c + len(name) + 7) & ~7)
    nk = b'nk' + struct.pack('<H', 0x2c) + b'\0' * 8 + struct.pack('<II', 0, 0xffffffff) + struct.pack('<IIII', 0, 0, 0xffffffff, 0xffffffff)
    nk += struct.pack('<IIII', 0, 0xffffffff, sk_off, 0xffffffff) + struct.pack('<IIIII', 0, 0, 0, 0, 0) + struct.pack('<HH', len(name), 0) + name
    hb += cell(nk)
    sd = bytes([1, 0, 0x04, 0x80]) + struct.pack('<IIII', 0, 0, 0, 0)
    hb += cell(b'sk' + struct.pack('<H', 0) + struct.pack('<IIII', sk_off, sk_off, 1, len(sd)) + sd)
    free = 0x1000 - len(hb)
    hb += struct.pack('<i', free) + b'\0' * (free - 4)
    hdr = bytearray(0x1000)
    hdr[0:4] = b'regf'
    struct.pack_into('<II', hdr, 4, 1, 1)
    struct.pack_into('<IIII', hdr, 0x14, 1, 3, 0, 1)
    struct.pack_into('<III', hdr, 0x24, root_off, 0x1000, 1)
    x = 0
    for i in range(0, 0x1fc, 4):
        x ^= struct.unpack_from('<I', hdr, i)[0]
    struct.pack_into('<I', hdr, 0x1fc, x)
    open(path, 'wb').write(bytes(hdr) + bytes(hb))


def bcd(path):
    """Two Windows loaders (one with the policy already at 0, lower-case key name) and the boot manager."""
    empty_hive(path)
    h = hivex.Hivex(path, write=True)
    objs = h.node_add_child(h.root(), 'Objects')
    for guid, typ in (('{default}', 0x10200003), ('{bootmgr}', 0x10100002), ('{winre}', 0x10200003)):
        o = h.node_add_child(objs, guid)
        d = h.node_add_child(o, 'Description')
        h.node_set_value(d, {'key': 'Type', 't': 4, 'value': typ.to_bytes(4, 'little')})
        e = h.node_add_child(o, 'Elements')
        if guid == '{winre}':
            x = h.node_add_child(e, '250000e0')
            h.node_set_value(x, {'key': 'Element', 't': 3, 'value': (0).to_bytes(8, 'little')})
    h.commit(None)


class G:
    """The libguestfs hivex calls bcd_policy() uses, on top of the hivex module."""
    def hivex_open(self, path, write, unsafe): self.h = hivex.Hivex(path, write=write)
    def hivex_root(self): return self.h.root()
    def hivex_node_get_child(self, n, name): return self.h.node_get_child(n, name) or 0
    def hivex_node_children(self, n): return [{'hivex_node_h': c} for c in self.h.node_children(n)]
    def hivex_node_name(self, n): return self.h.node_name(n)
    def hivex_node_values(self, n): return [{'hivex_value_h': v} for v in self.h.node_values(n)]
    def hivex_value_key(self, v): return self.h.value_key(v)
    def hivex_value_type(self, v): return self.h.value_type(v)[0]
    def hivex_value_value(self, v): return self.h.value_value(v)[1]
    def hivex_node_add_child(self, n, name): return self.h.node_add_child(n, name)
    def hivex_node_set_value(self, n, k, t, v): self.h.node_set_value(n, {'key': k, 't': t, 'value': v})
    def hivex_commit(self, _): self.h.commit(None)
    def hivex_close(self): self.h = None
    def exists(self, p): return os.path.exists(p)
    def cp(self, a, b): shutil.copy(a, b)


def main():
    d = tempfile.mkdtemp()
    path = os.path.join(d, 'BCD')
    bcd(path)
    g = G()
    print('changed', gn.bcd_policy(g, path))
    print('again', gn.bcd_policy(g, path))
    if not os.path.exists(path + '.nodelift-bak'):
        sys.exit('no backup written')
    h = hivex.Hivex(path)
    for c in h.node_children(h.node_get_child(h.root(), 'Objects')):
        x = h.node_get_child(h.node_get_child(c, 'Elements'), '250000E0')
        print(h.node_name(c), h.value_value(h.node_get_value(x, 'Element'))[1].hex() if x else None)
    shutil.rmtree(d)


main()
