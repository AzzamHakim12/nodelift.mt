import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { resolveKitFile } from './kit.js';
import { SshSession } from './ssh.js';
import { winrmRun } from './winrm.js';
import { kitFileInfo } from './kitinfo.js';
import type { GuestOps } from './vim.js';
import type { GuestAccount, GuestPrecheckResult, PrecheckResult, VmDetail } from './types.js';

// Hook for the existing VirtIO precheck tool.
//
// Until it is wired in, the step reports "not-integrated" and the job continues
// with a warning. To plug a tool in without touching this code, set
// VMM_PRECHECK_CMD to a command that:
//   - reads the VM detail as JSON on stdin (see VmDetail in types.ts)
//   - prints {"status":"pass"|"warn"|"fail","detail":"..."} on stdout
//   - exits 0 (a non-zero exit is treated as "fail")

export interface PrecheckProvider {
  run(vm: VmDetail, signal: AbortSignal): Promise<PrecheckResult>;
}

class NotIntegrated implements PrecheckProvider {
  async run(): Promise<PrecheckResult> {
    return { status: 'not-integrated', detail: 'VirtIO precheck is not integrated. Make sure the VirtIO drivers were prestaged by hand.' };
  }
}

class CommandPrecheck implements PrecheckProvider {
  constructor(private cmd: string) {}

  run(vm: VmDetail, signal: AbortSignal) {
    return new Promise<PrecheckResult>((resolve) => {
      const p = spawn(this.cmd, { shell: true, signal });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('error', (e) => resolve({ status: 'fail', detail: `Precheck could not run: ${e.message}` }));
      p.on('close', (code) => {
        try {
          const r = JSON.parse(out.trim().split('\n').pop() ?? '{}') as PrecheckResult;
          if (code !== 0 && r.status === 'pass') r.status = 'fail';
          resolve({ status: r.status ?? 'fail', detail: r.detail ?? '' });
        } catch {
          resolve({ status: 'fail', detail: `The precheck output is not JSON (exit code ${code}). ${err.slice(-300)}` });
        }
      });
      p.stdin.end(JSON.stringify(vm));
    });
  }
}

export function createPrecheck(): PrecheckProvider {
  const cmd = process.env.VMM_PRECHECK_CMD;
  return cmd ? new CommandPrecheck(cmd) : new NotIntegrated();
}

/**
 * Guest OS families that VME's own conversion docs list as supported (2016+ for
 * Windows). Older ones are not blocked, only flagged, since some boot fine with
 * older virtio-win drivers or an IDE/SATA controller.
 */
export function guestOsWarning(vm: VmDetail): string | null {
  const s = `${vm.guestOS} ${vm.guestFullName ?? ''}`;
  if (/2003|LONGHORN|Server 2008(?! R2)/i.test(s)) {
    return 'Windows Server 2008 non-R2 / 2003: current VirtIO drivers do not support this OS. It will most likely fail to boot on HVM.';
  }
  if (/2008 R2|WINDOWS_7_SERVER|2012|WINDOWS_8_SERVER/i.test(s)) {
    return 'Windows Server 2008 R2/2012: outside the documented OS list (2016 and later). Test in a lab first.';
  }
  return null;
}

// Guest precheck with the VME migration kit, run inside the source VM through
// VMware Tools. Check mode changes nothing; fix mode applies every fix the kit
// offers (the caller reboots the VM and checks again).

export const KIT_SCRIPTS = {
  windows: 'vme-precheck-windows.ps1',
  linux: 'vme-precheck-new-linux-distro.sh',
  sles11: 'vme-precheck-sles11-rhellold.sh',
  disksLinux: 'vme-disks-linux.sh',
  disksWindows: 'vme-disks-windows.ps1',
  hvmConvert: 'hvm-sles11-rhellold-convert.sh',
  legacyLinux: 'vme-linux-legacy.sh',
  guestTools: 'virtio-win-guest-tools.exe',
} as const;

export function kitPath(file: string) {
  return resolveKitFile(file)?.path ?? null;
}

/** Each kit file with what it is for and which version it comes from (Worker page). */
export function kitStatus() {
  return Object.values(KIT_SCRIPTS).map((f) => {
    const r = resolveKitFile(f);
    const st = r ? fs.statSync(r.path) : null;
    const info = kitFileInfo(f);
    return { file: f, purpose: info?.purpose ?? f, where: info?.where ?? '', present: !!st, from: r?.from.label ?? '', bytes: st?.size ?? 0, modified: st?.mtime.toISOString() };
  });
}

export function readKit(file: string) {
  const p = kitPath(file);
  if (!p) throw new Error(`${kitFileInfo(file)?.purpose ?? file} (${file}) is missing: not in the active kit version nor in the bundled kit.`);
  return fs.readFileSync(p);
}

export function parsePrecheckOutput(raw: string, script: string): GuestPrecheckResult {
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
  const m = /OK:\s*(\d+)\s+FIXED:\s*(\d+)\s+WARN:\s*(\d+)\s+FAIL:\s*(\d+)/.exec(text);
  const all = text.split('\n').map((l) => l.trim());
  const lines = findingLines(text);
  // "[FIX]   agent: question" marks a fix the kit offers; the key is what -Fix / --fix= accepts.
  const fixable = all.map((l) => /^\[FIX\]\s+([a-z0-9]+):\s*(.*)$/.exec(l)).filter((x): x is RegExpExecArray => !!x)
    .map((x) => ({ key: x[1], text: x[2].replace(/\s*\((tidak dipilih|not selected)\)$/, '') }))
    .filter((f, i, a) => a.findIndex((g) => g.key === f.key) === i);
  const output = text.length > 40_000 ? text.slice(0, 2_000) + '\n...\n' + text.slice(-38_000) : text;
  if (!m) {
    return { status: 'fail', counts: { ok: 0, fixed: 0, warn: 0, fail: 1 }, lines: [`[FAIL] ${explainNoSummary(text)}`], output, script, fixable: [] };
  }
  const counts = { ok: +m[1], fixed: +m[2], warn: +m[3], fail: +m[4] };
  return { status: counts.fail ? 'fail' : counts.warn ? 'warn' : 'pass', counts, lines, output, script, fixable };
}

/**
 * The tagged findings, each WARN or FAIL followed by the kit's indented lines under it (what to do about it),
 * as entries that start with two spaces. Up to 12 such lines per finding.
 */
export function findingLines(text: string): string[] {
  const out: string[] = [];
  let under = 0;
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (/^\[(FAIL|WARN|FIXED|FIX)\]/.test(l)) { out.push(l); under = /^\[(FAIL|WARN)\]/.test(l) ? 12 : 0; continue; }
    if (!l || !/^\s/.test(raw) || /^(\[|==|OK:)/.test(l)) { under = 0; continue; }
    if (under-- > 0) out.push(`  ${l.slice(0, 300)}`);
  }
  return out;
}

function explainNoSummary(text: string) {
  // PowerShell 2.0 (Windows Server 2008 R2 without WMF 3.0+) does not know -RunAsAdministrator.
  if (/#requires/i.test(text) && /must be in one of the following formats|shellid|not in the correct format/i.test(text)) {
    return 'PowerShell 2.0 on this VM: the precheck needs PowerShell 3.0 or later (Windows Server 2012, or 2008 R2 with SP1 and WMF 5.1). Use Windows legacy mode, or install SP1, KB4474419 and WMF 5.1 first.';
  }
  if (/The shell cannot be started|Object reference not set to an instance of an object/i.test(text)) {
    return 'PowerShell did not start through VMware Tools (common with PowerShell 2.0, or an account that never signed in to this VM). Sign in once with this account on the console, or use Windows legacy mode.';
  }
  if (/#requires/i.test(text)) return 'The script needs full Administrator rights. Use the built-in Administrator account (.\\Administrator); other admin accounts are limited by UAC through VMware Tools.';
  if (/Run as root|Jalankan sebagai root/i.test(text)) return 'The script needs root. Use root or a user with sudo.';
  if (/sorry, you must have a tty|requiretty/i.test(text)) return 'sudo on this VM requires a terminal (requiretty). Use the root account.';
  if (/incorrect password|Sorry, try again/i.test(text)) return 'Wrong sudo password.';
  const tail = text.trim().split('\n').slice(-3).join(' ').slice(0, 300);
  return `The precheck output has no summary.${tail ? ` Last lines: ${tail}` : ''}`;
}

export interface GuestPrecheckRun {
  guest: GuestOps;
  vm: VmDetail;
  account: GuestAccount;
  fixKeys?: string[];         // empty or absent: check only
  script?: string;            // script picked by the check run
  signal: AbortSignal;
  log: (msg: string) => void;
}

/** Windows older than Server 2012: PowerShell 2.0 by default and no VirtIO drivers in current virtio-win. */
export function isOldWindows(vm: Pick<VmDetail, 'guestOS' | 'guestFullName'>) {
  const s = `${vm.guestOS} ${vm.guestFullName ?? ''}`;
  if (/2012|2016|2019|2022|2025|Windows 1[01]/i.test(s)) return false;
  return /WINDOWS_7|LONGHORN|WINNET|WIN_2000|WIN_XP|WIN_VISTA|2003|Server 2008|Windows 7|Windows Vista|Windows XP/i.test(s);
}

export function guestOsOf(vm: VmDetail): 'windows' | 'linux' {
  return /WIN/i.test(vm.guestOS) || /windows/i.test(vm.guestFullName ?? '') ? 'windows' : 'linux';
}

/** Upload a kit script into the source VM through VMware Tools, run it, and return its output. */
async function runKitInGuest(o: {
  guest: GuestOps; vm: VmDetail; account: GuestAccount; dir: string; script: string; args: string;
  extra?: string[]; signal: AbortSignal; timeoutMs: number;
}): Promise<string> {
  const { guest, vm, account, dir } = o;
  const auth = { username: account.username, password: account.password };
  const windows = guestOsOf(vm) === 'windows';
  const at = (f: string) => `${dir}${windows ? '\\' : '/'}${f}`;
  await guest.upload(vm.id, auth, at(o.script), readKit(o.script));
  for (const f of o.extra ?? []) await guest.upload(vm.id, auth, at(f), readKit(f));
  if (windows) {
    const root = (await guest.env(vm.id, auth, 'SystemRoot')) || 'C:\\Windows';
    const ps = `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    // cmd /s /c strips only the outer quotes, so the quoted paths inside survive.
    const inner = `"${ps}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${at(o.script)}" ${o.args} > "${at('out.txt')}" 2>&1`;
    const pid = await guest.start(vm.id, auth, `${root}\\System32\\cmd.exe`, `/s /c "${inner}"`, dir);
    await guest.waitExit(vm.id, auth, pid, o.signal, o.timeoutMs);
  } else {
    const root = account.username === 'root';
    if (!root) await guest.upload(vm.id, auth, at('pw.txt'), Buffer.from(account.password + '\n'));
    // The password file never reaches the command line; it is removed right after sudo reads it.
    const run = root
      ? `bash ./${o.script} ${o.args} > out.txt 2>&1`
      : `chmod 600 pw.txt; sudo -S -p "" bash ./${o.script} ${o.args} < pw.txt > out.txt 2>&1; rm -f pw.txt`;
    const pid = await guest.start(vm.id, auth, '/bin/bash', `-c 'cd "${dir}" && ${run}'`, dir);
    await guest.waitExit(vm.id, auth, pid, o.signal, o.timeoutMs);
  }
  return (await guest.download(vm.id, auth, at('out.txt'))).toString('utf8');
}

async function withGuestDir<T>(guest: GuestOps, vm: VmDetail, account: GuestAccount, fn: (dir: string) => Promise<T>): Promise<T> {
  const auth = { username: account.username, password: account.password };
  const st = await guest.status(vm.id);
  if (!st.toolsRunning || !st.opsReady) throw new ToolsNotReady('VMware Tools in the source VM is not running or not ready for Guest Operations.');
  const os = guestOsOf(vm);
  if (os !== account.os) throw new Error(`Account "${account.name}" is for ${account.os}, but this VM runs ${os}.`);
  const dir = await guest.makeTempDir(vm.id, auth, 'vmm-precheck-');
  try { return await fn(dir); } finally { await guest.removeDir(vm.id, auth, dir).catch(() => {}); }
}

export async function runGuestPrecheck(r: GuestPrecheckRun): Promise<GuestPrecheckResult> {
  const { guest, vm, account, fixKeys, signal } = r;
  const fix = !!fixKeys?.length;
  const timeoutMs = fix ? 45 * 60_000 : 10 * 60_000;
  return withGuestDir(guest, vm, account, async (dir) => {
    if (guestOsOf(vm) === 'windows') {
      const tools = `${dir}\\${KIT_SCRIPTS.guestTools}`;
      if (fix) r.log(`Uploading ${KIT_SCRIPTS.guestTools} to the VM (driver source for fixes)...`);
      // -GuestToolsBundled tells the check that the installer arrives with the fix run, so a missing
      // driver is offered as [FIX] storage instead of failing with "no driver source".
      const mode = fix ? `-Fix ${fixKeys!.join(',')} -GuestTools "${tools}"` : '-CheckOnly -GuestToolsBundled';
      const out = await runKitInGuest({ guest, vm, account, dir, script: KIT_SCRIPTS.windows, args: `${mode} -Lang en -LogDir "${dir}"`, extra: fix ? [KIT_SCRIPTS.guestTools] : [], signal, timeoutMs });
      return parsePrecheckOutput(out, KIT_SCRIPTS.windows);
    }
    const args = `${fix ? `--fix=${fixKeys!.join(',')}` : '--check'} --lang=en`;
    const runLinux = (script: string) => runKitInGuest({ guest, vm, account, dir, script, args, signal, timeoutMs });
    // The fix run reuses the script the check picked, so SLES 11 never gets the new-distro fixes.
    if (r.script === KIT_SCRIPTS.sles11) return parsePrecheckOutput(await runLinux(KIT_SCRIPTS.sles11), KIT_SCRIPTS.sles11);
    let out = await runLinux(KIT_SCRIPTS.linux);
    let script: string = KIT_SCRIPTS.linux;
    if (/SLES 11/.test(out) && !/OK:\s*\d+\s+FIXED/.test(out)) {
      r.log('SLES 11 detected, using the SLES 11 precheck script.');
      script = KIT_SCRIPTS.sles11;
      out = await runLinux(script);
    }
    return parsePrecheckOutput(out, script);
  });
}

/** VMware Tools cannot run anything in the guest: the precheck can still check over WinRM or SSH. */
export class ToolsNotReady extends Error {}

/**
 * The precheck in check mode over the network, for a source VM whose Guest Operations are not available: WinRM
 * (5985) on Windows, SSH (22) on Linux. Fixes are never applied this way; the Windows fixes need the guest tools
 * installer in the VM, which only the VMware Tools path uploads.
 */
export async function runNetworkPrecheck(r: { vm: VmDetail; account: GuestAccount; host: string; signal: AbortSignal; log: (msg: string) => void }): Promise<GuestPrecheckResult> {
  const os = guestOsOf(r.vm);
  if (os !== r.account.os) throw new Error(`Account "${r.account.name}" is for ${r.account.os}, but this VM runs ${os}.`);
  const res = await runPrecheckAt({ os, host: r.host, account: r.account, signal: r.signal, log: r.log });
  return parsePrecheckOutput(res.output, res.script);
}

/** The precheck in check mode by address (also the Toolkit's Precheck tab). Returns the raw output and the script used. */
export async function runPrecheckAt(r: { os: 'windows' | 'linux'; host: string; account: GuestAccount; signal: AbortSignal; log: (msg: string) => void }): Promise<{ output: string; script: string }> {
  const { os, account, host, signal } = r;
  if (config.mock) {
    await new Promise((res) => setTimeout(res, 1500));
    if (account.password === 'salah') throw new Error(`Login to ${host} failed: wrong username or password.`);
    return { output: mockNetworkOutput(os, host), script: os === 'windows' ? KIT_SCRIPTS.windows : KIT_SCRIPTS.linux };
  }
  if (os === 'windows') {
    const out = await winrmRun({
      host, port: 5985, username: account.username, password: account.password, script_name: KIT_SCRIPTS.windows,
      script_b64: readKit(KIT_SCRIPTS.windows).toString('base64'), args: ['-CheckOnly', '-GuestToolsBundled', '-Lang', 'en'],
    }, 10 * 60_000);
    return { output: out, script: KIT_SCRIPTS.windows };
  }
  const s = await SshSession.open({ host, port: 22, username: account.username, password: account.password });
  try {
    const runLinux = async (script: string) => (await s.runScript(script, readKit(script), '--check --lang=en', { sudo: !s.root, signal })).output;
    let script: string = KIT_SCRIPTS.linux;
    let out = await runLinux(script);
    if (/SLES 11/.test(out) && !/OK:\s*\d+\s+FIXED/.test(out)) {
      r.log('SLES 11 detected, using the SLES 11 precheck script.');
      script = KIT_SCRIPTS.sles11;
      out = await runLinux(script);
    }
    return { output: out, script };
  } finally { s.close(); }
}

function mockNetworkOutput(os: 'windows' | 'linux', host: string) {
  if (os === 'windows') {
    return [`VME pre-migration check | DEMO over WinRM ${host} | mode: check`, '== 4. VirtIO storage drivers (vioscsi, viostor)',
      '   [FAIL]  VirtIO storage drivers are not ready. The VM will BSOD with INACCESSIBLE_BOOT_DEVICE on VME.', '   [FIX]   storage: Install and register as boot-start?',
      '', 'Summary', '   OK: 5   FIXED: 0   WARN: 0   FAIL: 1'].join('\n');
  }
  return [`VME pre-migration check | DEMO over SSH ${host} | mode: check`, '== 4. VirtIO drivers in initramfs',
    '   [OK]    virtio_pci, virtio_blk, virtio_scsi, virtio_net present in every kernel', '== 5. QEMU guest agent',
    '   [FIX]   agent: qemu-guest-agent missing. Install it now (needs repository access)?',
    '   [WARN]  qemu-guest-agent missing (does not block booting, but VME cannot read IP/status).',
    '           Common cause: RHEL is not registered or the AppStream repo is disabled. Options:',
    '           - register: subscription-manager register',
    '', 'Summary', '   OK: 6   FIXED: 0   WARN: 1   FAIL: 0'].join('\n');
}

/** The kit's multi-disk script, before phase, in the source VM through VMware Tools. */
export function runGuestDisks(r: { guest: GuestOps; vm: VmDetail; account: GuestAccount; fixKeys?: string[]; signal: AbortSignal }) {
  return runGuestBefore(r, 'disks');
}

/** The older-Linux script (vme-linux-legacy.sh), before phase, in a Linux source VM through VMware Tools. */
export function runGuestLegacy(r: { guest: GuestOps; vm: VmDetail; account: GuestAccount; fixKeys?: string[]; signal: AbortSignal }) {
  if (guestOsOf(r.vm) === 'windows') throw new Error('The older-Linux check is for Linux VMs.');
  return runGuestBefore(r, 'legacy');
}

async function runGuestBefore(r: { guest: GuestOps; vm: VmDetail; account: GuestAccount; fixKeys?: string[]; signal: AbortSignal }, kind: 'disks' | 'legacy'): Promise<GuestPrecheckResult> {
  const { guest, vm, account, fixKeys, signal } = r;
  const fix = !!fixKeys?.length;
  const windows = guestOsOf(vm) === 'windows';
  const script = kind === 'legacy' ? KIT_SCRIPTS.legacyLinux : windows ? KIT_SCRIPTS.disksWindows : KIT_SCRIPTS.disksLinux;
  const args = windows
    ? `-Phase before ${fix ? `-Fix ${fixKeys!.join(',')}` : '-CheckOnly'} -Lang en`
    : `--phase=before ${fix ? `--fix=${fixKeys!.join(',')}` : '--check'} --lang=en`;
  return withGuestDir(guest, vm, account, async (dir) =>
    parsePrecheckOutput(await runKitInGuest({ guest, vm, account, dir, script, args, signal, timeoutMs: 10 * 60_000 }), script));
}

/** Run a short script in the guest as the guest account (no sudo, no elevation prompt) and return its output. */
async function runSnippet(guest: GuestOps, vm: VmDetail, account: GuestAccount, body: string, signal: AbortSignal, timeoutMs = 3 * 60_000) {
  return withGuestDir(guest, vm, account, async (dir) => {
    const auth = { username: account.username, password: account.password };
    const windows = guestOsOf(vm) === 'windows';
    if (windows) {
      const root = (await guest.env(vm.id, auth, 'SystemRoot')) || 'C:\\Windows';
      await guest.upload(vm.id, auth, `${dir}\\nl-snippet.cmd`, Buffer.from(body.replace(/\n/g, '\r\n')));
      const pid = await guest.start(vm.id, auth, `${root}\\System32\\cmd.exe`, `/s /c ""${dir}\\nl-snippet.cmd" > "${dir}\\out.txt" 2>&1"`, dir);
      await guest.waitExit(vm.id, auth, pid, signal, timeoutMs);
      return (await guest.download(vm.id, auth, `${dir}\\out.txt`)).toString('utf8');
    }
    await guest.upload(vm.id, auth, `${dir}/nl-snippet.sh`, Buffer.from(body));
    const pid = await guest.start(vm.id, auth, '/bin/bash', `-c 'cd "${dir}" && bash ./nl-snippet.sh > out.txt 2>&1'`, dir);
    await guest.waitExit(vm.id, auth, pid, signal, timeoutMs);
    return (await guest.download(vm.id, auth, `${dir}/out.txt`)).toString('utf8');
  });
}

export interface GuestRoles { dc: boolean; dns: boolean; adsync: boolean; cluster: boolean; detail: string[] }

const WINDOWS_ROLES = `@echo off
wmic computersystem get domainrole /value
echo NTDS:
sc query NTDS | find "STATE"
echo DNS:
sc query DNS | find "STATE"
echo ADSYNC:
sc query ADSync | find "STATE"
`;

// bash 3.2 safe: SLES 11 and RHEL 5 run this too.
const LINUX_CLUSTER = `for s in pacemakerd pacemaker corosync; do
  if pgrep -x "$s" >/dev/null 2>&1; then echo "ACTIVE:$s"; fi
done
if ls /dev/disk/by-id 2>/dev/null | grep -qi sbd; then echo "SBD:by-id"; fi
if [ -f /etc/sysconfig/sbd ] && grep -q '^SBD_DEVICE=..*' /etc/sysconfig/sbd; then echo "SBD:config"; fi
if ls /usr/sbin/fence_vmware* >/dev/null 2>&1; then echo "FENCE:vmware"; fi
echo DONE
`;

/** Domain controller, DNS server and Entra Connect (Windows), or a Pacemaker cluster node (Linux). Works on PowerShell 2.0 and bash 3.2. */
export async function detectGuestRoles(guest: GuestOps, vm: VmDetail, account: GuestAccount, signal: AbortSignal): Promise<GuestRoles> {
  const windows = guestOsOf(vm) === 'windows';
  const out = (await runSnippet(guest, vm, account, windows ? WINDOWS_ROLES : LINUX_CLUSTER, signal)).replace(/\r/g, '');
  return parseGuestRoles(out, windows);
}

export function parseGuestRoles(out: string, windows: boolean): GuestRoles {
  const r: GuestRoles = { dc: false, dns: false, adsync: false, cluster: false, detail: [] };
  if (windows) {
    const role = Number(/DomainRole=(\d)/i.exec(out)?.[1] ?? -1);
    const running = (tag: string) => new RegExp(`${tag}:\\s*\\n[^\\n]*STATE[^\\n]*RUNNING`, 'i').test(out);
    r.dc = role === 4 || role === 5 || running('NTDS');
    r.dns = running('DNS');
    r.adsync = running('ADSYNC');
    if (r.dc) r.detail.push(role === 5 ? 'primary domain controller (PDC emulator role holder)' : 'domain controller');
    if (r.dns) r.detail.push('DNS server');
    if (r.adsync) r.detail.push('Entra Connect (ADSync service running)');
    return r;
  }
  const active = [...out.matchAll(/ACTIVE:(\S+)/g)].map((m) => m[1]);
  if (active.length) r.detail.push(`cluster services running: ${[...new Set(active)].join(', ')}`);
  if (/SBD:/.test(out)) r.detail.push('SBD fencing device configured');
  if (/FENCE:vmware/.test(out)) r.detail.push('VMware fence agent installed');
  r.cluster = active.length > 0 || /SBD:/.test(out);
  return r;
}

/** Pause the Entra Connect sync scheduler (needs an elevated account, like the precheck). Returns the new state. */
export async function pauseEntraSync(guest: GuestOps, vm: VmDetail, account: GuestAccount, signal: AbortSignal) {
  const ps = "Import-Module ADSync; Set-ADSyncScheduler -SyncCycleEnabled $false; 'SyncCycleEnabled=' + (Get-ADSyncScheduler).SyncCycleEnabled";
  const out = await runSnippet(guest, vm, account, `@echo off\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${ps}"\n`, signal);
  const m = /SyncCycleEnabled=(True|False)/i.exec(out);
  if (!m) throw new Error(`Set-ADSyncScheduler gave no answer: ${out.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
  return m[1].toLowerCase() === 'false';
}
