import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { describeVirtio, v2vStatus } from './v2v.js';
import { pythonBin, winfixAvailable } from './winfix.js';

// Block devices and tools on the machine this server runs on (the worker VM).

const run = promisify(execFile);
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;

const readSys = (p: string) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };

function formatUuid(hex: string) {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`.toLowerCase();
}

/**
 * BIOS UUID of this VM in the forms vSphere may report it. The serial
 * ("VMware-42 35 ...") carries the bytes in vSphere order; product_uuid can
 * have the first three fields byte-swapped depending on the SMBIOS version.
 */
/** The hypervisor this worker runs on, as systemd names it (vmware, kvm, qemu, microsoft, none); '' if unknown. */
export function hypervisor(): string {
  if (config.mock) return process.env.VMM_MOCK_HYPERVISOR ?? 'vmware';
  try {
    const out = execFileSync('systemd-detect-virt', ['--vm'], { encoding: 'utf8', timeout: 5000 });
    return out.trim();
  } catch (e) {
    // Exit code 1 with "none" means bare metal.
    const so = String((e as { stdout?: string }).stdout ?? '').trim();
    return so || '';
  }
}

export function biosUuidCandidates(): string[] {
  if (config.mock) return ['4235aaaa-bbbb-cccc-dddd-eeeeeeeeeeee'];
  const out = new Set<string>();
  const serial = readSys('/sys/class/dmi/id/product_serial');
  const m = /^VMware-([0-9a-f ]{23})-([0-9a-f ]{23})$/i.exec(serial);
  if (m) out.add(formatUuid((m[1] + m[2]).replace(/ /g, '')));
  const u = readSys('/sys/class/dmi/id/product_uuid').toLowerCase();
  if (/^[0-9a-f-]{36}$/.test(u)) {
    out.add(u);
    const h = u.replace(/-/g, '');
    const swap = (s: string) => s.match(/../g)!.reverse().join('');
    out.add(formatUuid(swap(h.slice(0, 8)) + swap(h.slice(8, 12)) + swap(h.slice(12, 16)) + h.slice(16)));
  }
  return [...out];
}

export interface ToolStatus {
  qemuImg: string | null;
  nbdkit: string | null;          // version, null when missing
  nbdkitCurl: boolean;
  nbdkitConnections: boolean;     // curl plugin "connections=" (nbdkit 1.34+)
  nbdkitRetry: boolean;
  mkfs: boolean;
  qemuZstd: boolean;               // qcow2 compression_type=zstd (qemu 5.1+)
  root: boolean;
  winfix: boolean;                 // libguestfs (registry check after driver injection)
  winfixReason?: string;
  v2v: boolean;                    // virt-v2v-in-place + rhsrvany + virtio-win drivers
  v2vReason?: string;
  v2vSource?: string;
  qemuNbd: boolean;                // serves converted data disks to the HVM node (multi-disk)
  winrm: boolean;                  // python3-winrm, Toolkit multi-disk check on Windows
  error?: string;
}

let toolCache: { at: number; v: ToolStatus } | null = null;

export async function detectTools(force = false): Promise<ToolStatus> {
  if (config.mock) {
    return { qemuImg: 'qemu-img (demo)', nbdkit: '1.36 (demo)', nbdkitCurl: true, nbdkitConnections: true, nbdkitRetry: true, mkfs: true, qemuZstd: true, root: true, winfix: true, v2v: true, v2vSource: 'kit precheck, virtio-win 0.1.285 (demo)', qemuNbd: true, winrm: true };
  }
  if (!force && toolCache && Date.now() - toolCache.at < 60_000) return toolCache.v;
  const v: ToolStatus = { qemuImg: null, nbdkit: null, nbdkitCurl: false, nbdkitConnections: false, nbdkitRetry: false, mkfs: false, qemuZstd: false, root: isRoot(), winfix: false, v2v: false, qemuNbd: false, winrm: false };
  const wf = await winfixAvailable();
  v.winfix = wf.ok;
  v.winfixReason = wf.reason;
  const vs = await v2vStatus();
  v.v2v = vs.ok;
  v.v2vReason = vs.reason;
  v.v2vSource = vs.ok ? describeVirtio(vs) : undefined;
  try { v.qemuImg = (await run(config.qemuImg, ['--version'])).stdout.split('\n')[0]; } catch { /* missing */ }
  if (v.qemuImg) {
    const probe = path.join(os.tmpdir(), `vmm-zstd-${process.pid}.qcow2`);
    try { await run(config.qemuImg, ['create', '-q', '-f', 'qcow2', '-o', 'compression_type=zstd', probe, '1M']); v.qemuZstd = true; } catch { /* old qemu */ }
    fs.rmSync(probe, { force: true });
  }
  try {
    v.nbdkit = (await run('nbdkit', ['--version'])).stdout.trim().replace(/^nbdkit\s*/, '');
    try {
      const help = await run('nbdkit', ['curl', '--help']);
      v.nbdkitCurl = true;
      v.nbdkitConnections = /connections=/.test(help.stdout + help.stderr);
    } catch { /* plugin missing */ }
    try { await run('nbdkit', ['--filter=retry-request', 'null', '--version']); v.nbdkitRetry = true; } catch { /* filter missing (nbdkit < 1.30) */ }
  } catch { /* nbdkit missing */ }
  try { await run('mkfs.ext4', ['-V']); v.mkfs = true; } catch { /* missing */ }
  try { await run('qemu-nbd', ['--version']); v.qemuNbd = true; } catch { /* missing */ }
  try { await run(pythonBin, ['-c', 'import winrm']); v.winrm = true; } catch { /* missing */ }
  toolCache = { at: Date.now(), v };
  return v;
}

/** Linux driver name (scsi_host proc_name) for each vSphere SCSI controller type. */
export const SCSI_DRIVER: Record<string, string> = {
  ParaVirtualSCSIController: 'vmw_pvscsi',
  VirtualLsiLogicController: 'mptspi',
  VirtualLsiLogicSASController: 'mptsas',
  VirtualBusLogicController: 'BusLogic',
};

export interface LinuxScsiDisk { name: string; size: number; host: number; channel: number; target: number; lun: number }

export const scsiAddr = (d: Pick<LinuxScsiDisk, 'host' | 'channel' | 'target' | 'lun'>) => `${d.host}:${d.channel}:${d.target}:${d.lun}`;

export async function listScsiDisks(): Promise<LinuxScsiDisk[]> {
  const { stdout } = await run('lsblk', ['-J', '-b', '-d', '-o', 'NAME,SIZE,TYPE,HCTL']);
  const j = JSON.parse(stdout) as { blockdevices: Array<{ name: string; size: number | string; type: string; hctl?: string | null }> };
  return j.blockdevices.flatMap((d) => {
    const m = d.type === 'disk' && d.hctl ? /^(\d+):(\d+):(\d+):(\d+)$/.exec(d.hctl) : null;
    return m ? [{ name: d.name, size: Number(d.size), host: +m[1], channel: +m[2], target: +m[3], lun: +m[4] }] : [];
  });
}

/** SCSI hosts of VMware controllers, by host number. SATA/AHCI hosts are left out. */
export function vmwareScsiHosts(): Map<number, string> {
  const out = new Map<number, string>();
  const base = '/sys/class/scsi_host';
  let names: string[] = [];
  try { names = fs.readdirSync(base); } catch { return out; }
  const drivers = new Set(Object.values(SCSI_DRIVER));
  for (const h of names) {
    const proc = readSys(path.join(base, h, 'proc_name'));
    if (drivers.has(proc)) out.set(Number(h.replace('host', '')), proc);
  }
  return out;
}

export interface HostMatch { host: number; sure: boolean; how: string }

/**
 * Which Linux SCSI host is this vSphere controller. Sure when the driver type is unique or the disks
 * already on it line up (vSphere unit = Linux target, same size); a guess when only the bus order fits.
 */
export function matchScsiHost(
  ctrl: { key: number; busNumber: number; type: string },
  controllers: Array<{ key: number; busNumber: number; type: string }>,
  vdisks: Array<{ controllerKey: number; unitNumber: number; capacityBytes: number }>,
  linux: LinuxScsiDisk[],
  hosts: Map<number, string>,
): HostMatch | null {
  const driver = SCSI_DRIVER[ctrl.type];
  const cands = [...hosts].filter(([, d]) => d === driver).map(([h]) => h).sort((a, b) => a - b);
  if (!cands.length) return null;
  if (cands.length === 1 && controllers.filter((c) => c.type === ctrl.type).length === 1) return { host: cands[0], sure: true, how: `only ${driver} host` };
  const mine = vdisks.filter((d) => d.controllerKey === ctrl.key);
  const score = (h: number) => mine.filter((v) => linux.some((l) => l.host === h && l.target === v.unitNumber && Math.abs(l.size - v.capacityBytes) < MiB)).length;
  const scored = cands.map((h) => ({ h, s: score(h) })).sort((a, b) => b.s - a.s);
  if (scored[0].s > 0 && (scored.length === 1 || scored[1].s < scored[0].s)) return { host: scored[0].h, sure: true, how: `${scored[0].s} disk(s) match` };
  const same = controllers.filter((c) => c.type === ctrl.type).sort((a, b) => a.busNumber - b.busNumber);
  if (same.length === cands.length) return { host: cands[same.findIndex((c) => c.key === ctrl.key)], sure: false, how: 'bus order' };
  return null;
}

export interface AttachPlan {
  slot: { controllerKey: number; unitNumber: number; controller: string };
  host: number | null;          // null: controller not matched, find the disk as a new one
  guess: boolean;
  stale: LinuxScsiDisk[];       // drop these first (sure mapping, vSphere has no disk there, not in use)
  staleInUse: LinuxScsiDisk[];  // same, but Linux uses them; left alone
}

/** Decide slot and Linux address for the next attach. Pure: the caller reads lsblk/sysfs and applies the result. */
export function planAttach(
  info: {
    controllers: Array<{ key: number; busNumber: number; type: string }>;
    disks: Array<{ controllerKey: number; unitNumber: number; capacityBytes: number }>;
    freeSlots: Array<{ controllerKey: number; unitNumber: number; controller: string }>;
  },
  linux: LinuxScsiDisk[], hosts: Map<number, string>, inUse: (name: string) => boolean,
): AttachPlan | null {
  const matched = new Map(info.controllers.map((c) => [c.key, matchScsiHost(c, info.controllers, info.disks, linux, hosts)] as const));
  const stale: LinuxScsiDisk[] = [];
  const staleInUse: LinuxScsiDisk[] = [];
  for (const [key, m] of matched) {
    if (!m?.sure) continue;
    const used = new Set(info.disks.filter((d) => d.controllerKey === key).map((d) => d.unitNumber));
    for (const d of linux.filter((x) => x.host === m.host && x.lun === 0 && !used.has(x.target))) (inUse(d.name) ? staleInUse : stale).push(d);
  }
  const occupied = linux.filter((d) => !stale.includes(d));
  for (const slot of info.freeSlots) {
    const m = matched.get(slot.controllerKey);
    if (!m) continue;
    if (occupied.some((d) => d.host === m.host && d.target === slot.unitNumber)) continue;
    return { slot, host: m.host, guess: !m.sure, stale, staleInUse };
  }
  return info.freeSlots[0] ? { slot: info.freeSlots[0], host: null, guess: true, stale, staleInUse } : null;
}

/** A disk Linux is using (mounted, swap, LVM/dm holder) is never dropped. */
export function diskInUse(name: string): boolean {
  const mounts = readSys('/proc/mounts') + '\n' + readSys('/proc/swaps');
  if (new RegExp(`^/dev/${name}\\d*\\s`, 'm').test(mounts)) return true;
  try {
    if (fs.readdirSync(`/sys/block/${name}/holders`).length) return true;
    for (const part of fs.readdirSync(`/sys/block/${name}`).filter((p) => p.startsWith(name))) {
      if (fs.readdirSync(`/sys/block/${name}/${part}/holders`).length) return true;
    }
  } catch { /* device gone */ }
  return false;
}

/** Remove a SCSI device from the kernel by address. vSphere is not touched. */
export async function deleteScsiDevice(addr: string) {
  if (config.mock) return;
  const p = `/sys/class/scsi_device/${addr}/device/delete`;
  if (!fs.existsSync(p)) return;
  await fs.promises.writeFile(p, '1');
  await sleep(300);
}

/**
 * Wait for the attached disk at one SCSI address. Only that address is rescanned. A device of the wrong
 * size there stops the job instead of being used.
 */
export async function waitForDiskAt(host: number, target: number, sizeBytes: number, signal: AbortSignal, timeoutMs = 120_000): Promise<string> {
  if (config.mock) { await sleep(800); return 'sdz'; }
  const deadline = Date.now() + timeoutMs;
  let scanned = 0;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('cancelled');
    const d = (await listScsiDisks()).find((x) => x.host === host && x.target === target && x.lun === 0);
    if (d) {
      if (sizeBytes > 0 && Math.abs(d.size - sizeBytes) >= MiB) {
        throw new Error(`${scsiAddr(d)} holds /dev/${d.name} of ${(d.size / GiB).toFixed(1)} GiB, but the attached disk is ${(sizeBytes / GiB).toFixed(1)} GiB. The job stopped so it does not use the wrong disk.`);
      }
      return d.name;
    }
    if (Date.now() - scanned > 3000) {
      await fs.promises.writeFile(`/sys/class/scsi_host/host${host}/scan`, `0 ${target} 0`).catch(() => {});
      scanned = Date.now();
    }
    await sleep(1000);
  }
  const seen = (await listScsiDisks().catch(() => [])).filter((x) => x.host === host).map((x) => `${scsiAddr(x)}=/dev/${x.name}`);
  throw new Error(`No disk appeared at ${host}:0:${target}:0 after ${timeoutMs / 1000} seconds. host${host} now holds: ${seen.join(', ') || 'nothing'}. Check dmesg on the worker.`);
}

/** Fallback when the controller cannot be matched to a Linux host: new disk at this target, rescanning VMware hosts only. */
export async function waitForNewDisk(before: LinuxScsiDisk[], target: number, sizeBytes: number, signal: AbortSignal, timeoutMs = 120_000): Promise<{ name: string; addr: string }> {
  if (config.mock) { await sleep(800); return { name: 'sdz', addr: '32:0:9:0' }; }
  const known = new Set(before.map((d) => d.name));
  const deadline = Date.now() + timeoutMs;
  let scanned = 0;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('cancelled');
    const hit = (await listScsiDisks()).filter((d) => !known.has(d.name) && d.target === target && Math.abs(d.size - sizeBytes) < MiB);
    if (hit.length === 1) return { name: hit[0].name, addr: scsiAddr(hit[0]) };
    if (hit.length > 1) throw new Error(`More than one new disk matches (${hit.map((h) => h.name).join(', ')}). The job stopped so it does not use the wrong disk.`);
    if (Date.now() - scanned > 5000) {
      for (const h of vmwareScsiHosts().keys()) await fs.promises.writeFile(`/sys/class/scsi_host/host${h}/scan`, '- - -').catch(() => {});
      scanned = Date.now();
    }
    await sleep(1000);
  }
  throw new Error('The attached disk did not show up on the worker (lsblk). Check the worker SCSI controller and the kernel log (dmesg).');
}

export async function setReadOnly(dev: string) {
  if (config.mock) return;
  await run('blockdev', ['--setro', `/dev/${dev}`]);
}

/** Flush and drop the device from the kernel before vSphere removes it. */
export async function dropDisk(dev: string) {
  if (config.mock) return;
  if (!fs.existsSync(`/sys/block/${dev}`)) return;
  await run('blockdev', ['--flushbufs', `/dev/${dev}`]).catch(() => {});
  fs.writeFileSync(`/sys/block/${dev}/device/delete`, '1');
  await sleep(500);
}

export async function formatAndMount(dev: string, mountPath: string) {
  fs.mkdirSync(mountPath, { recursive: true });
  if (config.mock) return;
  // lazy init keeps mkfs from writing the whole (thin) disk.
  await run('mkfs.ext4', ['-F', '-q', '-m', '0', '-L', 'vmm-scratch', '-E', 'lazy_itable_init=1,lazy_journal_init=1,nodiscard', `/dev/${dev}`], { timeout: 300_000 });
  await run('mount', ['-o', 'noatime', `/dev/${dev}`, mountPath]);
}

export async function unmountPath(mountPath: string) {
  if (config.mock) { fs.rmSync(mountPath, { recursive: true, force: true }); return; }
  const mounted = fs.readFileSync('/proc/mounts', 'utf8').split('\n').some((l) => l.split(' ')[1] === mountPath);
  if (mounted) await run('umount', [mountPath]);
  fs.rmSync(mountPath, { recursive: true, force: true });
}

export const bootId = () => (config.mock ? 'mock' : readSys('/proc/sys/kernel/random/boot_id'));

/** Spawn in its own process group so cancelling kills qemu-img started by nbdkit --run as well. */
export function spawnGroup(cmd: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const kill = () => { try { if (p.pid) process.kill(-p.pid, 'SIGTERM'); } catch { /* already gone */ } };
  signal.addEventListener('abort', kill, { once: true });
  p.on('close', () => signal.removeEventListener('abort', kill));
  return p;
}
