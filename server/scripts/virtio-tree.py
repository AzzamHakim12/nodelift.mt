#!/usr/bin/python3
"""
Build a virtio-win driver tree from virtio-win-guest-tools.exe, for virt-v2v (VIRTIO_WIN=<dir>).

The guest tools .exe is a WiX Burn bundle: an attached CAB holds the driver MSI (one build per
Windows version) and the QEMU guest agent MSI. Inside the driver MSI every file has an ID such as
FILE_viostor_2k19_amd64.sys, so the per-version builds can be laid out the way the virtio-win ISO
does it, which is the layout virt-v2v searches:

  <driver>/<os>/amd64/<file>          e.g. viostor/2k19/amd64/viostor.sys
  guest-agent/qemu-ga-x86_64.msi

Needs msitools (msiinfo) and cabextract. Writes into OUT, which must not exist yet.
Usage: virtio-tree.py --exe virtio-win-guest-tools.exe --out DIR
Prints one JSON object: {"ok": true, "version": "0.1.285", "drivers": {...}} or {"ok": false, "error": ...}
"""
import argparse
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile


def run(*cmd):
    return subprocess.run(cmd, check=True, capture_output=True, text=True).stdout


def carve_cabs(exe, dest):
    """Every MSCF cabinet embedded in the bundle, written as separate files."""
    data = open(exe, 'rb').read()
    out, i = [], 0
    while True:
        i = data.find(b'MSCF\x00\x00\x00\x00', i)
        if i < 0:
            return out
        size = struct.unpack('<I', data[i + 8:i + 12])[0]
        if 0 < size <= len(data) - i:
            path = os.path.join(dest, f'bundle{len(out)}.cab')
            with open(path, 'wb') as f:
                f.write(data[i:i + size])
            out.append(path)
        i += 4


def suminfo(msi):
    info = {}
    for line in run('msiinfo', 'suminfo', msi).splitlines():
        k, _, v = line.partition(':')
        info[k.strip().lower()] = v.strip()
    return info


def table(msi, name):
    rows = run('msiinfo', 'export', msi, name).splitlines()[3:]
    return [r.split('\t') for r in rows if r]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--exe', required=True)
    ap.add_argument('--out', required=True)
    a = ap.parse_args()
    if os.path.exists(a.out):
        return {'ok': False, 'error': f'{a.out} already exists'}

    work = tempfile.mkdtemp(prefix='vmm-virtio-')
    try:
        payloads = os.path.join(work, 'payloads')
        os.mkdir(payloads)
        for cab in carve_cabs(a.exe, work):
            subprocess.run(['cabextract', '-q', '-d', payloads, cab], check=False, capture_output=True)

        drivers_msi = agent_msi = None
        for name in sorted(os.listdir(payloads)):
            p = os.path.join(payloads, name)
            try:
                s = suminfo(p)
            except subprocess.CalledProcessError:
                continue
            x64 = 'x64' in s.get('template', '')
            if x64 and 'virtio-win installer for drivers' in s.get('subject', '').lower():
                drivers_msi = p
            elif x64 and 'qemu guest agent' in s.get('subject', '').lower():
                agent_msi = p
        if not drivers_msi:
            return {'ok': False, 'error': 'x64 driver MSI not found inside the guest tools .exe'}

        media = [r for r in table(drivers_msi, 'Media') if len(r) > 3 and r[3].startswith('#')]
        files_dir = os.path.join(work, 'files')
        os.mkdir(files_dir)
        for m in media:
            cab = os.path.join(work, m[3][1:])
            with open(cab, 'wb') as f:
                f.write(subprocess.run(['msiinfo', 'extract', drivers_msi, m[3][1:]], check=True, capture_output=True).stdout)
            subprocess.run(['cabextract', '-q', '-d', files_dir, cab], check=True, capture_output=True)

        tmp_out = a.out + '.partial'
        shutil.rmtree(tmp_out, ignore_errors=True)
        drivers = {}
        for row in table(drivers_msi, 'File'):
            key, long_name = row[0], row[2].split('|')[-1]
            m = re.match(r'FILE_([a-z0-9]+)(?:_[a-z0-9]+)?_(2k\d\d|w\d\d)_(amd64)', key, re.I)
            src = os.path.join(files_dir, key)
            if not m or not os.path.isfile(src):
                continue
            drv, osname, arch = m.group(1).lower(), m.group(2).lower(), m.group(3).lower()
            dst = os.path.join(tmp_out, drv, osname, arch)
            os.makedirs(dst, exist_ok=True)
            shutil.copyfile(src, os.path.join(dst, long_name))
            drivers.setdefault(drv, set()).add(osname)
        if 'viostor' not in drivers or 'vioscsi' not in drivers:
            shutil.rmtree(tmp_out, ignore_errors=True)
            return {'ok': False, 'error': 'viostor/vioscsi not found in the driver MSI'}
        if agent_msi:
            os.makedirs(os.path.join(tmp_out, 'guest-agent'), exist_ok=True)
            shutil.copyfile(agent_msi, os.path.join(tmp_out, 'guest-agent', 'qemu-ga-x86_64.msi'))
        prop = dict((r[0], r[1]) for r in table(drivers_msi, 'Property') if len(r) > 1)
        os.rename(tmp_out, a.out)
        return {
            'ok': True, 'version': prop.get('ProductVersion', ''), 'guestAgent': bool(agent_msi),
            'drivers': {k: sorted(v) for k, v in sorted(drivers.items())},
        }
    except FileNotFoundError as e:
        return {'ok': False, 'error': f'Missing tool: {e.filename}. Install: sudo apt install msitools cabextract'}
    except subprocess.CalledProcessError as e:
        return {'ok': False, 'error': f'{" ".join(e.cmd[:2])} failed: {(e.stderr or "").strip()[:300]}'}
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == '__main__':
    r = main()
    print(json.dumps(r))
    sys.exit(0 if r['ok'] else 1)
