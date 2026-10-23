import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { kitPath } from './precheck.js';

// VirtIO driver injection for converted Windows disks with virt-v2v-in-place (libguestfs project).
// virt-v2v pre-installs the boot storage driver with its own driver package configuration, copies all
// virtio-win drivers into C:\Windows\Drivers\VirtIO and adds first-boot scripts (pnputil, qemu-ga).

const run = promisify(execFile);
const V2V = 'virt-v2v-in-place';
const RHSRVANY = '/usr/share/virt-tools/rhsrvany.exe';
const treeScript = path.resolve(import.meta.dirname, '../scripts/virtio-tree.py');
const pythonBin = process.env.VMM_PYTHON ?? '/usr/bin/python3';

export interface V2vStatus {
  ok: boolean;
  reason?: string;
  source?: string;          // directory or ISO handed to virt-v2v as VIRTIO_WIN
  sourceKind?: 'iso' | 'kit' | 'env';
  version?: string;         // virtio-win version when built from the kit
}

const virtioCacheRoot = () => path.resolve(config.dataDir, '..', 'virtio-win');

async function hasBinary(name: string) {
  try { await run('sh', ['-c', `command -v ${name}`]); return true; } catch { return false; }
}

let building: Promise<V2vStatus> | null = null;

/** Driver tree built from the kit's virtio-win-guest-tools.exe, cached per file hash. */
async function kitTree(): Promise<V2vStatus> {
  const exe = kitPath('virtio-win-guest-tools.exe');
  if (!exe) return { ok: false, reason: 'virtio-win-guest-tools.exe is not in the precheck kit' };
  const hash = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex').slice(0, 16);
  const dir = path.join(virtioCacheRoot(), hash);
  const meta = path.join(virtioCacheRoot(), `${hash}.json`);
  if (fs.existsSync(dir) && fs.existsSync(meta)) {
    const m = JSON.parse(fs.readFileSync(meta, 'utf8')) as { version?: string };
    return { ok: true, source: dir, sourceKind: 'kit', version: m.version };
  }
  if (!building) {
    building = (async (): Promise<V2vStatus> => {
      fs.mkdirSync(virtioCacheRoot(), { recursive: true });
      fs.rmSync(dir, { recursive: true, force: true });
      let out = '';
      try {
        out = (await run(pythonBin, [treeScript, '--exe', exe, '--out', dir], { timeout: 300_000, maxBuffer: 4 * 1024 * 1024 })).stdout;
      } catch (e) {
        out = (e as { stdout?: string }).stdout ?? '';
      }
      const r = JSON.parse(out.trim().split('\n').pop() || '{"ok":false,"error":"no output"}') as { ok: boolean; error?: string; version?: string };
      if (!r.ok) return { ok: false, reason: `Could not extract drivers from virtio-win-guest-tools.exe: ${r.error}` };
      fs.writeFileSync(meta, JSON.stringify(r));
      return { ok: true, source: dir, sourceKind: 'kit', version: r.version };
    })().finally(() => { building = null; });
  }
  return building;
}

/** Ready when virt-v2v-in-place, rhsrvany.exe and a virtio-win driver source are all present. */
export async function v2vStatus(): Promise<V2vStatus> {
  if (config.mock) return { ok: true, source: '/var/lib/vme-migrator/virtio-win (demo)', sourceKind: 'kit', version: '0.1.285' };
  if (!(await hasBinary(V2V))) return { ok: false, reason: 'virt-v2v-in-place is missing. Install: sudo apt install virt-v2v' };
  if (!fs.existsSync(RHSRVANY)) return { ok: false, reason: 'rhsrvany.exe is missing. Install: sudo apt install rhsrvany' };
  if (!fs.readdirSync('/boot').some((f) => f.startsWith('vmlinuz'))) return { ok: false, reason: 'No kernel in /boot for the libguestfs appliance' };
  const env = process.env.VMM_VIRTIO_WIN;
  if (env) return fs.existsSync(env) ? { ok: true, source: env, sourceKind: 'env' } : { ok: false, reason: `VMM_VIRTIO_WIN=${env} does not exist` };
  // The official ISO, when someone installed it, wins over the kit: it is what virt-v2v is tested with.
  for (const p of ['/usr/share/virtio-win/virtio-win.iso', '/usr/share/virtio-win']) {
    if (fs.existsSync(p)) return { ok: true, source: p, sourceKind: 'iso' };
  }
  if (!(await hasBinary('msiinfo')) || !(await hasBinary('cabextract'))) {
    return { ok: false, reason: 'msitools and cabextract are needed to extract drivers from the kit. Install: sudo apt install msitools cabextract' };
  }
  return kitTree();
}

export function describeVirtio(s: V2vStatus) {
  if (s.sourceKind === 'kit') return `kit precheck (virtio-win ${s.version ?? '?'})`;
  if (s.sourceKind === 'iso') return s.source ?? 'ISO virtio-win';
  return `VMM_VIRTIO_WIN=${s.source}`;
}

export interface V2vResult { ok: boolean; error?: string; uefi?: boolean; lines: string[] }

/** Modify the qcow2 in place. Success needs virt-v2v's own confirmation line, not only exit 0. */
export async function runV2v(disk: string, source: string, signal: AbortSignal, onLine: (line: string) => void): Promise<V2vResult> {
  if (config.mock) {
    for (const l of ['Inspecting the source', 'Converting Windows Server 2019 Standard to run on KVM', 'This guest has virtio drivers installed.']) {
      await new Promise((r) => setTimeout(r, 600));
      onLine(l);
    }
    return { ok: true, uefi: true, lines: [] };
  }
  return new Promise((resolve, reject) => {
    const p = spawn(V2V, ['-i', 'disk', '-if', 'qcow2', '--block-driver', 'virtio-blk', disk], {
      env: { ...process.env, LIBGUESTFS_BACKEND: 'direct', VIRTIO_WIN: source }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    const lines: string[] = [];
    const take = (d: Buffer) => {
      for (const raw of String(d).split('\n')) {
        // "[  25.0] Inspecting the source" -> "Inspecting the source"
        const l = raw.replace(/^\[\s*[\d.]+\]\s*/, '').replace(/^virt-v2v-in-place:\s*/, '').trim();
        if (!l || /^If reporting bugs|^virt-v2v-in-place -v -x/.test(l)) continue;
        lines.push(l);
        onLine(l);
      }
    };
    p.stdout.on('data', take);
    p.stderr.on('data', take);
    const kill = () => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(() => { kill(); reject(new Error('virt-v2v did not finish within 60 minutes.')); }, 60 * 60_000);
    const onAbort = () => { kill(); reject(new Error('cancelled')); };
    signal.addEventListener('abort', onAbort, { once: true });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const installed = lines.some((l) => /virtio drivers installed/i.test(l));
      const noDrivers = lines.find((l) => /no virtio drivers available/i.test(l));
      const err = lines.find((l) => /^error:/i.test(l));
      const uefi = lines.some((l) => /requires UEFI/i.test(l));
      if (code === 0 && installed && !noDrivers) return resolve({ ok: true, uefi, lines });
      resolve({ ok: false, uefi, lines, error: (err ?? noDrivers ?? `virt-v2v exited with code ${code} without injecting VirtIO drivers`).replace(/^error:\s*/i, '') });
    });
  });
}
