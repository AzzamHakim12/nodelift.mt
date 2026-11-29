import { execFile } from 'node:child_process';
import { fmtRate } from './units.js';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import type { DatastoreAccess, VmDetail } from './types.js';

const run = promisify(execFile);
export const DEFAULT_NFS_OPTIONS = 'ro,vers=3,nolock';

export interface FsStats { path: string; exists: boolean; writable: boolean; freeBytes?: number; totalBytes?: number }

export function fsStats(dir: string): FsStats {
  const out: FsStats = { path: dir, exists: fs.existsSync(dir), writable: false };
  if (!out.exists) return out;
  try { fs.accessSync(dir, fs.constants.W_OK); out.writable = true; } catch { /* read-only */ }
  try {
    const st = fs.statfsSync(dir);
    out.freeBytes = st.bavail * st.bsize;
    out.totalBytes = st.blocks * st.bsize;
  } catch { /* not a filesystem we can stat */ }
  return out;
}

/** True when something is mounted exactly at dir (per /proc/self/mounts). */
export function mountInfo(dir: string): { mounted: boolean; source?: string; fstype?: string; options?: string } {
  try {
    const target = path.resolve(dir);
    for (const line of fs.readFileSync('/proc/self/mounts', 'utf8').split('\n')) {
      const [src, mnt, fstype, opts] = line.split(' ');
      if (mnt && mnt.replace(/\\040/g, ' ') === target) return { mounted: true, source: src, fstype, options: opts };
    }
  } catch { /* non-Linux */ }
  return { mounted: false };
}

/**
 * Shares are mounted only under /mnt, /media, /srv or the work folder. A share mounted over a program or service
 * folder could replace what runs as root, so symlinks are resolved before the check.
 */
export function mountRootProblem(p: string): string | null {
  let r = path.resolve(p);
  try {
    let existing = r;
    while (!fs.existsSync(existing)) existing = path.dirname(existing);
    r = path.join(fs.realpathSync(existing), path.relative(existing, r));
  } catch { /* checked as written */ }
  const work = path.resolve(config.workDir);
  const roots = ['/mnt', '/media', '/srv', work, '/var/lib/vme-migrator/work'];
  if (roots.some((x) => r === x || r.startsWith(`${x}/`))) return null;
  return `Mount shares under /mnt, /media or /srv, or at the work folder ${work}; ${r} is not allowed.`;
}

/** Unmount only network shares in the allowed places, never a system mount. */
export function unmountProblem(mountPath: string): string | null {
  const m = mountInfo(mountPath);
  if (!m.mounted) return null;
  if (!/^(nfs4?|cifs|smb3)$/.test(m.fstype ?? '')) return `${mountPath} is not an NFS or SMB share.`;
  return mountRootProblem(mountPath);
}

export function validateAccess(a: DatastoreAccess): string | null {
  if (!a.datastore) return 'The datastore name is empty.';
  if (!['vcenter', 'mount'].includes(a.mode)) return 'Unknown read mode.';
  if (a.mode === 'mount') {
    if (!a.mountPath || !path.isAbsolute(a.mountPath)) return 'The mount path must be absolute, for example /mnt/nfs-ds01.';
    const where = mountRootProblem(a.mountPath);
    if (where) return where;
    if (a.nfsSource && !/^[\w.-]+:\/.+/.test(a.nfsSource)) return 'The NFS source must look like server:/export, for example 10.10.1.20:/vol/nfs_ds01.';
    if (a.mountOptions && !/^[\w=,.-]+$/.test(a.mountOptions)) return 'Mount options may only contain letters, digits, commas, dots, = and -.';
  }
  return null;
}

export function mountCommand(a: DatastoreAccess) {
  return `sudo mkdir -p ${a.mountPath} && sudo mount -t nfs -o ${a.mountOptions || DEFAULT_NFS_OPTIONS},nosuid,nodev ${a.nfsSource} ${a.mountPath}`;
}

export function fstabLine(a: DatastoreAccess) {
  return `${a.nfsSource} ${a.mountPath} nfs ${a.mountOptions || DEFAULT_NFS_OPTIONS},nosuid,nodev,_netdev 0 0`;
}

const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;

/** Mount the NFS export read-only. Only possible when the server runs as root. */
export const SYSTEM_DIR = /^\/(proc|sys|dev|run|boot|etc|usr|bin|sbin|lib)(\/|$)/;

export const DEFAULT_WORK_NFS_OPTIONS = 'rw,vers=3,hard,nolock';

/**
 * Mount an NFS export. Source datastores must be read-only; the work folder is
 * the one place a read-write mount is allowed (purpose 'work').
 */
export async function mountNfs(a: DatastoreAccess, purpose: 'source' | 'work' = 'source'): Promise<{ ok: boolean; message: string; command: string }> {
  if (purpose === 'work' && !a.mountOptions) a = { ...a, mountOptions: DEFAULT_WORK_NFS_OPTIONS };
  const command = mountCommand(a);
  if (!a.nfsSource) return { ok: false, message: 'Fill in the NFS source (server:/export) first.', command };
  if (config.mock) return { ok: true, message: `Mount (simulated) ${a.nfsSource} at ${a.mountPath}.`, command };
  if (mountInfo(a.mountPath).mounted) return { ok: true, message: `${a.mountPath} is already mounted.`, command };
  if (!isRoot()) {
    return { ok: false, message: 'The server is not running as root, so it cannot mount by itself. Run this command on the worker:', command };
  }
  const opts = a.mountOptions || DEFAULT_NFS_OPTIONS;
  if (purpose === 'source' && !/(^|,)ro(,|$)/.test(opts)) return { ok: false, message: 'Mount options must include "ro" so the source datastore cannot be written to.', command };
  if (purpose === 'work' && /(^|,)ro(,|$)/.test(opts)) return { ok: false, message: 'The work folder must be writable; remove the "ro" option.', command };
  if (purpose === 'work') {
    const clash = mountInfo(a.mountPath);
    if (clash.mounted) return { ok: true, message: `${a.mountPath} is already mounted.`, command };
  }
  fs.mkdirSync(a.mountPath, { recursive: true });
  try {
    await run('mount', ['-v', '-t', 'nfs', '-o', `${opts},nosuid,nodev,retry=0`, a.nfsSource, a.mountPath], { timeout: 45_000 });
    return { ok: true, message: `${a.nfsSource} mounted at ${a.mountPath} (${purpose === 'source' ? 'read-only' : 'read-write'}).`, command };
  } catch (e) {
    const ex = e as { stderr?: string; stdout?: string; killed?: boolean; signal?: string; message: string };
    const detail = [ex.stderr, ex.stdout].filter(Boolean).join(' ').trim();
    return { ok: false, message: `Mount failed: ${describeNfsError(detail, !!ex.killed)}`, command };
  }
}

function describeNfsError(out: string, timedOut: boolean): string {
  const last = out.split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
  if (timedOut) return `the NFS server did not answer within 45 seconds. Usually ports 111/2049 are blocked by a firewall, or the server only serves certain hosts. ${last}`.trim();
  if (/bad option|helper program/i.test(out)) return 'the nfs-common package is not installed on the worker (sudo apt install nfs-common).';
  if (/access denied|permission denied/i.test(out)) return `the server refused the worker IP. Add the worker IP to the allowed hosts of this export. (${last})`;
  if (/No such file|not exported|No such export/i.test(out)) return `export path not found on the server. Check with: showmount -e <server>. (${last})`;
  if (/Connection refused|timed out|No route|Program not registered/i.test(out)) return `cannot reach the NFS service on the server (ports 111/2049). (${last})`;
  if (/Protocol not supported|requested NFS version/i.test(out)) return `NFS version mismatch; try changing vers=3 to vers=4.1, or the other way round. (${last})`;
  return last || 'the mount command printed no message.';
}

export async function unmountNfs(a: DatastoreAccess): Promise<{ ok: boolean; message: string }> {
  if (config.mock) return { ok: true, message: 'Unmount (simulated).' };
  if (!mountInfo(a.mountPath).mounted) return { ok: true, message: 'Not mounted.' };
  const bad = unmountProblem(a.mountPath);
  if (bad) return { ok: false, message: bad };
  if (!isRoot()) return { ok: false, message: `Run on the worker: sudo umount ${a.mountPath}` };
  try {
    await run('umount', [a.mountPath], { timeout: 60_000 });
    return { ok: true, message: `${a.mountPath} unmounted.` };
  } catch (e) {
    return { ok: false, message: `Unmount failed: ${((e as { stderr?: string }).stderr || (e as Error).message).trim()}` };
  }
}

export interface AccessCheck { ok: boolean; label: string; detail?: string }

/**
 * Check that a mount really is the datastore: path readable, and VM disk files
 * that vCenter says live on this datastore can be found under it.
 */
export function testAccess(a: DatastoreAccess, vmsOnDatastore: VmDetail[]): { ok: boolean; checks: AccessCheck[] } {
  const checks: AccessCheck[] = [];
  if (config.mock) {
    checks.push({ ok: true, label: 'Path readable', detail: `${a.mountPath} (simulated)` });
    checks.push({ ok: true, label: 'VM files found', detail: `${vmsOnDatastore.length} VM(s) matched (simulated)` });
    return { ok: true, checks };
  }
  const st = fsStats(a.mountPath);
  checks.push({ ok: st.exists, label: 'Path ada', detail: a.mountPath });
  if (!st.exists) return { ok: false, checks };

  const m = mountInfo(a.mountPath);
  checks.push({ ok: m.mounted, label: 'Mounted', detail: m.mounted ? `${m.source} (${m.fstype})` : 'Nothing is mounted at this path; it is a plain local folder' });
  if (m.mounted) {
    const ro = /(^|,)ro(,|$)/.test(m.options ?? '');
    checks.push({ ok: ro, label: 'Read-only', detail: ro ? 'Yes' : 'This mount is writable. Remount it with the ro option.' });
  }

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(a.mountPath);
    checks.push({ ok: true, label: 'Path readable', detail: `${entries.length} item(s) at the root` });
  } catch (e) {
    checks.push({ ok: false, label: 'Path readable', detail: (e as Error).message });
    return { ok: false, checks };
  }

  const disks = vmsOnDatastore.flatMap((v) => v.disks.filter((d) => d.datastore === a.datastore).map((d) => ({ vm: v.name, d })));
  if (!disks.length) {
    checks.push({ ok: true, label: 'VM files found', detail: 'No selected VM on this datastore to match against' });
  } else {
    const found = disks.filter(({ d }) => fs.existsSync(path.join(a.mountPath, d.path)));
    const missing = disks.filter((x) => !found.includes(x)).map((x) => `${x.vm} (${x.d.path})`);
    checks.push({
      ok: found.length === disks.length,
      label: 'VM files found',
      detail: found.length === disks.length
        ? `${found.length} of ${disks.length} disks match`
        : `${found.length}/${disks.length} match. Missing: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', ...' : ''}. The mounted NFS export may not be this datastore.`,
    });
  }
  return { ok: checks.every((c) => c.ok || c.label === 'Read-only'), checks };
}

/**
 * Write and delete a test file to prove the folder is usable as scratch, and
 * measure sequential write speed (which bounds download and convert time).
 */
export async function testWorkDir(dir: string, expectMountAt?: string): Promise<{ ok: boolean; checks: AccessCheck[] }> {
  const checks: AccessCheck[] = [];
  // Without the share mounted, the test would silently measure the worker's local disk.
  if (expectMountAt && !config.mock && !mountInfo(expectMountAt).mounted) {
    checks.push({ ok: false, label: 'Share mounted', detail: `${expectMountAt} is not mounted. Click Mount first and make sure it succeeds; the test did not run so it would not measure the worker's local disk.` });
    return { ok: false, checks };
  }
  if (SYSTEM_DIR.test(path.resolve(dir))) {
    checks.push({ ok: false, label: 'Folder can be created', detail: 'A system folder cannot be the work folder.' });
    return { ok: false, checks };
  }
  if (config.mock) {
    checks.push({ ok: true, label: 'Writable', detail: `${dir} (simulated)` });
    checks.push({ ok: true, label: 'Write speed', detail: '~3.4 Gb/s (simulated)' });
    return { ok: true, checks };
  }
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {
    checks.push({ ok: false, label: 'Folder can be created', detail: (e as Error).message });
    return { ok: false, checks };
  }
  const st = fsStats(dir);
  checks.push({ ok: true, label: 'Free space', detail: st.freeBytes !== undefined ? `${(st.freeBytes / 1024 ** 3).toFixed(0)} GB` : 'unknown' });
  const m = mountInfo(dir);
  if (m.mounted) checks.push({ ok: true, label: 'Mounted', detail: `${m.source} (${m.fstype})` });

  const file = path.join(dir, `.vmm-write-test-${process.pid}`);
  const size = 256 * 1024 * 1024;
  const block = Buffer.alloc(4 * 1024 * 1024, 0x5a);
  try {
    const t0 = process.hrtime.bigint();
    const fd = fs.openSync(file, 'w');
    for (let w = 0; w < size; w += block.length) fs.writeSync(fd, block);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    const sec = Number(process.hrtime.bigint() - t0) / 1e9;
    const rate = size / sec;
    const slow = rate * 8 < 400e6;
    checks.push({ ok: true, label: 'Writable', detail: 'A 256 MB test file was written and deleted' });
    checks.push({ ok: !slow, label: 'Write speed', detail: `~${fmtRate(rate)}${slow ? '. Slow; downloads and conversions will be slow too.' : ''}` });
  } catch (e) {
    const msg = (e as Error).message;
    const hint = /EACCES|EPERM/.test(msg) ? ' If this is NFS, the export may use root_squash: allow no_root_squash for the worker IP, or grant write access to this folder.' : '';
    checks.push({ ok: false, label: 'Writable', detail: msg + hint });
  } finally {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }
  return { ok: checks.every((c) => c.ok || c.label === 'Write speed'), checks };
}
