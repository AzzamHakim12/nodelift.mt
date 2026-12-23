#!/usr/bin/python3
"""
Network and legacy-boot preparation of a converted disk, run on the worker before the upload.
Only the converted image is opened; the source VM is never involved.

Windows:
  --legacy   Make the inbox SATA/IDE drivers boot-start (msahci, storahci, intelide, pciide, atapi),
             for Windows that runs on SATA disks and an e1000 NIC instead of VirtIO. A missing msahci
             service and its CriticalDeviceDatabase entries are created; no AHCI driver at all is refused.
             Every Windows boot entry in the BCD store gets bootstatuspolicy IgnoreAllFailures, so the failed
             first start on VirtIO (before the switch to SATA) does not send the next boot into Startup Repair.
  --net F    F is JSON: [{"mac", "ipv4": [{"address", "prefix"}], "gateway", "dns": [], "dnsSuffix"}].
             Old adapters that hold one of these addresses are switched to DHCP in the registry, so the
             address is free for the new adapter. A first-boot service (rhsrvany) then sets the addresses
             on the new adapters, in NIC order, and removes itself.
Linux:
  --net F    MAC bindings are removed from ifcfg, NetworkManager and netplan files and from the udev
             persistent-net rules. With one NIC and systemd, a .link file gives the new NIC the old name,
             so the existing configuration applies as it is. A missing static configuration is written.

Every changed file is copied to <file>.nodelift-bak first. Prints one JSON object on stdout.
"""
import argparse
import json
import os
import re
import sys

REG_SZ, REG_EXPAND_SZ, REG_BINARY, REG_DWORD, REG_MULTI_SZ = 1, 2, 3, 4, 7
RHSRVANY = '/usr/share/virt-tools/rhsrvany.exe'
SERVICE = 'NodeliftFirstboot'
LEGACY_DRIVERS = ('msahci', 'storahci', 'intelide', 'pciide', 'atapi')
# QEMU's q35 SATA controller is an ICH9 AHCI (8086:2922). Windows before 8 picks a boot driver for a new controller
# only from the CriticalDeviceDatabase, so msahci needs these entries as well as Start=0.
AHCI_DEVICES = ('pci#ven_8086&dev_2922&cc_010601', 'pci#cc_010601')
SCSI_ADAPTER_CLASS = '{4D36E96A-E325-11CE-BFC1-08002BE10318}'
# BCD store: object type of a Windows boot loader entry, and BcdOSLoaderInteger_BootStatusPolicy (1 = IgnoreAllFailures).
BCD_OSLOADER = 0x10200003
BCD_BOOT_STATUS_POLICY = '250000E0'
BCD_IGNORE_ALL_FAILURES = 1


class Refused(Exception):
    pass


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def sz(s):
    return (s + '\0').encode('utf-16-le')


def multi_sz(items):
    return ('\0'.join(items) + '\0\0').encode('utf-16-le')


def dword(n):
    return int(n).to_bytes(4, 'little')


def mask(prefix):
    m = (0xffffffff << (32 - prefix)) & 0xffffffff if prefix else 0
    return '.'.join(str((m >> s) & 255) for s in (24, 16, 8, 0))


def pick_root(roots):
    """The one operating system to change. SLES and openSUSE on btrfs keep snapper snapshots as subvolumes, and
    libguestfs reports each as another root (btrfsvol:/dev/sda2/@/.snapshots/1/snapshot); only the live one counts."""
    live = [r for r in roots if '/.snapshots/' not in r]
    return live[0] if len(live) == 1 else None


def mount_root(g, root, rw):
    mps = g.inspect_get_mountpoints(root)
    for mp in sorted(mps, key=len):
        try:
            (g.mount if rw else g.mount_ro)(mps[mp], mp)
        except RuntimeError as e:
            log(f'mount {mps[mp]} on {mp}: {e}')


def backup(g, path, out):
    bak = path + '.nodelift-bak'
    if not g.exists(bak):
        g.cp(path, bak)
    out['backups'].append(bak)


# ---------------------------------------------------------------- Windows

class Hive:
    def __init__(self, g):
        self.g = g

    def child(self, node, name):
        return self.g.hivex_node_get_child(node, name) if node else 0

    def path(self, node, *names):
        for n in names:
            node = self.child(node, n)
            if not node:
                return 0
        return node

    def kids(self, node):
        return [(self.g.hivex_node_name(c['hivex_node_h']), c['hivex_node_h']) for c in self.g.hivex_node_children(node)] if node else []

    def value(self, node, key):
        for v in self.g.hivex_node_values(node) if node else []:
            h = v['hivex_value_h']
            if self.g.hivex_value_key(h).lower() == key.lower():
                return self.g.hivex_value_type(h), self.g.hivex_value_value(h)
        return None

    def strings(self, node, key):
        v = self.value(node, key)
        if not v or v[0] not in (REG_SZ, REG_EXPAND_SZ, REG_MULTI_SZ):
            return []
        return [s for s in v[1].decode('utf-16-le', errors='replace').split('\0') if s]

    def dword(self, node, key):
        v = self.value(node, key)
        return int.from_bytes(v[1][:4], 'little') if v and v[0] == REG_DWORD and len(v[1]) >= 4 else None


def ps_net_script(nics):
    """PowerShell 2.0 compatible: WMI only, no Get-NetAdapter."""
    rows = []
    for n in nics:
        ips = ','.join(f"'{a['address']}'" for a in n['ipv4'])
        masks = ','.join(f"'{mask(int(a['prefix']))}'" for a in n['ipv4'])
        dns = ','.join(f"'{d}'" for d in n.get('dns') or [])
        rows.append(f"  @{{ ip = @({ips}); mask = @({masks}); gw = '{n.get('gateway') or ''}'; dns = @({dns}); suffix = '{n.get('dnsSuffix') or ''}' }}")
    want = ',\n'.join(rows)
    return f"""$log = "$env:SystemRoot\\Temp\\nodelift-network.log"
function L($m) {{ Add-Content -Path $log -Value ((Get-Date -Format s) + ' ' + $m) }}
$want = @(
{want}
)
L "Nodelift: setting $($want.Count) adapter(s) from the source VM"
$ad = @()
for ($i = 0; $i -lt 120; $i++) {{
  $ad = @(Get-WmiObject Win32_NetworkAdapter | Where-Object {{ $_.PhysicalAdapter -and $_.PNPDeviceID -like 'PCI\\*' }} | Sort-Object {{ [int]$_.Index }})
  if ($ad.Count -ge $want.Count) {{ break }}
  Start-Sleep -Seconds 5
}}
L "Adapters found: $($ad.Count)"
$okAll = $ad.Count -ge $want.Count
for ($n = 0; $n -lt $want.Count -and $n -lt $ad.Count; $n++) {{
  $w = $want[$n]
  $c = Get-WmiObject Win32_NetworkAdapterConfiguration -Filter "Index=$($ad[$n].Index)"
  $r = $c.EnableStatic([string[]]$w.ip, [string[]]$w.mask); L "$($ad[$n].NetConnectionID): EnableStatic $($w.ip -join ',') -> $($r.ReturnValue)"
  # 0 = done, 1 = done after a reboot; anything else means the address is not set.
  if ($r.ReturnValue -ne 0 -and $r.ReturnValue -ne 1) {{ $okAll = $false }}
  if ($w.gw) {{ $r = $c.SetGateways([string[]]@($w.gw), [UInt16[]]@(1)); L "gateway $($w.gw) -> $($r.ReturnValue)" }}
  if ($w.dns.Count) {{ $r = $c.SetDNSServerSearchOrder([string[]]$w.dns); L "DNS $($w.dns -join ',') -> $($r.ReturnValue)" }}
  if ($w.suffix) {{ $r = $c.SetDNSDomain($w.suffix); L "suffix $($w.suffix) -> $($r.ReturnValue)" }}
}}
if ($ad.Count -lt $want.Count) {{ L "Fewer adapters than the source VM had." }}
if ($okAll) {{ exit 0 }} else {{ exit 1 }}
"""


FIRSTBOOT_BAT = r"""@echo off
set dir=%~dp0
echo %date% %time% Nodelift first boot >> "%SystemRoot%\Temp\nodelift-network.log"
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%dir%net.ps1" >> "%SystemRoot%\Temp\nodelift-network.log" 2>&1
if errorlevel 1 goto retry
:remove
sc config NodeliftFirstboot start= disabled >nul 2>&1
sc delete NodeliftFirstboot >nul 2>&1
goto :eof
:retry
rem The first boot on VME can run before the final NIC exists (legacy mode switches to e1000 later): try again next boot.
set n=0
if exist "%dir%attempts.txt" set /p n=<"%dir%attempts.txt"
set /a n=n+1
>"%dir%attempts.txt" echo %n%
if %n% GEQ 5 (
  echo %date% %time% Not all adapters set after %n% boots: giving up, set the rest by hand. >> "%SystemRoot%\Temp\nodelift-network.log"
  goto remove
)
echo %date% %time% Not all adapters set (attempt %n% of 5): trying again on the next boot. >> "%SystemRoot%\Temp\nodelift-network.log"
"""


def windows(g, root, a, out):
    sysroot = g.inspect_get_windows_systemroot(root)
    letter = next((k for k, v in g.inspect_get_drive_mappings(root).items() if v == root), 'C')
    win_dir = f"{letter}:{sysroot.replace('/', chr(92))}\\Nodelift"
    hive = g.case_sensitive_path(f'{sysroot}/system32/config/system')
    nics = json.load(open(a.net)) if a.net else []
    nics = [n for n in nics if n.get('ipv4')]

    ahci = None
    if a.legacy:
        drivers = g.case_sensitive_path(f'{sysroot}/system32/drivers')
        ahci = next((d for d in ('msahci', 'storahci') if g.exists(f'{drivers}/{d}.sys')), None)
        if not ahci:
            raise Refused('Windows legacy mode: neither msahci.sys nor storahci.sys is in System32\\drivers, so this Windows '
                          'cannot boot from SATA disks. Nothing was uploaded.')

    g.hivex_open(hive, write=True, unsafe=False)
    h = Hive(g)
    rootn = g.hivex_root()
    sets = [(n, node) for n, node in h.kids(rootn) if re.fullmatch(r'ControlSet\d{3}', n, re.I)]
    want = {ip['address'] for n in nics for ip in n['ipv4']}
    changed = False
    for cs, csn in sets:
        services = h.child(csn, 'Services')
        if a.legacy:
            for drv in LEGACY_DRIVERS:
                node = h.child(services, drv)
                if node and h.dword(node, 'Start') != 0:
                    g.hivex_node_set_value(node, 'Start', REG_DWORD, dword(0))
                    out['changes'].append(f'{cs}\\{drv}: Start -> 0 (boot)')
                    changed = True
            if ahci == 'msahci':
                if not h.child(services, 'msahci'):
                    node = g.hivex_node_add_child(services, 'msahci')
                    for k, t, v in (('Type', REG_DWORD, dword(1)), ('Start', REG_DWORD, dword(0)), ('ErrorControl', REG_DWORD, dword(3)),
                                    ('Group', REG_SZ, sz('SCSI miniport')), ('ImagePath', REG_EXPAND_SZ, sz('system32\\drivers\\msahci.sys'))):
                        g.hivex_node_set_value(node, k, t, v)
                    out['changes'].append(f'{cs}\\msahci: service created, boot-start')
                    changed = True
                cdd = h.path(csn, 'Control', 'CriticalDeviceDatabase')
                if not cdd:
                    out['warnings'].append(f'{cs} has no CriticalDeviceDatabase: the SATA controller may not get a boot driver.')
                for dev in AHCI_DEVICES if cdd else ():
                    if not h.child(cdd, dev):
                        node = g.hivex_node_add_child(cdd, dev)
                        g.hivex_node_set_value(node, 'Service', REG_SZ, sz('msahci'))
                        g.hivex_node_set_value(node, 'ClassGUID', REG_SZ, sz(SCSI_ADAPTER_CLASS))
                        out['changes'].append(f'{cs}\\CriticalDeviceDatabase\\{dev}: -> msahci')
                        changed = True
        if want:
            ifs = h.path(services, 'Tcpip', 'Parameters', 'Interfaces')
            for guid, node in h.kids(ifs):
                held = [ip for ip in h.strings(node, 'IPAddress') if ip in want]
                if held and h.dword(node, 'EnableDHCP') != 1:
                    g.hivex_node_set_value(node, 'EnableDHCP', REG_DWORD, dword(1))
                    g.hivex_node_set_value(node, 'IPAddress', REG_MULTI_SZ, multi_sz(['0.0.0.0']))
                    g.hivex_node_set_value(node, 'SubnetMask', REG_MULTI_SZ, multi_sz(['0.0.0.0']))
                    g.hivex_node_set_value(node, 'DefaultGateway', REG_MULTI_SZ, multi_sz([]))
                    out['changes'].append(f'{cs}: old adapter {guid} released {", ".join(held)}')
                    changed = True
        if nics and a.firstboot:
            svc = h.child(services, SERVICE) or g.hivex_node_add_child(services, SERVICE)
            for k, t, v in (('Type', REG_DWORD, dword(0x10)), ('Start', REG_DWORD, dword(2)), ('ErrorControl', REG_DWORD, dword(1)),
                            ('ImagePath', REG_EXPAND_SZ, sz(f'"%SystemRoot%\\Nodelift\\rhsrvany.exe" -s {SERVICE}')),
                            ('DisplayName', REG_SZ, sz('Nodelift first boot (network)')), ('ObjectName', REG_SZ, sz('LocalSystem'))):
                g.hivex_node_set_value(svc, k, t, v)
            params = h.child(svc, 'Parameters') or g.hivex_node_add_child(svc, 'Parameters')
            # rhsrvany does not expand variables; cmd does, and PWD is the real path on the system drive.
            g.hivex_node_set_value(params, 'CommandLine', REG_SZ, sz('cmd /c "%SystemRoot%\\Nodelift\\firstboot.bat"'))
            g.hivex_node_set_value(params, 'PWD', REG_SZ, sz(win_dir))
            changed = True
    if changed:
        bak = hive + '.vmm-net-bak'
        if not g.exists(bak):
            g.cp(hive, bak)
        g.hivex_commit(None)
    g.hivex_close()

    if nics and a.firstboot:
        d = f'{sysroot}/Nodelift'
        g.mkdir_p(d)
        g.upload(RHSRVANY, f'{d}/rhsrvany.exe')
        g.write(f'{d}/firstboot.bat', FIRSTBOOT_BAT.replace('\n', '\r\n').encode())
        g.write(f'{d}/net.ps1', ps_net_script(nics).replace('\n', '\r\n').encode('utf-8'))
        out['changes'].append(f'first-boot service {SERVICE}: sets {len(nics)} adapter(s), log in Windows\\Temp\\nodelift-network.log')


def bcd_policy(g, path):
    """Set bootstatuspolicy IgnoreAllFailures on every Windows boot loader entry of one BCD hive. Returns the count changed."""
    g.hivex_open(path, write=True, unsafe=False)
    h = Hive(g)
    changed = 0
    want = BCD_IGNORE_ALL_FAILURES.to_bytes(8, 'little')
    try:
        for _guid, node in h.kids(h.child(g.hivex_root(), 'Objects')):
            if h.dword(h.child(node, 'Description'), 'Type') != BCD_OSLOADER:
                continue
            elements = h.child(node, 'Elements')
            if not elements:
                continue
            el = h.child(elements, BCD_BOOT_STATUS_POLICY) or g.hivex_node_add_child(elements, BCD_BOOT_STATUS_POLICY)
            cur = h.value(el, 'Element')
            if cur and cur[0] == REG_BINARY and cur[1][:8] == want:
                continue
            g.hivex_node_set_value(el, 'Element', REG_BINARY, want)
            changed += 1
        if changed:
            bak = path + '.nodelift-bak'
            if not g.exists(bak):
                g.cp(path, bak)
            g.hivex_commit(None)
    finally:
        g.hivex_close()
    return changed


def bcd_ignore_failures(g, out):
    """The BCD store sits on the System Reserved partition (BIOS), the EFI partition (UEFI) or C:\\Boot; each is tried."""
    g.umount_all()
    found = 0
    for dev, fstype in sorted(g.list_filesystems().items()):
        if fstype not in ('ntfs', 'vfat'):
            continue
        try:
            g.mount(dev, '/')
        except RuntimeError:
            continue
        try:
            for cand in ('/Boot/BCD', '/EFI/Microsoft/Boot/BCD'):
                try:
                    path = g.case_sensitive_path(cand)
                except RuntimeError:
                    continue
                if not g.is_file(path):
                    continue
                found += 1
                n = bcd_policy(g, path)
                if n:
                    out['changes'].append(f'BCD on {dev}: bootstatuspolicy IgnoreAllFailures on {n} boot entr{"y" if n == 1 else "ies"}')
        finally:
            g.umount_all()
    if not found:
        out['warnings'].append('No BCD store was found, so Windows may open Startup Repair after the first start. Choose Start Windows Normally, '
                               'then run: bcdedit /set {default} bootstatuspolicy ignoreallfailures')


# ---------------------------------------------------------------- Linux

def read(g, p):
    return g.cat(p) if g.is_file(p) else ''


def ls(g, d):
    return [f'{d}/{f}' for f in g.ls(d)] if g.is_dir(d) else []


def edit(g, path, text, out, why):
    backup(g, path, out)
    g.write(path, text.encode())
    out['changes'].append(f'{path}: {why}')


def linux(g, a, out):
    nics = json.load(open(a.net)) if a.net else []
    macs = {n['mac'].lower(): n for n in nics}
    names = {}  # mac -> old interface name
    systemd = g.exists('/usr/lib/systemd/systemd') or g.exists('/lib/systemd/systemd')

    ifcfg = [p for d in ('/etc/sysconfig/network-scripts', '/etc/sysconfig/network') for p in ls(g, d) if re.search(r'/ifcfg-(?!lo$)[^/]+$', p) and not p.endswith('.nodelift-bak')]
    nm = [p for p in ls(g, '/etc/NetworkManager/system-connections') if not p.endswith('.nodelift-bak')]
    netplan = [p for p in ls(g, '/etc/netplan') if p.endswith('.yaml')]

    for p in ifcfg:
        t = read(g, p)
        dev = re.search(r'^\s*DEVICE=["\']?([^"\'\s]+)', t, re.M)
        dev = dev.group(1) if dev else p.rsplit('ifcfg-', 1)[1]
        mac = re.search(r'^\s*(?:HWADDR|MACADDR)=["\']?([0-9a-fA-F:]{17})', t, re.M)
        if mac:
            names[mac.group(1).lower()] = dev
            t2 = re.sub(r'^(\s*(?:HWADDR|MACADDR)=.*)$', r'# \1  (Nodelift: MAC changed on VME)', t, flags=re.M)
            edit(g, p, t2, out, 'MAC binding commented out')
        else:
            names.setdefault(f'name:{dev}', dev)
    for p in nm:
        t = read(g, p)
        dev = re.search(r'^\s*interface-name=(\S+)', t, re.M)
        mac = re.search(r'^\s*mac-address=([0-9A-Fa-f:]{17})', t, re.M)
        if mac:
            if dev:
                names[mac.group(1).lower()] = dev.group(1)
            edit(g, p, re.sub(r'^\s*mac-address=.*\n?', '', t, flags=re.M), out, 'mac-address removed')
            g.chmod(0o600, p)
        elif dev:
            names.setdefault(f'name:{dev.group(1)}', dev.group(1))
    for p in netplan:
        t = read(g, p)
        lines = t.split('\n')
        keep, cur, changed = [], None, False
        for i, line in enumerate(lines):
            m = re.match(r'^(\s+)([A-Za-z0-9_.-]+):\s*$', line)
            if m and len(m.group(1)) <= 4:
                cur = m.group(2)
            mm = re.match(r'^\s+macaddress:\s*["\']?([0-9A-Fa-f:]{17})', line)
            if mm:
                if cur:
                    names[mm.group(1).lower()] = cur
                changed = True
                continue
            if re.match(r'^\s+set-name:', line):
                changed = True
                continue
            keep.append(line)
        # A match: block left without children is dropped too.
        final = []
        for i, line in enumerate(keep):
            if re.match(r'^(\s+)match:\s*$', line):
                ind = len(line) - len(line.lstrip())
                nxt = keep[i + 1] if i + 1 < len(keep) else ''
                if len(nxt) - len(nxt.lstrip()) <= ind:
                    changed = True
                    continue
            final.append(line)
        for m in re.finditer(r'^\s{2,4}([A-Za-z0-9_.-]+):\s*$', t, re.M):
            if m.group(1) not in ('ethernets', 'bonds', 'vlans', 'bridges', 'network', 'match'):
                names.setdefault(f'name:{m.group(1)}', m.group(1))
        if changed:
            edit(g, p, '\n'.join(final), out, 'MAC match and set-name removed')
    rules = '/etc/udev/rules.d/70-persistent-net.rules'
    if g.is_file(rules):
        backup(g, rules, out)
        g.rm(rules)
        out['changes'].append(f'{rules}: removed (names pinned to the VMware MAC)')

    old = [names[m] for m in macs if m in names]
    if not old:
        old = sorted({v for k, v in names.items() if k.startswith('name:')})
    if len(nics) == 1 and len(old) == 1 and systemd:
        name = old[0]
        if not re.fullmatch(r'eth\d+', name):
            g.mkdir_p('/etc/systemd/network')
            g.write('/etc/systemd/network/10-nodelift-nic.link', f'# Nodelift: the VMware NIC was {name}; the VME NIC keeps that name.\n[Match]\nDriver=virtio_net virtio-pci e1000 e1000e\n\n[Link]\nName={name}\n'.encode())
            out['changes'].append(f'/etc/systemd/network/10-nodelift-nic.link: the new NIC is named {name}')
        configured = any(name in read(g, p) for p in ifcfg + nm + netplan)
        n = nics[0]
        if not configured and n.get('ipv4'):
            write_config(g, name, n, out)
    elif len(nics) > 1:
        out['warnings'].append(f'{len(nics)} NICs: MAC bindings removed, but interface names may change on VME. Check the names and their configuration after the first boot.')
    elif not systemd:
        out['warnings'].append('No systemd: the NIC keeps its kernel name (eth0). MAC bindings were removed.')


def write_config(g, name, n, out):
    ip = n['ipv4'][0]
    dns = n.get('dns') or []
    if g.is_dir('/etc/netplan'):
        p = '/etc/netplan/60-nodelift.yaml'
        body = (f"# Nodelift: static address of the source VM\nnetwork:\n  version: 2\n  ethernets:\n    {name}:\n      dhcp4: false\n"
                f"      addresses: [{', '.join(a['address'] + '/' + str(a['prefix']) for a in n['ipv4'])}]\n"
                + (f"      routes:\n        - to: default\n          via: {n['gateway']}\n" if n.get('gateway') else '')
                + (f"      nameservers:\n        addresses: [{', '.join(dns)}]\n" if dns else ''))
        g.write(p, body.encode())
        g.chmod(0o600, p)
    elif g.is_dir('/etc/sysconfig/network-scripts'):
        p = f'/etc/sysconfig/network-scripts/ifcfg-{name}'
        body = (f'# Nodelift: static address of the source VM\nDEVICE={name}\nNAME={name}\nTYPE=Ethernet\nBOOTPROTO=none\nONBOOT=yes\n'
                f"IPADDR={ip['address']}\nPREFIX={ip['prefix']}\n" + (f"GATEWAY={n['gateway']}\n" if n.get('gateway') else '')
                + ''.join(f'DNS{i + 1}={d}\n' for i, d in enumerate(dns)))
        g.write(p, body.encode())
    elif g.is_dir('/etc/NetworkManager/system-connections'):
        p = f'/etc/NetworkManager/system-connections/{name}.nmconnection'
        body = (f'[connection]\nid={name}\ntype=ethernet\ninterface-name={name}\n\n[ipv4]\nmethod=manual\n'
                f"address1={ip['address']}/{ip['prefix']}" + (f",{n['gateway']}" if n.get('gateway') else '') + '\n'
                + (f"dns={';'.join(dns)};\n" if dns else '') + '\n[ipv6]\nmethod=auto\n')
        g.write(p, body.encode())
        g.chmod(0o600, p)
    elif g.is_dir('/etc/sysconfig/network'):
        p = f'/etc/sysconfig/network/ifcfg-{name}'
        g.write(p, f"BOOTPROTO='static'\nSTARTMODE='auto'\nIPADDR='{ip['address']}/{ip['prefix']}'\n".encode())
        if n.get('gateway'):
            g.write('/etc/sysconfig/network/routes', f"default {n['gateway']} - -\n".encode())
    else:
        out['warnings'].append(f'No known network configuration system; set {ip["address"]}/{ip["prefix"]} on {name} by hand.')
        return
    out['changes'].append(f'{p}: static configuration written for {name}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--disk', required=True)
    ap.add_argument('--format', default='qcow2')
    ap.add_argument('--net')
    ap.add_argument('--legacy', action='store_true')
    ap.add_argument('--no-firstboot', dest='firstboot', action='store_false')
    a = ap.parse_args()
    out = {'status': 'fail', 'changes': [], 'warnings': [], 'backups': []}
    import guestfs
    g = guestfs.GuestFS(python_return_dict=True)
    try:
        g.add_drive_opts(a.disk, format=a.format)
        log('Starting the libguestfs appliance...')
        g.launch()
        roots = g.inspect_os()
        root = pick_root(roots)
        if root is None:
            out['error'] = f'Expected one operating system on the disk, found {len(roots)}: {", ".join(roots) or "none"}.'
            return out
        if len(roots) > 1:
            log(f'Using {root}; ignored {len(roots) - 1} btrfs snapshot(s).')
        kind = g.inspect_get_type(root)
        out['os'] = kind
        mount_root(g, root, True)
        if kind == 'windows':
            if a.firstboot and a.net and not os.path.exists(RHSRVANY):
                a.firstboot = False
                out['warnings'].append(f'{RHSRVANY} is missing (package rhsrvany): the address cannot be set at first boot. Set it by hand.')
            windows(g, root, a, out)
            if a.legacy:
                bcd_ignore_failures(g, out)
        elif kind == 'linux':
            linux(g, a, out)
        else:
            out['error'] = f'Unsupported operating system type: {kind}'
            return out
        out['status'] = 'fixed' if out['changes'] else 'ok'
        return out
    except Refused as e:
        out['error'] = str(e)
        return out
    except Exception as e:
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
    r = main()
    print(json.dumps(r))
    sys.exit(0 if r['status'] in ('ok', 'fixed') else 1)
