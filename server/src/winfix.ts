import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

// Offline boot fix for converted Windows disks (scripts/vme-winfix.py, libguestfs).

export interface WinFixResult {
  status: 'ok' | 'fixed' | 'fail';
  error?: string;
  filesystem?: string;
  current?: string | null;
  changes: string[];
  warnings: string[];
  ready?: string[];
  mapped?: Record<string, boolean | null>;
  backup?: string;
  driverFiles?: Record<string, boolean>;
}

export const winfixScript = path.resolve(import.meta.dirname, '../scripts/vme-winfix.py');
export const pythonBin = process.env.VMM_PYTHON ?? '/usr/bin/python3';

/** libguestfs needs its Python bindings and a host kernel in /boot to build its appliance. */
export async function winfixAvailable(): Promise<{ ok: boolean; reason?: string }> {
  if (config.mock) return { ok: true };
  if (!fs.existsSync(winfixScript)) return { ok: false, reason: `Script ${winfixScript} is missing` };
  const py = await new Promise<{ code: number | null; err: string }>((resolve) => {
    const p = spawn(pythonBin, ['-c', 'import guestfs'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => resolve({ code: -1, err: e.message }));
    p.on('close', (code) => resolve({ code, err }));
  });
  if (py.code !== 0) return { ok: false, reason: 'The Python guestfs module is missing. Install: sudo apt install python3-guestfs' };
  let kernels: string[] = [];
  try { kernels = fs.readdirSync('/boot').filter((f) => f.startsWith('vmlinuz')); } catch { /* no /boot */ }
  if (!kernels.length) return { ok: false, reason: 'No kernel in /boot for the libguestfs appliance' };
  return { ok: true };
}

export async function runWinFix(disk: string, signal: AbortSignal, onLine: (line: string) => void, check = false, sanOnline = false): Promise<WinFixResult> {
  if (config.mock) {
    await new Promise((r) => setTimeout(r, 1500));
    if (check) return { status: 'ok', current: 'ControlSet001', ready: ['viostor'], mapped: { vioscsi: true, viostor: true }, changes: [], warnings: [] };
    return {
      status: 'fixed', filesystem: '/dev/sda2', current: 'ControlSet001', ready: ['vioscsi', 'viostor'], mapped: { vioscsi: true, viostor: true },
      changes: ['ControlSet001\\vioscsi: Start, removed StartOverride', 'ControlSet001\\viostor: Start, removed StartOverride',
        ...(sanOnline ? ['ControlSet001\\partmgr: SanPolicy default -> 1 (OnlineAll)'] : [])], warnings: [],
      backup: '/Windows/System32/config/SYSTEM.vmm-bak',
    };
  }
  return new Promise((resolve, reject) => {
    // direct: no libvirt on the worker. TCG is used when the worker has no nested virtualization.
    const p = spawn(pythonBin, [winfixScript, '--disk', disk, '--format', 'qcow2', ...(check ? ['--check'] : []), ...(sanOnline ? ['--san-online'] : [])], {
      env: { ...process.env, LIBGUESTFS_BACKEND: 'direct' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    let out = '';
    let err = '';
    const kill = () => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(() => { kill(); reject(new Error('The offline boot fix did not finish within 30 minutes.')); }, 30 * 60_000);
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
      const last = out.trim().split('\n').pop() ?? '';
      try {
        resolve(JSON.parse(last) as WinFixResult);
      } catch {
        reject(new Error(`The offline fix script returned no result. ${err.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`));
      }
    });
  });
}
