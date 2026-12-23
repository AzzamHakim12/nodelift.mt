import crypto from 'node:crypto';
import { config } from './config.js';
import type { HvmHostApi } from './hvm.js';
import { checkDomainName } from './hvm.js';
import { mockDisksOutput, mockLegacyOutput } from './mock.js';
import { KIT_SCRIPTS, parsePrecheckOutput, readKit, runGuestDisks, runGuestLegacy, runPrecheckAt } from './precheck.js';
import type { SourceApi } from './source.js';
import { shq, SshError, SshSession } from './ssh.js';
import type { GuestAccount, GuestPrecheckResult } from './types.js';
import { winrmRun } from './winrm.js';
import { agentInstall } from './agent.js';
import type { VmeApi } from './vme.js';

// Toolkit: the kit's multi-disk script and the SLES 11 host convert, run on demand outside a migration job
// (VMs restored by Veeam or Zerto, or a check after a job). Runs live in memory and stream to the browser.

export type ToolkitKind = 'disks-before' | 'disks-after' | 'legacy-before' | 'legacy-after' | 'precheck-before' | 'sles' | 'agent';
export type GuestScript = 'disks' | 'legacy';

export interface ToolkitRun {
  id: string;
  kind: ToolkitKind;
  mode: 'check' | 'fix' | 'preview' | 'apply' | 'rollback' | 'install';
  target: string;           // VM name, IP, or domain on a host
  where: string;            // how it was reached
  fixKeys?: string[];
  status: 'running' | 'done' | 'failed';
  startedAt: string;
  endedAt?: string;
  output: string;
  result?: GuestPrecheckResult;
  error?: string;
  hint?: string;
  hostKey?: { host: string; port: number };  // set when a pinned SSH key blocked the run
  /** The request behind the run (ids only, no secrets), so the page can repeat it with fixes. */
  request?: Record<string, unknown>;
}

const runs: ToolkitRun[] = [];
const MAX_RUNS = 30;
let emit: (r: ToolkitRun) => void = () => {};
const timers = new Map<string, NodeJS.Timeout>();

export function setToolkitEmitter(fn: (r: ToolkitRun) => void) { emit = fn; }
export const listRuns = () => runs;

/**
 * Drop finished runs from the list; a run still in progress stays. With `quiet`, runs that are running or
 * already gone are skipped instead of reported. Returns the ids removed.
 */
export function removeRuns(ids?: string[], quiet = false): string[] {
  const gone = runs.filter((r) => r.status !== 'running' && (!ids || ids.includes(r.id))).map((r) => r.id);
  if (!quiet && ids?.length && !gone.length) {
    throw new Error(runs.some((r) => ids.includes(r.id)) ? 'That run is still in progress; it can be removed once it ends.' : 'That run is already gone.');
  }
  for (const id of gone) runs.splice(runs.findIndex((r) => r.id === id), 1);
  return gone;
}

function push(r: ToolkitRun) {
  runs.unshift(r);
  runs.splice(MAX_RUNS);
  emit(r);
}

function emitSoon(r: ToolkitRun) {
  if (timers.has(r.id)) return;
  timers.set(r.id, setTimeout(() => { timers.delete(r.id); emit(r); }, 300));
}

/** Start a run in the background; the caller gets the run right away and follows it over the socket. */
function start(base: Omit<ToolkitRun, 'id' | 'status' | 'startedAt' | 'output'>, script: string | (() => string), work: (r: ToolkitRun, append: (t: string) => void) => Promise<string | void>) {
  const r: ToolkitRun = { ...base, id: crypto.randomUUID().slice(0, 8), status: 'running', startedAt: new Date().toISOString(), output: '' };
  push(r);
  const append = (t: string) => { r.output += t; emitSoon(r); };
  void (async () => {
    try {
      const final = await work(r, append);
      if (typeof final === 'string') r.output = final;
      r.result = parsePrecheckOutput(r.output, typeof script === 'function' ? script() : script);
      // The precheck by address is check only; its [FIX] offers are applied through VMware Tools by a job.
      if (r.kind === 'precheck-before') r.result.fixable = [];
      r.status = /OK:\s*\d+\s+FIXED:/.test(r.output) ? 'done' : 'failed';
      if (r.status === 'failed') r.error ??= r.result.lines[0]?.replace(/^\[FAIL\]\s*/, '') || 'The script produced no summary.';
    } catch (e) {
      r.status = 'failed';
      r.error = (e as Error).message;
      if (e instanceof SshError) {
        r.hint = e.hint;
        if (/host key/.test(e.message)) r.hostKey = { host: base.where.split(':')[0], port: Number(base.where.split(':')[1] ?? 22) };
      }
    } finally {
      r.endedAt = new Date().toISOString();
      const t = timers.get(r.id);
      if (t) { clearTimeout(t); timers.delete(r.id); }
      emit(r);
    }
  })();
  return r;
}

const safeKeys = (keys: string[] | undefined) => (keys ?? []).filter((k) => /^[a-z0-9]+$/.test(k));

/** Before migration, in the source VM through VMware Tools (no network access to the VM needed). */
export function guestBefore(o: { script: GuestScript; source: SourceApi; vmId: string; account: GuestAccount; fixKeys?: string[] }) {
  const fixKeys = safeKeys(o.fixKeys);
  if (o.script === 'legacy' && o.account.os !== 'linux') throw new Error('The older-Linux check runs on Linux VMs: pick a Linux account.');
  const request = { sourceId: o.source.conn.id, vmId: o.vmId, accountId: o.account.id };
  return start({ kind: `${o.script}-before`, mode: fixKeys.length ? 'fix' : 'check', target: o.vmId, where: `${o.source.conn.host} (VMware Tools)`, fixKeys, request },
    o.script === 'legacy' ? KIT_SCRIPTS.legacyLinux : KIT_SCRIPTS.disksLinux, async (r) => {
      const vm = await o.source.getVm(o.vmId);
      r.target = vm.name;
      emit(r);
      const run = o.script === 'legacy' ? runGuestLegacy : runGuestDisks;
      const res = await run({ guest: o.source.guest(), vm, account: o.account, fixKeys, signal: new AbortController().signal });
      return res.output;
    });
}

/**
 * By address: SSH for Linux, WinRM for Windows. After migration in the VM on VME, or before migration in a source VM
 * whose VMware Tools do not run.
 */
export function guestAfter(o: { script: GuestScript; os: 'linux' | 'windows'; host: string; port?: number; account: GuestAccount; fixKeys?: string[]; phase?: 'before' | 'after' }) {
  const fixKeys = safeKeys(o.fixKeys);
  const phase = o.phase === 'before' ? 'before' : 'after';
  if (o.script === 'legacy' && o.os !== 'linux') throw new Error('The older-Linux check runs on Linux VMs.');
  if (o.account.os !== o.os) throw new Error(`Account "${o.account.name}" is for ${o.account.os}; pick a ${o.os} account.`);
  const port = o.port || (o.os === 'windows' ? 5985 : 22);
  if (!/^[A-Za-z0-9.:-]+$/.test(o.host)) throw new Error('Enter an IP address or host name.');
  const script = o.script === 'legacy' ? KIT_SCRIPTS.legacyLinux : o.os === 'windows' ? KIT_SCRIPTS.disksWindows : KIT_SCRIPTS.disksLinux;
  const request = { os: o.os, host: o.host, port, accountId: o.account.id, phase };
  return start({ kind: `${o.script}-${phase}`, mode: fixKeys.length ? 'fix' : 'check', target: o.host, where: `${o.host}:${port}`, fixKeys, request }, script, async (r, append) => {
    if (config.mock) {
      await new Promise((res) => setTimeout(res, 1500));
      if (o.account.password === 'salah') throw new SshError(`Login to ${o.host} failed.`, 'Wrong username or password.');
      return o.script === 'legacy'
        ? mockLegacyOutput(`ip:${o.host}`, phase, fixKeys, o.host, true)
        : mockDisksOutput(`ip:${o.host}`, o.os, phase, fixKeys, o.host);
    }
    if (o.os === 'linux') {
      const s = await SshSession.open({ host: o.host, port, username: o.account.username, password: o.account.password });
      try {
        append(`Connected to ${o.host} as ${o.account.username}${s.root ? '' : ' (sudo)'}. Host key ${s.fingerprint}.\n\n`);
        const args = `--phase=${phase} ${fixKeys.length ? `--fix=${fixKeys.join(',')}` : '--check'} --lang=en`;
        await s.runScript(script, readKit(script), args, { sudo: !s.root, onOutput: append });
        return r.output;
      } finally { s.close(); }
    }
    append(`Connecting to ${o.host}:${port} over WinRM as ${o.account.username}...\n\n`);
    const out = await winrmRun({
      host: o.host, port, username: o.account.username, password: o.account.password, script_name: script,
      script_b64: readKit(script).toString('base64'),
      args: ['-Phase', phase, ...(fixKeys.length ? ['-Fix', fixKeys.join(',')] : ['-CheckOnly']), '-Lang', 'en'],
    });
    return r.output + out;
  });
}

/**
 * The VirtIO precheck by address, check only: for a source VM whose VMware Tools do not run. Same scripts and rules as
 * the job's fallback (runNetworkPrecheck): fixes are not applied this way.
 */
export function precheckAt(o: { os: 'linux' | 'windows'; host: string; account: GuestAccount }) {
  if (o.account.os !== o.os) throw new Error(`Account "${o.account.name}" is for ${o.account.os}; pick a ${o.os} account.`);
  if (!/^[A-Za-z0-9.:-]+$/.test(o.host)) throw new Error('Enter an IP address or host name.');
  const port = o.os === 'windows' ? 5985 : 22;
  const request = { os: o.os, host: o.host, accountId: o.account.id };
  let script: string = o.os === 'windows' ? KIT_SCRIPTS.windows : KIT_SCRIPTS.linux;
  const r = start({ kind: 'precheck-before', mode: 'check', target: o.host, where: `${o.host}:${port}`, request }, () => script, async (run, append) => {
    append(`Connecting to ${o.host}:${port} over ${o.os === 'windows' ? 'WinRM' : 'SSH'} as ${o.account.username}. Check only: fixes are applied by a migration job through VMware Tools, or by running the kit in the VM.\n\n`);
    const res = await runPrecheckAt({ os: o.os, host: o.host, account: o.account, signal: new AbortController().signal, log: (m) => append(`${m}\n`) });
    script = res.script;
    return run.output + res.output;
  });
  return r;
}

/**
 * The same switch the migration job makes, for instances whose disks are VirtIO (created by VME or by this tool).
 * The kit script only rewrites SCSI disks (a Veeam restore); on VirtIO disks it would change the NIC alone.
 * The original definition goes to the same ~/vm-xml/<name>.xml.bak, so the kit's --rollback still works.
 */
export function slesSwitchAll(o: { api: HvmHostApi; vm: string; forceOff?: boolean; start?: boolean }) {
  checkDomainName(o.vm);
  return start({ kind: 'sles', mode: 'apply', target: o.vm, where: `${o.api.conn.host}:${o.api.conn.port}` }, KIT_SCRIPTS.hvmConvert, async (_r, append) => {
    const c = { ok: 0, fixed: 0, warn: 0, fail: 0 };
    const say = (l: string) => append(`${l}\n`);
    const summary = (msg: string) => { say(''); say('== Summary'); say(`   OK: ${c.ok}   FIXED: ${c.fixed}   WARN: ${c.warn}   FAIL: ${c.fail}`); say(`   ${msg}`); };
    say(`Nodelift SATA + e1000 switch | ${o.api.conn.host} | VM: ${o.vm} | VirtIO and SCSI disks`);
    say(''); say('== 1. VM');
    const state = await o.api.domState(o.vm);
    say(`           State: ${state}`);
    if (state !== 'shut off') {
      if (!o.forceOff) { c.fail++; say('   [FAIL]  The VM must be powered off before it is changed. Tick "Power it off first" or stop it in VME.'); summary('Nothing was changed.'); return; }
      await o.api.destroy(o.vm);
      c.fixed++; say('   [FIXED] VM powered off (virsh destroy; the VM is not deleted)');
    } else { c.ok++; say('   [OK]    The VM is powered off'); }
    say(''); say('== 2. Changes');
    const r = await o.api.convertSataE1000(o.vm);
    if (!r.changes.length) { c.ok++; say('   [OK]    Nothing to change: disks are SATA and the NIC is e1000.'); }
    for (const ch of r.changes) { c.fixed++; say(`   [FIXED] ${ch}`); }
    say(`           Original definition: ${r.backup} (roll back with the kit's Roll back button)`);
    if (o.start) {
      say(''); say('== 3. Start');
      say('           Before starting: the source VM must be off or disconnected on VMware (IP conflict).');
      await o.api.start(o.vm);
      c.fixed++; say('   [FIXED] VM started');
    }
    summary(r.changes.length ? 'Done. Verify from the VM console: ip a, ip route, ping the gateway.' : 'The VM is already converted.');
  });
}

/** SLES 11 (or other old Linux) restored to VME: the kit's convert script on the HVM node. */
export function slesConvert(o: { api: HvmHostApi; vm: string; mode: 'preview' | 'apply' | 'rollback'; forceOff?: boolean; start?: boolean }) {
  checkDomainName(o.vm);
  const args = [shq(o.vm), o.mode === 'preview' ? '--dry-run' : o.mode === 'rollback' ? '--rollback --yes' : '--yes',
    ...(o.mode === 'apply' && o.forceOff ? ['--force-off'] : []), ...(o.mode === 'apply' && o.start ? ['--start'] : []), '--lang=en'].join(' ');
  return start({ kind: 'sles', mode: o.mode, target: o.vm, where: `${o.api.conn.host}:${o.api.conn.port}` }, KIT_SCRIPTS.hvmConvert, async (_r, append) => {
    const res = await o.api.runKitScript(KIT_SCRIPTS.hvmConvert, readKit(KIT_SCRIPTS.hvmConvert), args, append, new AbortController().signal);
    return res.output;
  });
}

/** At most five agent installs run at once; the rest wait in their run. */
let agentSlots = 5;
const agentQueue: Array<() => void> = [];
async function agentSlot(): Promise<() => void> {
  if (agentSlots > 0) agentSlots--;
  else await new Promise<void>((res) => agentQueue.push(res));
  return () => { const next = agentQueue.shift(); if (next) next(); else agentSlots++; };
}

/** VME agent check or install on several VME servers, one Toolkit run per server. */
export function agentRuns(o: { vme: VmeApi; servers: Array<{ id: number; name: string; os: 'windows' | 'linux' | 'other'; host?: string }>;
  accounts: { windows?: GuestAccount; linux?: GuestAccount }; mode: 'check' | 'install'; reinstall?: boolean; vmeId?: string }) {
  return o.servers.map((sv) => {
    const account = sv.os === 'windows' ? o.accounts.windows : sv.os === 'linux' ? o.accounts.linux : o.accounts.windows ?? o.accounts.linux;
    if (!account) throw new Error(`Pick a ${sv.os === 'linux' ? 'Linux' : 'Windows'} account for ${sv.name}.`);
    const request = { serverId: sv.id, accountId: account.id, host: sv.host, vmeId: o.vmeId };
    return start({ kind: 'agent', mode: o.mode, target: sv.name, where: sv.host || 'address from VME', request }, 'vme-agent', async (r, append) => {
      append('Waiting for a free slot (5 installs run at once)...\n');
      const release = await agentSlot();
      try {
        r.output = '';
        const out = await agentInstall({ vme: o.vme, serverId: sv.id, account, host: sv.host, mode: o.mode, reinstall: o.reinstall, say: (l) => append(`${l}\n`) });
        if (out.host) r.where = out.host;
        return r.output;
      } finally { release(); }
    });
  });
}
