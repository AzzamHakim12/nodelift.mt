/**
 * HPE VME (Morpheus) agent install, pushed from the worker over WinRM (Windows) or SSH (Linux).
 * Used by the job's "VME agent" step and by the Toolkit's agent page. VME's own "Install Agent" connects from the
 * Manager and often fails without a clear reason; here every stage reports what it checked.
 * Output uses the kit format ([OK]/[WARN]/[FAIL]/[FIXED] lines and a summary), so the Toolkit shows it like a kit run.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { config } from './config.js';
import { guestIpProblem } from './guestip.js';
import type { ManagerKeys } from './http.js';
import { shq, SshError, SshSession } from './ssh.js';
import type { GuestAccount } from './types.js';
import type { VmeApi, VmeServer } from './vme.js';
import { winrmRun } from './winrm.js';

const SCRIPTS = path.resolve(import.meta.dirname, '../scripts');
/** File name of the Windows agent installer on the Manager. VERIFY on other VME versions. */
export const AGENT_MSI = process.env.VMM_AGENT_MSI || 'MorpheusAgentSetup-4_5.msi';

export type AgentMode = 'auto' | 'script' | 'off';

export interface AgentRequest {
  vme: VmeApi;
  serverId: number;
  account: GuestAccount;
  host?: string;               // address typed by the user; otherwise the first IP VME knows
  mode: 'check' | 'install';
  reinstall?: boolean;         // install even when VME already shows an agent
  askManager?: boolean;        // when the worker cannot reach the VM, let VME Manager try its own install
  justStarted?: boolean;       // the job just started the instance: VME's power state can lag, the port check decides
  say: (line: string) => void;
  signal?: AbortSignal;
}

export interface AgentOutcome { installed: boolean; reason?: string; host?: string; server?: VmeServer }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tcpOpen(host: string, port: number, ms = 5000): Promise<boolean> {
  if (config.mock) return sleep(300).then(() => !/^10\.20\.40\.19$/.test(host));
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(ms, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Fills a script template. Each key is a whole line that must occur exactly once; a placeholder left anywhere
 * afterwards is an error, so a template change can never ship a script with an unfilled value.
 */
export function fillTemplate(template: string, lines: Record<string, string>): string {
  let out = template;
  for (const [line, value] of Object.entries(lines)) {
    const found = out.split(line).length - 1;
    if (found !== 1) throw new Error(`Script template: "${line}" found ${found} times, expected once.`);
    out = out.replace(line, () => value);
  }
  const left = /__[A-Z0-9]+__/.exec(out);
  if (left) throw new Error(`Script template: ${left[0]} was not filled in.`);
  return out;
}

/** The install script for one server, with its apiKey in it. Also served as "Download agent script". */
export function agentScript(os: 'windows' | 'linux', manager: string, apiKey: string, keys: ManagerKeys | null): { name: string; body: string } {
  if (keys && (!/^[0-9A-F]{40}$/.test(keys.sha1) || !/^[A-Za-z0-9+/]{43}=$/.test(keys.spkiSha256))) throw new Error('Bad Manager certificate keys.');
  if (os === 'windows') {
    const t = fs.readFileSync(path.join(SCRIPTS, 'vme-agent-install.ps1'), 'utf8');
    return { name: 'nodelift-agent-install.ps1', body: fillTemplate(t, {
      "$Manager = '__MANAGER__'": `$Manager = ${psq(manager)}`, "$ApiKey = '__APIKEY__'": `$ApiKey = ${psq(apiKey)}`, "$Msi = '__MSI__'": `$Msi = ${psq(AGENT_MSI)}`,
      "$Sha1 = '__SHA1__'": `$Sha1 = ${psq(keys?.sha1 ?? '')}`,
    }) };
  }
  const t = fs.readFileSync(path.join(SCRIPTS, 'vme-agent-install.sh'), 'utf8');
  return { name: 'nodelift-agent-install.sh', body: fillTemplate(t, {
    'M=__MANAGER__': `M=${shq(manager)}`, 'K=__APIKEY__': `K=${shq(apiKey)}`, 'P=__PIN__': `P=${shq(keys ? `sha256//${keys.spkiSha256}` : '')}`,
  }) };
}

export function probeScript(os: 'windows' | 'linux', host: string, port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Bad Manager port: ${port}`);
  if (os === 'windows') {
    return fillTemplate(fs.readFileSync(path.join(SCRIPTS, 'vme-agent-probe.ps1'), 'utf8'), { "$m = '__HOST__'": `$m = ${psq(host)}`, '$p = __PORT__': `$p = ${port}` });
  }
  return fillTemplate(fs.readFileSync(path.join(SCRIPTS, 'vme-agent-probe.sh'), 'utf8'), { 'm=__HOST__': `m=${shq(host)}`, 'p=__PORT__': `p=${port}` });
}

const NETFX: [number, string][] = [[528040, '4.8'], [461808, '4.7.2'], [461308, '4.7.1'], [460798, '4.7'], [394802, '4.6.2'], [394254, '4.6.1'],
  [393295, '4.6'], [379893, '4.5.2'], [378675, '4.5.1'], [378389, '4.5']];
/** ".NET Framework 4.5.1" from the registry Release value; "no .NET Framework 4" when it is missing. */
export function netFxName(release?: string) {
  const r = Number(release) || 0;
  if (!r) return 'no .NET Framework 4';
  return `.NET Framework ${NETFX.find(([min]) => r >= min)?.[1] ?? '4.0'}`;
}
/** Older than 4.6. The agent MSI failed with 1603 on Server 2012 R2 with .NET 4.5.1 in the lab (2026-12-01). */
export const oldNetFx = (release?: string) => (Number(release) || 0) < 393295;

const kv = (out: string) => Object.fromEntries(out.split(/\r?\n/).map((l) => /^([A-Z0-9]+)=(.*)$/.exec(l.trim())).filter((x): x is RegExpExecArray => !!x).map((x) => [x[1], x[2].trim()]));

/** Runs a script in the guest and returns its output. */
async function runInGuest(os: 'windows' | 'linux', host: string, account: GuestAccount, name: string, body: string, signal?: AbortSignal, onOutput?: (t: string) => void): Promise<string> {
  if (os === 'windows') {
    return winrmRun({ host, port: 5985, username: account.username, password: account.password, script_name: name, script_b64: Buffer.from(body).toString('base64'), args: [] }, 15 * 60_000);
  }
  const s = await SshSession.open({ host, port: 22, username: account.username, password: account.password });
  try {
    const r = await s.runScript(name, body, '', { sudo: !s.root, signal, onOutput });
    return r.output;
  } finally { s.close(); }
}

/** Demo mode: canned guest answers. MIR-LEGACY08 has no TLS 1.2; a password "salah" fails the login. */
async function mockGuest(kind: 'probe' | 'install', srv: VmeServer, account: GuestAccount): Promise<string> {
  await sleep(kind === 'probe' ? 900 : 2500);
  if (account.password === 'salah') throw new SshError(`Login to ${srv.ips[0] ?? srv.name} failed.`, 'Wrong username or password.');
  const old = /LEGACY08/i.test(srv.name);
  if (kind === 'probe') {
    return srv.os === 'windows'
      ? `PS=${old ? 2 : 5}\nNET4=${old ? 0 : 528040}\nTLS12=${old ? 'no' : 'yes'}\nDNS=yes\nTCP=yes\nAGENT=none\nQGA=${old ? 'none' : 'Running'}\n`
      : 'OS=Rocky Linux 9.4\nCURL=yes\nWGET=no\nDNS=yes\nTCP=yes\nAGENT=none\nQGA=Running\n';
  }
  return srv.os === 'windows' ? `Downloaded ${AGENT_MSI} from the Manager\nmsiexec exit code: 0\nRESULT=ok\n` : 'Install script downloaded from the Manager, running it\nInstall script exit code: 0\nRESULT=ok\n';
}

/**
 * Check (and install) the agent on one VME server. Never throws for problems in the VM: they become [FAIL] lines and
 * `installed: false` with a reason. Only a cancel or a VME API failure on the first read throws.
 */
export async function agentInstall(r: AgentRequest): Promise<AgentOutcome> {
  const c = { ok: 0, fixed: 0, warn: 0, fail: 0 };
  let secret = '';
  const say = (l: string) => r.say(secret ? l.split(secret).join('***') : l);
  const ok = (m: string) => { c.ok++; say(`   [OK]    ${m}`); };
  const fixed = (m: string) => { c.fixed++; say(`   [FIXED] ${m}`); };
  const warn = (m: string) => { c.warn++; say(`   [WARN]  ${m}`); };
  const fail = (m: string) => { c.fail++; say(`   [FAIL]  ${m}`); return m; };
  const info = (m: string) => say(`           ${m}`);
  const end = (msg: string, out: AgentOutcome): AgentOutcome => {
    say(''); say('== Summary');
    say(`   OK: ${c.ok}   FIXED: ${c.fixed}   WARN: ${c.warn}   FAIL: ${c.fail}`);
    say(`   ${msg}`);
    return out;
  };
  const cancelled = () => { if (r.signal?.aborted) throw new Error('cancelled'); };

  say(`Nodelift VME agent | server #${r.serverId} | ${r.mode === 'check' ? 'check only' : 'install'}`);
  say(''); say('== 1. Server in VME');
  const srv = await r.vme.getServer(r.serverId);
  secret = srv.apiKey ?? '';
  const server: VmeServer = { ...srv, apiKey: undefined } as VmeServer;
  info(`Name: ${srv.name}   OS: ${srv.osName ?? srv.os}   Power: ${srv.powerState ?? '?'}`);
  const os = srv.os === 'other' ? r.account.os : srv.os;
  if (srv.os === 'other') warn(`VME does not say which OS this is; using the ${os} account.`);
  if (r.account.os !== os) return end('Nothing was changed.', { installed: false, server, reason: fail(`The VM runs ${os}, but account "${r.account.name}" is for ${r.account.os}.`) });
  if (srv.powerState && srv.powerState !== 'on') {
    if (!r.justStarted) return end('Nothing was changed.', { installed: false, server, reason: fail('The VM is not powered on.') });
    info(`VME still shows power "${srv.powerState}" for the instance just started; the VM itself is checked below.`);
  }
  if (srv.agentInstalled && !r.reinstall) {
    ok(`VME already shows an agent${srv.agentVersion ? ` (version ${srv.agentVersion})` : ''}.`);
    return end('Nothing to do. Tick "Install again" to replace it.', { installed: true, server });
  }
  if (srv.agentInstalled) info('VME shows an agent; it is installed again as asked.');
  else ok('VME shows no agent yet');
  if (!secret && r.mode === 'install') return end('Nothing was changed.', { installed: false, server, reason: fail('VME did not return the apiKey of this server, so no install script can be made. Check that the VME user may manage servers.') });

  cancelled();
  say(''); say('== 2. Address');
  const host = r.host?.trim() || srv.ips[0];
  if (!host) {
    return end('Nothing was changed.', { installed: false, server, reason: fail('VME knows no usable IP address for this VM. Enter the IP, or install QEMU Guest Agent in the VM so VME can see it.') });
  }
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) return end('Nothing was changed.', { installed: false, server, reason: fail(`"${host}" is not an IP address or host name.`) });
  const bad = guestIpProblem(host);
  if (bad) return end('Nothing was changed.', { installed: false, server, reason: fail(`${host} ${bad}, so the VM cannot be reached there. Enter the VM's own IP address.`) });
  ok(`Reaching the VM at ${host}${r.host ? ' (entered)' : ' (from VME)'}`);

  let manager = '';
  try { manager = await r.vme.applianceUrl(); } catch (e) { return end('Nothing was changed.', { installed: false, server, host, reason: fail(`Could not read the Appliance URL from VME: ${(e as Error).message}`) }); }
  const mu = new URL(manager);
  const mport = Number(mu.port) || (mu.protocol === 'http:' ? 80 : 443);
  info(`The agent connects back to ${manager} (Appliance URL).`);

  cancelled();
  say(''); say('== 3. From the worker');
  const port = os === 'windows' ? 5985 : 22;
  if (!(await tcpOpen(host, port))) {
    const why = fail(os === 'windows'
      ? `WinRM port 5985 on ${host} does not answer the worker. In the VM, as Administrator: Enable-PSRemoting -Force -SkipNetworkProfileCheck, and allow port 5985 in the firewall.`
      : `SSH port 22 on ${host} does not answer the worker. Start sshd in the VM and allow port 22.`);
    if (r.mode === 'install' && r.askManager) return askManager(r, server, host, port, say, c, end, why);
    return end(r.mode === 'check' ? 'Check done.' : 'Nothing was changed. Download the agent script and run it in the VM.', { installed: false, server, host, reason: why });
  }
  ok(`${os === 'windows' ? 'WinRM 5985' : 'SSH 22'} answers`);

  let probe: Record<string, string>;
  try {
    const out = config.mock ? await mockGuest('probe', { ...server, ips: [host] }, r.account) : await runInGuest(os, host, r.account, os === 'windows' ? 'nodelift-agent-probe.ps1' : 'nodelift-agent-probe.sh', probeScript(os, mu.hostname, mport), r.signal);
    probe = kv(out);
  } catch (e) {
    const hint = e instanceof SshError && e.hint ? ` ${e.hint}` : '';
    const what = e instanceof SshError && (e.kind === 'run' || e.kind === 'worker') ? `Running the check in the VM as ${r.account.username} failed` : `Login as ${r.account.username} failed`;
    return end('Nothing was changed.', { installed: false, server, host, reason: fail(`${what}: ${(e as Error).message}${hint}`) });
  }
  ok(`Logged in as ${r.account.username}`);

  say(''); say('== 4. Inside the VM');
  let blocked = '';
  if (os === 'windows') {
    info(`PowerShell ${probe.PS ?? '?'}, .NET 4 release ${probe.NET4 && probe.NET4 !== '0' ? probe.NET4 : 'not installed'}`);
    if (probe.TLS12 === 'yes') ok('TLS 1.2 is available to .NET');
    else blocked ||= fail('TLS 1.2 is not available to .NET, so the agent cannot download from the Manager. Install .NET 4.5 or later (on 2008 R2 with .NET 3.5.1: KB3154518), then run again.');
    if (oldNetFx(probe.NET4)) warn(`${netFxName(probe.NET4)}: the agent install failed with msiexec error 1603 on .NET 4.5.1 in testing. Install .NET Framework 4.8 first (on 2012 R2, KB2919355 before it), restart, then install the agent.`);
  } else {
    info(probe.OS ?? '');
    if (probe.CURL === 'yes' || probe.WGET === 'yes') ok(`${probe.CURL === 'yes' ? 'curl' : 'wget'} is installed`);
    else blocked ||= fail('Neither curl nor wget is installed; the install script needs one of them.');
  }
  if (probe.DNS === 'yes') ok(`${mu.hostname} resolves`);
  else blocked ||= fail(`${mu.hostname} does not resolve inside the VM. Add a DNS entry or a hosts file line, or set the Appliance URL to an IP.`);
  if (probe.TCP === 'yes') ok(`The VM reaches the Manager on port ${mport}`);
  else blocked ||= fail(`The VM cannot reach ${mu.hostname} on port ${mport}. Open the firewall or route from this VM to the Manager.`);
  if (probe.QGA && probe.QGA !== 'none') ok('QEMU Guest Agent runs');
  else warn('QEMU Guest Agent is not running: VME cannot see the VM\'s IP by itself. Install it from the virtio-win ISO (guest-agent folder) or the qemu-guest-agent package.');
  if (probe.AGENT && probe.AGENT !== 'none') info(`An agent service is already in the VM (${probe.AGENT}).`);

  if (r.mode === 'check') return end(blocked ? 'Fix the FAIL lines, then install.' : 'Ready to install.', { installed: false, server, host, reason: blocked || undefined });
  if (blocked) return end('Nothing was installed.', { installed: false, server, host, reason: blocked });

  cancelled();
  say(''); say('== 5. Install');
  await r.vme.setServerLogin(r.serverId, { username: r.account.username, password: r.account.password, host, port })
    .then(() => info('Login and address saved on the server record in VME.'), (e: Error) => warn(`Could not save the login on the server record in VME: ${e.message}`));
  const script = agentScript(os, manager, secret, await r.vme.managerKeys(manager).catch(() => null));
  let out = '';
  try {
    out = config.mock
      ? await mockGuest('install', server, r.account).then((o) => { (r.vme as { markAgent?: (id: number) => void }).markAgent?.(r.serverId); return o; })
      : await runInGuest(os, host, r.account, script.name, script.body, r.signal, (t) => t.split('\n').forEach((l) => l.trim() && !/^RESULT=/.test(l) && info(l.trim())));
  } catch (e) {
    return end('The agent was not installed.', { installed: false, server, host, reason: fail(`Running the install script failed: ${(e as Error).message}`) });
  }
  if (os === 'windows' || config.mock) out.split(/\r?\n/).filter((l) => l.trim() && !/^RESULT=/.test(l.trim())).forEach((l) => info(l.trim()));
  const res = /RESULT=(ok|fail:?(.*))/.exec(out);
  if (!res || res[1] !== 'ok') {
    let why = res?.[2]?.trim() || 'The install script gave no result.';
    if (os === 'windows' && /exit code 1603\b/.test(why) && oldNetFx(probe.NET4)) why += ` This VM has ${netFxName(probe.NET4)}: install .NET Framework 4.8, restart, and run the install again.`;
    return end('The agent was not installed.', { installed: false, server, host, reason: fail(why) });
  }
  fixed('Agent installed and its service runs in the VM');
  return verify(r, server, host, say, ok, warn, end);
}

async function verify(r: AgentRequest, server: VmeServer, host: string, say: (l: string) => void, ok: (m: string) => void, warn: (m: string) => void,
  end: (msg: string, out: AgentOutcome) => AgentOutcome): Promise<AgentOutcome> {
  say(''); say('== 6. In VME');
  const until = Date.now() + (config.mock ? 3000 : 3 * 60_000);
  for (;;) {
    if (r.signal?.aborted) throw new Error('cancelled');
    const s = await r.vme.getServer(r.serverId).catch(() => null);
    if (s?.agentInstalled) {
      ok(`VME shows the agent${s.agentVersion ? ` (version ${s.agentVersion})` : ''}`);
      return end('Done.', { installed: true, server: { ...server, agentInstalled: true }, host });
    }
    if (Date.now() > until) break;
    await sleep(config.mock ? 1000 : 10_000);
  }
  warn('The agent runs in the VM, but VME does not show it yet after 3 minutes. Refresh the server page in VME Manager in a few minutes.');
  return end('Installed in the VM; VME has not confirmed it yet.', { installed: true, server, host });
}

/** The worker cannot reach the VM: VME Manager may still reach it from its own network. */
async function askManager(r: AgentRequest, server: VmeServer, host: string, port: number, say: (l: string) => void, c: { ok: number; fixed: number; warn: number; fail: number },
  end: (msg: string, out: AgentOutcome) => AgentOutcome, why: string): Promise<AgentOutcome> {
  say(''); say('== 4. VME Manager install');
  try {
    await r.vme.setServerLogin(r.serverId, { username: r.account.username, password: r.account.password, host, port });
    await r.vme.requestAgentInstall(r.serverId, { username: r.account.username, password: r.account.password });
    say('           Asked VME Manager to install the agent itself.');
  } catch (e) {
    c.warn++; say(`   [WARN]  VME Manager did not accept the install request: ${(e as Error).message}`);
    return end('Nothing was installed. Download the agent script and run it in the VM.', { installed: false, server, host, reason: why });
  }
  const res = await verify(r, server, host, say, (m) => { c.ok++; say(`   [OK]    ${m}`); }, () => {}, (_m, o) => o);
  if (res.installed && (await r.vme.getServer(r.serverId).catch(() => null))?.agentInstalled) {
    c.fixed++;
    return end('Done through VME Manager.', res);
  }
  c.fail++; say('   [FAIL]  VME Manager did not install the agent within 3 minutes either.');
  return end('Nothing was installed. Download the agent script and run it in the VM.', { installed: false, server, host, reason: why });
}
