import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import type { GuestNic } from './types.js';
import { pythonBin } from './winfix.js';

// Static IP carry-over and Windows legacy boot on the converted disk (scripts/vme-guestnet.py, libguestfs).

export interface GuestNetResult {
  status: 'ok' | 'fixed' | 'fail';
  os?: 'windows' | 'linux';
  changes: string[];
  warnings: string[];
  backups?: string[];
  error?: string;
}

const script = path.resolve(import.meta.dirname, '../scripts/vme-guestnet.py');

/** NICs worth carrying: static (or unknown) with at least one IPv4 address. */
export const staticNics = (nics: GuestNic[] | undefined) => (nics ?? []).filter((n) => n.dhcp !== true && n.ipv4.length > 0);

export const describeNic = (n: GuestNic) =>
  `${n.ipv4.map((a) => `${a.address}/${a.prefix}`).join(', ')}${n.gateway ? `, gateway ${n.gateway}` : ''}${n.dns.length ? `, DNS ${n.dns.join(' ')}` : ''}`;

export async function runGuestNet(disk: string, o: { nics?: GuestNic[]; legacy?: boolean; os?: 'windows' | 'linux' }, signal: AbortSignal, onLine: (l: string) => void): Promise<GuestNetResult> {
  if (config.mock) {
    await new Promise((r) => setTimeout(r, 1200));
    if (o.os === 'linux') {
      const changes = o.nics?.length ? ['/etc/sysconfig/network-scripts/ifcfg-ens192: MAC binding commented out', '/etc/systemd/network/10-nodelift-nic.link: the new NIC is named ens192'] : [];
      return { status: changes.length ? 'fixed' : 'ok', os: 'linux', changes, warnings: [] };
    }
    const changes = [
      ...(o.legacy ? ['ControlSet001\\msahci: Start -> 0 (boot)', 'ControlSet001\\pciide: Start -> 0 (boot)',
        'ControlSet001\\CriticalDeviceDatabase\\pci#ven_8086&dev_2922&cc_010601: -> msahci', 'BCD on /dev/sda1: bootstatuspolicy IgnoreAllFailures on 2 boot entries'] : []),
      ...(o.nics?.length ? ['ControlSet001: old adapter {4D36E972-DEMO} released ' + o.nics[0].ipv4[0].address,
        `first-boot service NodeliftFirstboot: sets ${o.nics.length} adapter(s), log in Windows\\Temp\\nodelift-network.log`] : []),
    ];
    return { status: changes.length ? 'fixed' : 'ok', os: 'windows', changes, warnings: [] };
  }
  let netFile: string | undefined;
  if (o.nics?.length) {
    netFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nodelift-net-')), 'net.json');
    fs.writeFileSync(netFile, JSON.stringify(o.nics), { mode: 0o600 });
  }
  const args = [script, '--disk', disk, '--format', 'qcow2', ...(netFile ? ['--net', netFile] : []), ...(o.legacy ? ['--legacy'] : [])];
  try {
    return await new Promise<GuestNetResult>((resolve, reject) => {
      const p = spawn(pythonBin, args, { env: { ...process.env, LIBGUESTFS_BACKEND: 'direct' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let out = '';
      let err = '';
      const kill = () => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* gone */ } };
      const timer = setTimeout(() => { kill(); reject(new Error('The network preparation did not finish within 30 minutes.')); }, 30 * 60_000);
      const onAbort = () => { kill(); reject(new Error('cancelled')); };
      signal.addEventListener('abort', onAbort, { once: true });
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => {
        err += d;
        for (const l of String(d).split('\n')) if (l.trim() && !/^libguestfs:/.test(l)) onLine(l.trim());
      });
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        try { resolve(JSON.parse(out.trim().split('\n').pop() ?? '') as GuestNetResult); } catch {
          reject(new Error(`The network script returned no result. ${err.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`));
        }
      });
    });
  } finally {
    if (netFile) fs.rmSync(path.dirname(netFile), { recursive: true, force: true });
  }
}
