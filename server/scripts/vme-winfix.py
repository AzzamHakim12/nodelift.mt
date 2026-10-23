#!/usr/bin/python3
"""
Offline boot fix for a converted Windows disk, run on the worker before the image is uploaded.

Windows re-evaluates boot-start drivers at every boot. A VM that booted on VMware (no VirtIO
controller present) gets StartOverride written for vioscsi/viostor, so on VME the storage driver
does not load and Windows stops with INACCESSIBLE_BOOT_DEVICE. This edits the SYSTEM hive inside
the converted image so the VirtIO storage drivers are boot-start again, with the same values the
precheck kit sets on a live system (Register-StorageDriver):

  Start=0, ErrorControl=1, Type=1, ImagePath=System32\\drivers\\<svc>.sys, Group="SCSI miniport"
  (only when empty), StartOverride removed. Every ControlSet00N is fixed.

A driver whose .sys file is not in System32\\drivers is never touched: making a missing driver
boot-start does not help, and installing drivers offline is out of scope here.

Before the first change the hive is copied to SYSTEM.vmm-bak. Only the converted image is opened; the source VM
is never involved.

Usage: vme-winfix.py --disk PATH --format qcow2 [--check] [--san-online]
Prints one JSON object on stdout; progress goes to stderr.
"""
import argparse
import json
import re
import sys

DRIVERS = ('vioscsi', 'viostor')
# VirtIO PCI device IDs: legacy and modern (virtio 1.0) for SCSI and block.
PCI_IDS = {'vioscsi': ('VEN_1AF4&DEV_1004', 'VEN_1AF4&DEV_1048'), 'viostor': ('VEN_1AF4&DEV_1001', 'VEN_1AF4&DEV_1042')}

REG_SZ, REG_EXPAND_SZ, REG_DWORD, REG_MULTI_SZ = 1, 2, 4, 7


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def utf16z(s):
    return (s + '\0').encode('utf-16-le')


def dword(n):
    return int(n).to_bytes(4, 'little')


class Hive:
    def __init__(self, g):
        self.g = g

    # The Python bindings return node/value lists as [{'hivex_node_h': n}] / [{'hivex_value_h': v}].
    def kids(self, node):
        return [c['hivex_node_h'] for c in self.g.hivex_node_children(node)]

    def vals(self, node):
        return [v['hivex_value_h'] for v in self.g.hivex_node_values(node)]

    def child(self, node, name):
        return self.g.hivex_node_get_child(node, name) if node else 0

    def path(self, node, *names):
        for n in names:
            node = self.child(node, n)
            if not node:
                return 0
        return node

    def children(self, node):
        return [(self.g.hivex_node_name(c), c) for c in self.kids(node)] if node else []

    def value(self, node, key):
        """(type, bytes) or None. key '' is the default value."""
        if not node:
            return None
        for v in self.vals(node):
            if self.g.hivex_value_key(v).lower() == key.lower():
                return self.g.hivex_value_type(v), self.g.hivex_value_value(v)
        return None

    def dword(self, node, key):
        v = self.value(node, key)
        if not v or v[0] != REG_DWORD or len(v[1]) < 4:
            return None
        return int.from_bytes(v[1][:4], 'little')

    def text(self, node, key):
        v = self.value(node, key)
        if not v or v[0] not in (REG_SZ, REG_EXPAND_SZ, REG_MULTI_SZ):
            return None
        return v[1].decode('utf-16-le', errors='replace').rstrip('\0')

    def values(self, node):
        out = {}
        for v in self.vals(node):
            t, raw = self.g.hivex_value_type(v), self.g.hivex_value_value(v)
            out[self.g.hivex_value_key(v) or '(default)'] = int.from_bytes(raw[:4], 'little') if t == REG_DWORD and len(raw) >= 4 else raw.hex()
        return out


def find_windows(g):
    """NTFS filesystems holding Windows\\System32\\config\\SYSTEM."""
    found = []
    for dev, fstype in sorted(g.list_filesystems().items()):
        if fstype != 'ntfs':
            continue
        try:
            g.mount_ro(dev, '/')
        except RuntimeError:
            continue
        try:
            hive = g.case_sensitive_path('/windows/system32/config/system')
            if g.is_file(hive):
                kernel = g.case_sensitive_path('/windows/system32/ntoskrnl.exe')
                found.append({'dev': dev, 'hive': hive, 'kernel': g.is_file(kernel)})
        except RuntimeError:
            pass
        finally:
            g.umount_all()
    return found


def mapped(h, root, svc):
    """True/False when the DriverDatabase says whether Windows binds the VirtIO device to svc; None without one."""
    pci = h.path(root, 'DriverDatabase', 'DeviceIds', 'PCI')
    infs = h.path(root, 'DriverDatabase', 'DriverInfFiles')
    if not pci or not infs:
        return None
    for name, node in h.children(pci):
        if not name.upper().startswith(PCI_IDS[svc]):
            continue
        for v in h.vals(node):
            inf = h.g.hivex_value_key(v)
            pkg = h.text(h.child(infs, inf), '') or ''
            if any(p.lower().startswith(svc + '.inf_') for p in pkg.split('\0')):
                return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--disk', required=True)
    ap.add_argument('--format', default='qcow2')
    ap.add_argument('--check', action='store_true', help='read only, report what would change')
    ap.add_argument('--san-online', action='store_true', help='also set the SAN policy to OnlineAll, so data disks come up online')
    a = ap.parse_args()
    out = {'status': 'fail', 'check': a.check, 'warnings': [], 'controlSets': {}, 'changes': []}

    import guestfs
    g = guestfs.GuestFS(python_return_dict=True)
    try:
        g.add_drive_opts(a.disk, format=a.format, readonly=a.check)
        log('Starting the libguestfs appliance...')
        g.launch()

        wins = find_windows(g)
        if not wins:
            out['error'] = 'No NTFS partition with Windows\\System32\\config\\SYSTEM on this disk.'
            return out
        if len(wins) > 1:
            wins = [w for w in wins if w['kernel']] or wins
        if len(wins) > 1:
            out['error'] = 'More than one Windows installation on this disk: ' + ', '.join(w['dev'] for w in wins) + '. Nothing changed.'
            return out
        win = wins[0]
        out['filesystem'] = win['dev']

        if a.check:
            g.mount_ro(win['dev'], '/')
        else:
            try:
                g.mount(win['dev'], '/')
            except RuntimeError as e:
                msg = str(e)
                if re.search(r'hibernat|unclean|Fast Restart|fast startup', msg, re.I):
                    out['error'] = 'The Windows partition is not writable because Windows was not shut down cleanly (hibernate or Fast Startup). Turn off Fast Startup in the source VM and try again.'
                else:
                    out['error'] = 'The Windows partition cannot be mounted for writing: ' + msg
                return out

        hive = win['hive']
        drivers_dir = hive.rsplit('/', 2)[0] + '/drivers'
        files = {}
        for svc in DRIVERS:
            try:
                files[svc] = g.is_file(g.case_sensitive_path(f'{drivers_dir}/{svc}.sys'))
            except RuntimeError:
                files[svc] = False
        out['driverFiles'] = files

        g.hivex_open(hive, write=not a.check, unsafe=False)
        h = Hive(g)
        root = g.hivex_root()
        select = h.child(root, 'Select')
        current = h.dword(select, 'Current') if select else None
        out['current'] = f'ControlSet{current:03d}' if current else None
        sets = [n for n, _ in h.children(root) if re.fullmatch(r'ControlSet\d{3}', n, re.I)]
        if not sets:
            out['error'] = 'The SYSTEM hive has no ControlSet. Nothing changed.'
            g.hivex_close()
            return out

        changed = False
        for cs in sets:
            services = h.path(root, cs, 'Services')
            info = {}
            for svc in DRIVERS:
                node = h.child(services, svc)
                st = {'present': bool(node)}
                if node:
                    so = h.child(node, 'StartOverride')
                    st['before'] = {
                        'Start': h.dword(node, 'Start'), 'ErrorControl': h.dword(node, 'ErrorControl'), 'Type': h.dword(node, 'Type'),
                        'ImagePath': h.text(node, 'ImagePath'), 'Group': h.text(node, 'Group'),
                        'StartOverride': h.values(so) if so else None,
                    }
                    if not files[svc]:
                        st['skipped'] = f'{svc}.sys is not in System32\\drivers'
                    else:
                        todo = []
                        b = st['before']
                        if b['ErrorControl'] != 1:
                            todo.append(('ErrorControl', REG_DWORD, dword(1)))
                        if b['Type'] != 1:
                            todo.append(('Type', REG_DWORD, dword(1)))
                        if not re.search(rf'\\{svc}\.sys$', b['ImagePath'] or '', re.I):
                            todo.append(('ImagePath', REG_EXPAND_SZ, utf16z(f'System32\\drivers\\{svc}.sys')))
                        if not b['Group']:
                            todo.append(('Group', REG_SZ, utf16z('SCSI miniport')))
                        if b['Start'] != 0:
                            todo.append(('Start', REG_DWORD, dword(0)))
                        st['changes'] = [k for k, _, _ in todo] + (['removed StartOverride'] if so else [])
                        if not a.check:
                            for k, t, v in todo:
                                g.hivex_node_set_value(node, k, t, v)
                            if so:
                                g.hivex_node_delete_child(so)
                        if st['changes']:
                            changed = True
                            out['changes'].append(f"{cs}\\{svc}: {', '.join(st['changes'])}")
                info[svc] = st
            out['controlSets'][cs] = info
            # Data disks on a new controller come up Offline under the server default (OfflineShared).
            if a.san_online:
                pm = h.path(root, cs, 'Services', 'partmgr')
                if pm:
                    params = h.child(pm, 'Parameters')
                    before = h.dword(params, 'SanPolicy') if params else None
                    if before != 1:
                        if not a.check:
                            if not params:
                                params = g.hivex_node_add_child(pm, 'Parameters')
                            g.hivex_node_set_value(params, 'SanPolicy', REG_DWORD, dword(1))
                        changed = True
                        out['changes'].append(f"{cs}\\partmgr: SanPolicy {before if before is not None else 'default'} -> 1 (OnlineAll)")

        out['mapped'] = {svc: mapped(h, root, svc) for svc in DRIVERS}
        if changed and not a.check:
            # hivex keeps edits in memory until commit, so the file copied here is still the original.
            backup = hive + '.vmm-bak'
            if not g.exists(backup):
                g.cp(hive, backup)
            out['backup'] = backup
            g.hivex_commit(None)
        g.hivex_close()

        # Verify by reading the hive back: the decision below uses what is on disk, not what was intended.
        if not a.check:
            g.hivex_open(hive, write=False)
            root = g.hivex_root()
            for cs in sets:
                for svc in DRIVERS:
                    node = h.path(root, cs, 'Services', svc)
                    if node and out['controlSets'][cs][svc].get('changes') is not None:
                        out['controlSets'][cs][svc]['after'] = {
                            'Start': h.dword(node, 'Start'), 'StartOverride': bool(h.child(node, 'StartOverride')),
                        }
            g.hivex_close()

        cur = out['current'] if out['current'] in out['controlSets'] else sets[0]
        ready = []
        for svc in DRIVERS:
            st = out['controlSets'][cur][svc]
            if not st['present'] or not files[svc]:
                continue
            if a.check:
                b = st.get('before', {})
                if b.get('Start') == 0 and not b.get('StartOverride'):
                    ready.append(svc)
            elif st.get('after', {}).get('Start') == 0 and not st['after']['StartOverride']:
                ready.append(svc)
        out['ready'] = ready
        for svc in ready:
            if out['mapped'][svc] is False:
                out['warnings'].append(f'{svc}: DriverDatabase does not map the VirtIO PCI IDs to this driver. If VME uses the controller for {svc}, Windows can still fail to boot.')
        if not ready and all(files[d] and out['controlSets'][cur][d]['present'] for d in DRIVERS if files[d]) and any(files.values()):
            st = {d: out['controlSets'][cur][d].get('before', {}) for d in DRIVERS if files[d]}
            out['error'] = 'VirtIO storage drivers are present but not boot-start: ' + '; '.join(
                f"{d} Start={b.get('Start')}{', StartOverride present' if b.get('StartOverride') else ''}" for d, b in st.items()) + '.'
            return out
        if not ready:
            missing = [s for s in DRIVERS if not files[s]]
            out['error'] = ('VirtIO storage drivers are not installed in this Windows' + (f" ({', '.join(m + '.sys' for m in missing)} missing)" if missing else '')
                            + '. Install virtio-win guest tools in the source VM, then migrate again.')
            return out
        out['status'] = 'fixed' if changed and not a.check else 'ok'
        return out
    except Exception as e:  # report instead of a traceback; the caller turns this into a job error
        out['error'] = f'{type(e).__name__}: {e}'
        return out
    finally:
        try:
            g.umount_all()
            g.shutdown()
        except Exception:
            pass
        g.close()


if __name__ == '__main__':
    result = main()
    print(json.dumps(result))
    sys.exit(0 if result['status'] in ('ok', 'fixed') else 1)
