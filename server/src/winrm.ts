import { spawn } from 'node:child_process';
import path from 'node:path';
import { SshError } from './ssh.js';
import { pythonBin } from './winfix.js';

/** Runs one PowerShell script on a Windows VM through scripts/winrm-run.py; the script is removed from the VM afterwards. */
export function winrmRun(input: Record<string, unknown>, limitMs = 20 * 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(pythonBin, [path.resolve(import.meta.dirname, '../scripts/winrm-run.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`WinRM run did not finish within ${Math.round(limitMs / 60_000)} minutes.`)); }, limitMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', () => {
      clearTimeout(timer);
      let j: { ok: boolean; output?: string; error?: string; kind?: string };
      try { j = JSON.parse(out.trim().split('\n').pop() ?? ''); } catch { return reject(new Error(`WinRM helper failed: ${err.trim().slice(-400)}`)); }
      if (j.ok) return resolve(j.output ?? '');
      const hint = j.kind === 'auth'
        ? 'Use the built-in Administrator (.\\Administrator) or a domain admin.'
        : j.kind === 'connect'
          ? 'On the VM, run as Administrator: Enable-PSRemoting -Force -SkipNetworkProfileCheck, then Set-NetFirewallRule -Name "WINRM-HTTP-In-TCP*" -RemoteAddress Any. Check that port 5985 is reachable from the worker.'
          : j.kind === 'worker'
            ? 'This is a problem on the Nodelift worker, not in the VM. Report it with the Nodelift version.'
            : undefined;
      reject(new SshError(`WinRM: ${j.error}`, hint, j.kind));
    });
    p.stdin.end(JSON.stringify(input));
  });
}

