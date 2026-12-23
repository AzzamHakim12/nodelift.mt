import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, sourceLabel, timeShort, type MigrationJob, type StatusInfo, type ToolkitRun, type VmDetail, type VmeServer, type VmSummary } from '../api';
import { HelpButton } from '../help';
import { Dialog, Empty, Field, Loading, Notice, Segmented, Tag, type Tone } from '../ui';
import { PageHead } from './Wizard';

type Tab = 'precheck' | 'disks' | 'legacy' | 'sles' | 'agent';
type GuestScript = 'disks' | 'legacy';

const KIND_LABEL: Record<ToolkitRun['kind'], string> = {
  'precheck-before': 'Precheck by address', 'disks-before': 'Multi-disk, before', 'disks-after': 'Multi-disk, after',
  'legacy-before': 'Older Linux, before', 'legacy-after': 'Older Linux, after', sles: 'SLES 11 convert', agent: 'VME agent',
};
const MODE_LABEL: Record<ToolkitRun['mode'], string> = { check: 'check', fix: 'fix', preview: 'preview', apply: 'apply', rollback: 'roll back', install: 'install' };

export function Toolkit({ status, runs, jobs }: { status: StatusInfo | null; runs: ToolkitRun[]; jobs: MigrationJob[] }) {
  const [tab, setTab] = useState<Tab>(() => (['precheck', 'legacy', 'sles', 'agent'] as Tab[]).find((t) => window.location.hash.includes(`/${t}`)) ?? 'disks');
  const [viewId, setViewId] = useState('');
  // The run returned by the API, shown until the socket delivers its updates.
  const [started, setStarted] = useState<ToolkitRun | null>(null);
  const show = (r: ToolkitRun) => { setStarted(r); setViewId(r.id); };
  // DESIGN.md 9.4: the precheck by address first (blue), then one card per tool. A card opens its form below.
  const tools: Array<[Tab, string, string]> = [
    ['precheck', 'Precheck by address', 'VirtIO precheck over SSH or WinRM for a VM whose VMware Tools do not run.'],
    ['disks', 'Multi-disk check', 'Disk order, mounts and drive letters, before and after the move.'],
    ['legacy', 'Older Linux', 'SLES 10/11, RHEL and CentOS 5 to 7: display driver, Tools at boot, NIC names.'],
    ['agent', 'VME agents', 'Check or install the VME agent on VMs that already run in VME.'],
    ['sles', 'SLES 11 convert', 'Switch an HVM domain to SATA disks and an e1000 NIC, or roll it back.'],
  ];
  const kinds = tab === 'sles' || tab === 'agent' ? [tab] : tab === 'precheck' ? ['precheck-before'] : [`${tab}-before`, `${tab}-after`];
  const mine = runs.filter((r) => kinds.includes(r.kind));
  const view = mine.find((r) => r.id === viewId) ?? (started?.id === viewId ? started : null);
  const finished = mine.filter((r) => r.status !== 'running');
  const [clearing, setClearing] = useState(false);
  const [listErr, setListErr] = useState('');
  const [removingId, setRemovingId] = useState('');

  // The socket event "toolkit-runs-removed" takes the runs off the list for every open page.
  const removeOne = async (r: ToolkitRun) => {
    setListErr(''); setRemovingId(r.id);
    try { await api.del(`/api/toolkit/runs/${r.id}`); if (viewId === r.id) setViewId(''); if (started?.id === r.id) setStarted(null); }
    catch (x) { setListErr((x as Error).message); }
    finally { setRemovingId(''); }
  };
  const removeFinished = async () => {
    setClearing(false); setListErr('');
    try {
      await api.post('/api/toolkit/runs/remove', { ids: finished.map((r) => r.id) });
      if (finished.some((r) => r.id === viewId)) setViewId('');
      if (started && finished.some((r) => r.id === started.id)) setStarted(null);
    } catch (x) { setListErr((x as Error).message); }
  };

  return (
    <>
      <PageHead title="Toolkit" lead="The migration kit's scripts on demand: multi-disk check, older Linux, the precheck by address, SLES 11 convert, and the VME agent. For VMs moved by Veeam, Zerto or VME's migration plan, or to check an instance after a job." />
      <div className="tool-cards" role="group" aria-label="Tools">
        {tools.map(([id, label, what]) => (
          <button key={id} type="button" className={`tool-card${id === 'precheck' ? ' blue' : ''}`} aria-pressed={tab === id} aria-controls="tk-panel"
            onClick={() => { setTab(id); setViewId(''); }}>
            <span className="tool-name">{label}</span>
            <span className="tool-what">{what}</span>
          </button>
        ))}
      </div>
      <div id="tk-panel" aria-label={KIND_TAB[tab]} role="region" className={tab === 'agent' ? 'toolkit wide-form' : 'toolkit'}>
        {tab === 'sles'
          ? <SlesForm status={status} view={view} onRun={show} />
          : tab === 'agent'
            ? <AgentForm status={status} runs={mine} onRun={show} />
            : tab === 'precheck'
              ? <PrecheckForm status={status} onRun={show} />
              : <GuestForm key={tab} script={tab} status={status} jobs={jobs} onRun={show} />}
        <div className="toolkit-side">
          {view ? <RunView run={view} onRun={show} /> : (
            <section className="panel">
              <h2 className="panel-title">Result</h2>
              <p className="muted">{tab === 'sles' ? 'Load the VMs of an HVM host and run a preview.' : tab === 'agent' ? 'Tick VMs and run a check or an install. Each VM gets its own run here.' : tab === 'precheck' ? 'Run the precheck to see what the VM needs before migration.' : 'Run a check to see the findings and the fixes the script offers.'}</p>
            </section>
          )}
          {mine.length > 0 && (
            <section className="panel" aria-labelledby="tk-runs">
              <div className="panel-head">
                <h2 className="panel-title" id="tk-runs">Runs since the server started</h2>
                {finished.length > 1 && (
                  <button type="button" className="btn small quiet" onClick={() => setClearing(true)}>Remove {finished.length} finished</button>
                )}
              </div>
              {listErr && <Notice tone="bad">{listErr}</Notice>}
              <ul className="run-list">
                {mine.map((r) => (
                  <li key={r.id} className="run-item">
                    <button type="button" className={`run-row${view?.id === r.id ? ' on' : ''}`} aria-current={view?.id === r.id ? 'true' : undefined} onClick={() => setViewId(r.id)}>
                      <span className="strong mono">{r.target}</span>
                      <span className="muted small">{timeShort(r.startedAt)}, {KIND_LABEL[r.kind]}, {MODE_LABEL[r.mode]}</span>
                      <RunTag run={r} />
                    </button>
                    {r.status !== 'running' && (
                      <button type="button" className="btn small quiet run-remove" disabled={removingId === r.id}
                        aria-label={`Remove the run for ${r.target}, ${KIND_LABEL[r.kind]}, ${timeShort(r.startedAt)}`} onClick={() => removeOne(r)}>
                        {removingId === r.id ? 'Removing...' : 'Remove'}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <p className="hint">Runs live in memory: a restart of the service clears them too. A run in progress can be removed once it ends.</p>
            </section>
          )}
        </div>
      </div>
      {clearing && (
        <Dialog title={`Remove ${finished.length} finished runs?`} onClose={() => setClearing(false)}>
          <p>The findings and full output of these {KIND_TAB[tab]} runs are removed from the list. Nothing changes in the VMs. Runs still in progress stay.</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setClearing(false)}>Keep them</button>
            <button type="button" className="btn danger" onClick={removeFinished}>Remove</button>
          </div>
        </Dialog>
      )}
    </>
  );
}

const KIND_TAB: Record<Tab, string> = { precheck: 'Precheck by address', disks: 'Multi-disk check', legacy: 'Older Linux', sles: 'SLES 11 convert', agent: 'VME agent' };

function RunTag({ run }: { run: ToolkitRun }) {
  if (run.status === 'running') return <Tag tone="live">Running</Tag>;
  if (run.status === 'failed') return <Tag tone="bad">Failed</Tag>;
  const c = run.result?.counts;
  return c && c.fail ? <Tag tone="bad">{c.fail} FAIL</Tag> : c && c.warn ? <Tag tone="warn">{c.warn} WARN</Tag> : <Tag tone="ok">OK</Tag>;
}

const GUEST: Record<GuestScript, { title: string; help: 'multidisk' | 'legacy'; lead: ReactNode; button: string }> = {
  disks: {
    title: 'Multi-disk check', help: 'multidisk', button: 'Check disks',
    lead: <>The kit's <code>vme-disks</code> script. Run it twice: before migration in the source VM, and after migration in the VM on VME. A check changes nothing; fixes run only after you pick them.</>,
  },
  legacy: {
    title: 'Older Linux', help: 'legacy', button: 'Check the VM',
    lead: <><code>vme-linux-legacy.sh</code> for SLES 10/11, RHEL and CentOS 5 to 7 and similar: the VMware display driver, VMware Tools at boot, NIC names pinned to the VMware MAC, and <code>HWADDR</code> in ifcfg. A check changes nothing; fixes run only after you pick them.</>,
  },
};

/** The VirtIO precheck by address, check only, for a source VM whose VMware Tools do not run. */
function PrecheckForm({ status, onRun }: { status: StatusInfo | null; onRun: (r: ToolkitRun) => void }) {
  const accounts = status?.guestAccounts ?? [];
  const [os, setOs] = useState<'linux' | 'windows'>('linux');
  const [host, setHost] = useState('');
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const fitting = accounts.filter((a) => a.os === os);
  const account = fitting.find((a) => a.id === accountId) ?? (fitting.length === 1 ? fitting[0] : undefined);
  const missing = !host.trim() ? 'Enter the IP of the source VM.' : !account ? `Add or pick a ${os === 'windows' ? 'Windows' : 'Linux'} guest account.` : '';

  const run = async () => {
    setBusy(true); setErr('');
    try { onRun(await api.post<ToolkitRun>('/api/toolkit/precheck', { os, host: host.trim(), accountId: account!.id })); }
    catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <section className="panel" aria-labelledby="tk-precheck">
      <h2 className="panel-title" id="tk-precheck">Precheck by address</h2>
      <p className="muted small">
        The kit's VirtIO precheck for a source VM whose VMware Tools do not run, reached over SSH (Linux) or WinRM (Windows). It only checks: the
        fixes are applied by a migration job through VMware Tools, or by running the kit in the VM yourself.
      </p>
      <Segmented label="Guest OS" value={os} onChange={(v) => { setOs(v); setAccountId(''); setErr(''); }} options={[['linux', 'Linux (SSH, port 22)'], ['windows', 'Windows (WinRM, port 5985)']]} />
      <Field label="IP of the source VM">
        <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="10.20.30.15" autoComplete="off" />
      </Field>
      {os === 'windows' && (
        <p className="hint">WinRM must be enabled on the VM: as Administrator, <code>Enable-PSRemoting -Force -SkipNetworkProfileCheck</code>, then <code>Set-NetFirewallRule -Name 'WINRM-HTTP-In-TCP*' -RemoteAddress Any</code>.</p>
      )}
      <Field label="Guest account" hint={os === 'windows' ? 'The built-in Administrator (.\\Administrator).' : 'root, or a user with sudo.'}>
        <select value={account?.id ?? ''} onChange={(e) => setAccountId(e.target.value)}>
          <option value="">{fitting.length ? 'Select account' : 'No matching account'}</option>
          {fitting.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.username})</option>)}
        </select>
      </Field>
      {err && <Notice tone="bad">{err}</Notice>}
      <div className="actions start">
        <button type="button" className="btn primary" disabled={busy || !!missing} onClick={run}>{busy ? 'Starting...' : 'Run precheck'}</button>
        {missing && <span className="muted small" role="status">{missing}</span>}
      </div>
    </section>
  );
}

/**
 * A guest script in two phases: before (source VM, through VMware Tools or by address) or after (instance on VME,
 * SSH or WinRM).
 */
function GuestForm({ script, status, jobs, onRun }: { script: GuestScript; status: StatusInfo | null; jobs: MigrationJob[]; onRun: (r: ToolkitRun) => void }) {
  const g = GUEST[script];
  const [phase, setPhase] = useState<'before' | 'after'>('before');
  // Before migration the VM is reached through VMware Tools, or by its address when the Tools do not run.
  const [reach, setReach] = useState<'tools' | 'address'>('tools');
  const viaTools = phase === 'before' && reach === 'tools';
  const sources = status?.connections.sources ?? [];
  const accounts = status?.guestAccounts ?? [];
  const [sourceId, setSourceId] = useState('');
  const sid = sources.some((s) => s.id === sourceId) ? sourceId : sources[0]?.id ?? '';
  const [vms, setVms] = useState<VmSummary[] | null>(null);
  const [vmErr, setVmErr] = useState('');
  const [vmId, setVmId] = useState('');
  const [vm, setVm] = useState<VmDetail | null>(null);
  const [os, setOs] = useState<'linux' | 'windows'>('linux');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!viaTools || !sid) return;
    setVms(null); setVmErr('');
    api.get<VmSummary[]>(`/api/sources/${sid}/vms`).then(setVms).catch((e) => setVmErr(e.message));
  }, [viaTools, sid]);
  useEffect(() => {
    setVm(null);
    if (!vmId || !viaTools) return;
    api.get<VmDetail>(`/api/sources/${sid}/vms/${vmId}`).then(setVm).catch((e) => setVmErr(e.message));
  }, [vmId, sid, viaTools]);

  const vmOs: 'linux' | 'windows' | null = vm ? (/WIN/i.test(vm.guestOS) || /windows/i.test(vm.guestFullName ?? '') ? 'windows' : 'linux') : null;
  const wantOs = script === 'legacy' ? 'linux' : viaTools ? vmOs : os;
  const fitting = accounts.filter((a) => !wantOs || a.os === wantOs);
  const account = fitting.find((a) => a.id === accountId) ?? (fitting.length === 1 ? fitting[0] : undefined);
  // Instances from finished jobs, so the after check does not need the IP typed.
  const instances = useMemo(() => jobs.filter((j) => j.status === 'done' && !j.options.dryRun && j.result?.instanceIps?.length)
    .map((j) => ({ ip: j.result!.instanceIps![0], name: j.result!.instanceName ?? j.vmName, disks: j.snapshot?.disks.length ?? 1 })), [jobs]);

  const missing = viaTools
    ? (!vm ? 'Pick a VM.' : script === 'legacy' && vmOs === 'windows' ? `${vm.name} runs Windows; this check is for Linux.` : vm.powerState !== 'POWERED_ON' ? `${vm.name} is off: the check runs inside the VM through VMware Tools.` : !account ? `Add or pick a ${wantOs === 'windows' ? 'Windows' : 'Linux'} guest account.` : '')
    : (!host.trim() ? `Enter the IP of the VM${phase === 'after' ? ' on VME' : ''}.` : !account ? `Add or pick a ${wantOs === 'windows' ? 'Windows' : 'Linux'} guest account.` : '');

  const run = async () => {
    setBusy(true); setErr('');
    try {
      const r = viaTools
        ? await api.post<ToolkitRun>(`/api/toolkit/${script}/before`, { sourceId: sid, vmId, accountId: account!.id })
        : await api.post<ToolkitRun>(`/api/toolkit/${script}/${phase}`, { os: wantOs, host: host.trim(), port: Number(port) || undefined, accountId: account!.id });
      onRun(r);
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <section className="panel" aria-labelledby={`tk-${script}`}>
      <h2 className="panel-title with-help" id={`tk-${script}`}>{g.title} <HelpButton topic={g.help} label={g.title} /></h2>
      <p className="muted small">{g.lead}</p>
      <Segmented label="Phase" value={phase} onChange={(v) => { setPhase(v); setErr(''); }}
        options={[['before', 'Before migration (VMware)'], ['after', 'After migration (VME)']]} />
      {phase === 'before' && (
        <Segmented label="Reach the VM" value={reach} onChange={(v) => { setReach(v); setErr(''); setAccountId(''); }}
          options={[['tools', 'VMware Tools'], ['address', script === 'legacy' ? 'By address (SSH)' : 'By address (SSH or WinRM)']]} />
      )}
      {viaTools ? (
        <>
          {sources.length === 0 && <Notice tone="info">Add a vCenter or ESXi host under <a href="#/connections">Connections</a>.</Notice>}
          {sources.length > 1 && (
            <Field label="Source">
              <select value={sid} onChange={(e) => { setSourceId(e.target.value); setVmId(''); }}>
                {sources.map((s) => <option key={s.id} value={s.id}>{sourceLabel(s)}</option>)}
              </select>
            </Field>
          )}
          {sid && !vms && !vmErr && <Loading>Loading VMs...</Loading>}
          {vmErr && <Notice tone="bad" title="Could not load VMs">{vmErr}</Notice>}
          {vms && (
            <Field label="Source VM" hint={vm ? `${vm.guestFullName ?? vm.guestOS}, ${vm.disks.length} disk(s): ${vm.disks.map((d) => `${Math.round(d.capacityBytes / 1024 ** 3)} GB`).join(', ')}` : 'Runs inside the VM through VMware Tools; the VM must be on.'}>
              <select value={vmId} onChange={(e) => setVmId(e.target.value)}>
                <option value="">Select VM</option>
                {vms.map((v) => <option key={v.id} value={v.id}>{v.name}{v.powerState === 'POWERED_ON' ? '' : ' (off)'}</option>)}
              </select>
            </Field>
          )}
        </>
      ) : (
        <>
          {script === 'disks' && <Segmented label="Guest OS" value={os} onChange={(v) => { setOs(v); setAccountId(''); }} options={[['linux', 'Linux (SSH)'], ['windows', 'Windows (WinRM)']]} />}
          <div className="form-grid two">
            {phase === 'after' ? (
              <Field label="IP of the VM on VME" hint={instances.length ? 'Suggestions come from finished migrations.' : undefined}>
                <input value={host} onChange={(e) => setHost(e.target.value)} list="tk-ips" placeholder="10.20.40.12" autoComplete="off" />
                <datalist id="tk-ips">{instances.map((i) => <option key={i.ip} value={i.ip}>{i.name}{i.disks > 1 ? `, ${i.disks} disks` : ''}</option>)}</datalist>
              </Field>
            ) : (
              <Field label="IP of the source VM" hint="For a VM whose VMware Tools do not run.">
                <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="10.20.30.15" autoComplete="off" />
              </Field>
            )}
            <Field label="Port"><input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" placeholder={wantOs === 'windows' ? '5985' : '22'} /></Field>
          </div>
          {wantOs === 'windows' && (
            <p className="hint">WinRM must be enabled on the VM: as Administrator, <code>Enable-PSRemoting -Force -SkipNetworkProfileCheck</code>, then <code>Set-NetFirewallRule -Name 'WINRM-HTTP-In-TCP*' -RemoteAddress Any</code>.</p>
          )}
        </>
      )}
      <Field label="Guest account" hint={wantOs === 'windows' ? 'The built-in Administrator (.\\Administrator).' : 'root, or a user with sudo.'}>
        <select value={account?.id ?? ''} onChange={(e) => setAccountId(e.target.value)}>
          <option value="">{fitting.length ? 'Select account' : 'No matching account'}</option>
          {fitting.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.username})</option>)}
        </select>
      </Field>
      {err && <Notice tone="bad">{err}</Notice>}
      <div className="actions start">
        <button type="button" className="btn primary" disabled={busy || !!missing} onClick={run}>{busy ? 'Starting...' : g.button}</button>
        {missing && <span className="muted small" role="status">{missing}</span>}
      </div>
    </section>
  );
}

/** VME agents: the VMs VME manages, with a check or install from the worker for the ticked ones. */
function AgentForm({ status, runs, onRun }: { status: StatusInfo | null; runs: ToolkitRun[]; onRun: (r: ToolkitRun) => void }) {
  const accounts = status?.guestAccounts ?? [];
  const winAccounts = accounts.filter((a) => a.os === 'windows');
  const linAccounts = accounts.filter((a) => a.os === 'linux');
  const [servers, setServers] = useState<VmeServer[] | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [show, setShow] = useState<'missing' | 'all'>('missing');
  const [onlyOn, setOnlyOn] = useState(true);
  const [picked, setPicked] = useState<number[]>([]);
  const [hosts, setHosts] = useState<Record<number, string>>({});
  const [winId, setWinId] = useState('');
  const [linId, setLinId] = useState('');
  const [reinstall, setReinstall] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const vmes = status?.connections.vmes ?? [];
  const [vmePick, setVmePick] = useState('');
  const vmeId = vmes.some((v) => v.id === vmePick) ? vmePick : vmes[0]?.id ?? '';
  const vq = vmeId ? `?vme=${encodeURIComponent(vmeId)}` : '';

  const load = () => {
    setLoading(true); setLoadErr('');
    api.get<VmeServer[]>(`/api/vme/servers${vq}`).then((l) => { setServers(l); setPicked((p) => p.filter((id) => l.some((s) => s.id === id))); })
      .catch((e) => setLoadErr(e.message)).finally(() => setLoading(false));
  };
  useEffect(() => { setServers(null); setPicked([]); setHosts({}); load(); }, [vmeId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A finished install changes the agent column: read the list again when the number of finished runs grows.
  const doneCount = runs.filter((r) => r.status !== 'running' && r.mode === 'install').length;
  const seen = useRef(doneCount);
  useEffect(() => { if (doneCount > seen.current) load(); seen.current = doneCount; }, [doneCount]);

  const list = (servers ?? []).filter((s) => (show === 'all' || !s.agentInstalled) && (!onlyOn || !s.powerState || s.powerState === 'on'))
    .sort((a, b) => a.name.localeCompare(b.name));
  const offCount = (servers ?? []).filter((s) => (show === 'all' || !s.agentInstalled) && s.powerState && s.powerState !== 'on').length;
  const chosen = (servers ?? []).filter((s) => picked.includes(s.id));
  const needWin = chosen.some((s) => s.os !== 'linux');
  const needLin = chosen.some((s) => s.os === 'linux');
  const win = winAccounts.find((a) => a.id === winId) ?? (winAccounts.length === 1 ? winAccounts[0] : undefined);
  const lin = linAccounts.find((a) => a.id === linId) ?? (linAccounts.length === 1 ? linAccounts[0] : undefined);
  const allShown = list.length > 0 && list.every((s) => picked.includes(s.id));
  const toggle = (id: number, on: boolean) => setPicked((p) => (on ? [...new Set([...p, id])] : p.filter((x) => x !== id)));
  // The IP field starts with the address VME knows; only a changed address is sent.
  const ipOf = (s: VmeServer) => hosts[s.id] ?? s.ips[0] ?? '';
  const noIp = chosen.filter((s) => !ipOf(s).trim());
  const off = chosen.filter((s) => s.powerState && s.powerState !== 'on');

  const missing = !chosen.length ? 'Tick at least one VM.'
    : needWin && !win ? 'Pick a Windows account.'
      : needLin && !lin ? 'Pick a Linux account.'
        : noIp.length ? `Type the IP for ${noIp.map((s) => s.name).join(', ')}: VME does not know it.`
          : off.length ? `${off.map((s) => s.name).join(', ')} ${off.length === 1 ? 'is' : 'are'} powered off.` : '';

  const run = async (mode: 'check' | 'install') => {
    setConfirming(false); setBusy(true); setErr('');
    try {
      const r = await api.post<ToolkitRun[]>('/api/toolkit/agent', {
        mode, reinstall, vmeId: vmeId || undefined, accountWindows: needWin ? win?.id : undefined, accountLinux: needLin ? lin?.id : undefined,
        servers: chosen.map((s) => ({ id: s.id, host: ipOf(s).trim() !== (s.ips[0] ?? '') ? ipOf(s).trim() : undefined })),
      });
      if (r[0]) onRun(r[0]);
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <section className="panel" aria-labelledby="tk-agent" aria-busy={loading}>
      <h2 className="panel-title with-help" id="tk-agent">VME agents <HelpButton topic="agent" label="VME agent" /></h2>
      <p className="muted small">Installs the VME agent from the worker into VMs that run on the HVM nodes, migrated by Nodelift or not. VMs of a VMware cloud connected to VME are not listed. The worker signs in over WinRM (Windows) or SSH (Linux); the VM must reach the VME Manager on port 443.</p>
      {vmes.length > 1 && (
        <Field label="VME Manager" className="inline">
          <select value={vmeId} onChange={(e) => setVmePick(e.target.value)}>
            {vmes.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </Field>
      )}
      <div className="stage-head">
        <Segmented label="Show" value={show} onChange={setShow} options={[['missing', 'Without agent'], ['all', 'All VMs']]} />
        <label className="check compact"><input type="checkbox" checked={onlyOn} onChange={(e) => setOnlyOn(e.target.checked)} /><span>Powered on only</span></label>
        <button type="button" className="btn small" onClick={load} disabled={loading}>{loading ? 'Loading...' : 'Reload'}</button>
      </div>
      {servers && (
        <p className="muted small" role="status">
          {servers.length} VMs on HVM, {servers.filter((s) => s.agentInstalled).length} with an agent.
          {onlyOn && offCount > 0 ? ` ${offCount} powered off ${offCount === 1 ? 'is' : 'are'} hidden.` : ''}
          {' '}The IP comes from QEMU Guest Agent; where VME knows none, type it.
        </p>
      )}
      {loadErr && <Notice tone="bad" title="Could not read the VMs from VME">{loadErr} Check the VME Manager connection under <a href="#/connections">Connections</a>.</Notice>}
      {!servers && !loadErr && <Loading>Reading VMs from VME...</Loading>}
      {servers && list.length === 0 && (
        <Empty title={!servers.length ? 'No VMs on the HVM nodes' : onlyOn && offCount ? 'No powered-on VMs to show' : show === 'missing' ? 'Every VM has an agent' : 'No VMs to show'}>
          {!servers.length ? 'VME lists no HVM VMs for this account.' : onlyOn && offCount ? 'Untick "Powered on only" to see the others.' : 'Switch to All VMs to install one again.'}
        </Empty>
      )}
      {list.length > 0 && (
        <div className="table-wrap agent-list">
          <table className="grid">
            <caption className="sr-only">VMs in VME</caption>
            <thead><tr>
              <th className="col-check"><input type="checkbox" checked={allShown} onChange={(e) => (e.target.checked ? setPicked((p) => [...new Set([...p, ...list.map((s) => s.id)])]) : setPicked((p) => p.filter((id) => !list.some((s) => s.id === id))))} aria-label="Tick all shown VMs" /></th>
              <th>VM</th><th className="col-host">Host</th><th>IP</th><th>Agent</th>
            </tr></thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id} className={picked.includes(s.id) ? 'sel' : ''}>
                  <td className="col-check"><input type="checkbox" checked={picked.includes(s.id)} onChange={(e) => toggle(s.id, e.target.checked)} aria-label={`Tick ${s.name}`} /></td>
                  <td>
                    <span className="strong">{s.name}</span>
                    <span className="muted small block">{s.osName ?? s.os}{s.powerState && s.powerState !== 'on' ? `, ${s.powerState}` : ''}</span>
                  </td>
                  <td className="col-host">
                    <span className="mono small">{s.host ?? '?'}</span>
                    {s.cloud && <span className="muted small block">{s.cloud}</span>}
                  </td>
                  <td>
                    <input className="ip-input mono" value={ipOf(s)} onChange={(e) => setHosts((h) => ({ ...h, [s.id]: e.target.value }))}
                      placeholder="type the IP" aria-label={`IP of ${s.name}${s.ips[0] ? `, VME knows ${s.ips[0]}` : ', VME knows none'}`} autoComplete="off" />
                    <span className="muted small block">{s.ips.length ? `QEMU GA ${s.guestAgent ?? 'unknown'}` : s.guestAgent && s.guestAgent !== 'connected' ? `Not known: QEMU GA ${s.guestAgent}` : 'Not known to VME'}</span>
                  </td>
                  <td>
                    {s.agentInstalled ? <Tag tone="ok">{s.agentVersion ? `v${s.agentVersion}` : 'Installed'}</Tag> : <Tag tone="neutral">None</Tag>}
                    {!s.agentInstalled && <a className="small block" href={`/api/vme/servers/${s.id}/agent-script${vq}`} download aria-label={`Download the agent script for ${s.name}`}>Script</a>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {servers && (
        <>
          <div className="form-grid two">
            {(needWin || !chosen.length) && (
              <Field label="Windows account" hint={'The built-in Administrator (.\\Administrator).'}>
                <select value={win?.id ?? ''} onChange={(e) => setWinId(e.target.value)}>
                  <option value="">{winAccounts.length ? 'Select account' : 'No Windows account'}</option>
                  {winAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.username})</option>)}
                </select>
              </Field>
            )}
            {(needLin || !chosen.length) && (
              <Field label="Linux account" hint="root, or a user with sudo.">
                <select value={lin?.id ?? ''} onChange={(e) => setLinId(e.target.value)}>
                  <option value="">{linAccounts.length ? 'Select account' : 'No Linux account'}</option>
                  {linAccounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.username})</option>)}
                </select>
              </Field>
            )}
          </div>
          {!accounts.length && <Notice tone="info">Add guest accounts under <a href="#/connections">Connections</a>.</Notice>}
          <label className="check"><input type="checkbox" checked={reinstall} onChange={(e) => setReinstall(e.target.checked)} />
            <span>Install again where VME already shows an agent<span className="muted"> The old agent is removed first.</span></span></label>
          {err && <Notice tone="bad">{err}</Notice>}
          <div className="actions start">
            <button type="button" className="btn" disabled={busy || !!missing} onClick={() => run('check')}>Check only</button>
            <button type="button" className="btn primary" disabled={busy || !!missing} onClick={() => setConfirming(true)}>
              {busy ? 'Starting...' : chosen.length > 1 ? `Install on ${chosen.length} VMs` : 'Install agent'}
            </button>
            {missing && <span className="muted small" role="status">{missing}</span>}
          </div>
        </>
      )}
      {confirming && (
        <Dialog title={chosen.length > 1 ? `Install the VME agent on ${chosen.length} VMs?` : `Install the VME agent on ${chosen[0]?.name}?`} onClose={() => setConfirming(false)}>
          <p>The worker signs in to {chosen.length > 1 ? 'each VM' : 'the VM'}, downloads the agent from the VME Manager and installs it as a service. {reinstall ? 'An agent that is already there is removed first. ' : ''}The guest login is saved on the server record in VME. Nothing else in the VM changes.</p>
          <p className="muted small">{chosen.map((s) => s.name).join(', ')}</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setConfirming(false)}>Cancel</button>
            <button type="button" className="btn primary" onClick={() => run('install')}>Install</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

/** SLES 11 convert: the kit's host script on an HVM node, plus the switch for VirtIO disks. */
function SlesForm({ status, view, onRun }: { status: StatusInfo | null; view: ToolkitRun | null; onRun: (r: ToolkitRun) => void }) {
  const hosts = status?.hvmHosts ?? [];
  const [hostId, setHostId] = useState('');
  const hid = hosts.some((h) => h.id === hostId) ? hostId : hosts[0]?.id ?? '';
  const [doms, setDoms] = useState<Array<{ name: string; state: string }> | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [vm, setVm] = useState('');
  const [forceOff, setForceOff] = useState(false);
  const [startAfter, setStartAfter] = useState(false);
  const [virtio, setVirtio] = useState(false);
  const [confirm, setConfirm] = useState<'apply' | 'rollback' | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLoading(true); setErr(''); setDoms(null);
    try { setDoms(await api.get(`/api/toolkit/hvm/${hid}/domains`)); } catch (x) { setErr((x as Error).message); } finally { setLoading(false); }
  };
  const run = async (mode: 'preview' | 'apply' | 'rollback') => {
    setBusy(true); setErr(''); setConfirm(null);
    try { onRun(await api.post<ToolkitRun>('/api/toolkit/sles', { hostId: hid, vm, mode, forceOff, start: startAfter, virtioDisks: virtio })); }
    catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  // States change with Apply (power off, start); refresh the list once a run on this page finishes.
  const finished = view && view.kind === 'sles' && view.status !== 'running' ? view.id : '';
  const loaded = !!doms;
  useEffect(() => { if (finished && loaded) void load(); }, [finished]); // eslint-disable-line react-hooks/exhaustive-deps
  const dom = doms?.find((d) => d.name === vm);
  // Like the kit app: Apply opens only after a clean preview of the same VM.
  const previewOk = !!view && view.kind === 'sles' && view.mode === 'preview' && view.target === vm && view.status === 'done' && !view.result?.counts.fail;
  const running = dom && dom.state !== 'shut off';

  if (!hosts.length) {
    return (
      <section className="panel">
        <Empty title="No HVM host yet" action={<a className="btn primary" href="#/connections">Add an HVM host</a>}>
          The convert runs on a node of the VME cluster over SSH. Add the node under Connections, HVM hosts.
        </Empty>
      </section>
    );
  }
  return (
    <section className="panel" aria-labelledby="tk-sles">
      <h2 className="panel-title with-help" id="tk-sles">SLES 11 convert <HelpButton topic="sles" label="SLES 11" /></h2>
      <p className="muted small">Switches a VM on VME to SATA disks and an e1000 NIC with the kit's <code>hvm-sles11-rhellold-convert.sh</code>. Only the libvirt definition changes, never the disk contents; the original is kept for a rollback.</p>
      <div className="form-grid two">
        <Field label="HVM host">
          <select value={hid} onChange={(e) => { setHostId(e.target.value); setDoms(null); setVm(''); }}>
            {hosts.map((h) => <option key={h.id} value={h.id}>{h.host} ({h.username})</option>)}
          </select>
        </Field>
        <div className="field field-action"><button type="button" className="btn" onClick={load} disabled={loading}>{loading ? 'Loading...' : doms ? 'Reload VMs' : 'Load VMs'}</button></div>
      </div>
      {err && <Notice tone="bad">{err}</Notice>}
      {doms && doms.length === 0 && <p className="muted">No domains on this host.</p>}
      {doms && doms.length > 0 && (
        <div className="table-wrap dom-list">
          <table className="grid selectable">
            <caption className="sr-only">Domains on the host</caption>
            <thead><tr><th className="col-check" aria-label="Select" /><th>VM (libvirt domain)</th><th>State</th></tr></thead>
            <tbody>
              {doms.map((d) => (
                <tr key={d.name} className={vm === d.name ? 'sel' : ''} onClick={() => setVm(d.name)}>
                  <td className="col-check"><input type="radio" name="tk-dom" checked={vm === d.name} onChange={() => setVm(d.name)} aria-label={`Select ${d.name}`} /></td>
                  <td className="mono small">{d.name}</td>
                  <td>{d.state === 'running' ? <Tag tone="live">running</Tag> : <span className="muted">{d.state}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {vm && (
        <div className="option-block">
          <div className="actions start">
            <button type="button" className="btn" disabled={busy} onClick={() => run('preview')}>Preview</button>
            <button type="button" className="btn quiet" disabled={busy} onClick={() => setConfirm('rollback')}>Roll back</button>
          </div>
          <fieldset className="opts">
            <legend className="option-title">Apply</legend>
            <label className="check"><input type="checkbox" checked={virtio} onChange={(e) => setVirtio(e.target.checked)} />
              <span>Also switch VirtIO disks<span className="muted"> For instances VME created (by this tool or by hand). The kit script changes SCSI disks only, as a Veeam restore creates them.</span></span></label>
            <label className="check"><input type="checkbox" checked={forceOff} onChange={(e) => setForceOff(e.target.checked)} />
              <span>Power it off first if it is running<span className="muted"> virsh destroy: a hard power-off, the VM is not deleted.</span></span></label>
            <label className="check"><input type="checkbox" checked={startAfter} onChange={(e) => setStartAfter(e.target.checked)} />
              <span>Start it after the change<span className="muted"> Power off the source VM or disconnect its NIC on VMware first.</span></span></label>
          </fieldset>
          <div className="actions start">
            <button type="button" className="btn danger" disabled={busy || (!virtio && !previewOk) || (running && !forceOff)} onClick={() => setConfirm('apply')}>Apply</button>
            <span className="muted small" role="status">
              {running && !forceOff ? `${vm} is ${dom!.state}: tick "Power it off first", or stop it in VME.` : !virtio && !previewOk ? 'Run a preview of this VM first; Apply opens when it is clean.' : ''}
            </span>
          </div>
        </div>
      )}
      {confirm && (
        <Dialog title={confirm === 'apply' ? `Change ${vm}?` : `Roll back ${vm}?`} onClose={() => setConfirm(null)}>
          {confirm === 'apply' ? (
            <ul className="confirm-list">
              <li>The definition of <span className="mono">{vm}</span> on {hosts.find((h) => h.id === hid)?.host} changes: {virtio ? 'VirtIO and SCSI disks' : 'SCSI disks'} to SATA, the NIC to e1000.</li>
              {forceOff && running && <li>The VM is powered off hard first (virsh destroy).</li>}
              {startAfter && <li>It starts afterwards. The source VM must be off or disconnected.</li>}
              <li>The original definition stays in <span className="mono">~/vm-xml/{vm}.xml.bak</span> on the host.</li>
            </ul>
          ) : (
            <p>The original definition of <span className="mono">{vm}</span> is defined again from <span className="mono">~/vm-xml/{vm}.xml.bak</span>. The disk contents do not change.</p>
          )}
          <div className="actions">
            <button type="button" className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            <button type="button" className="btn danger" onClick={() => run(confirm)}>{confirm === 'apply' ? 'Apply' : 'Roll back'}</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

const LINE_TONE: Array<[RegExp, Tone, string]> = [[/^\[FAIL\]/, 'bad', 'FAIL'], [/^\[WARN\]/, 'warn', 'WARN'], [/^\[FIXED\]/, 'ok', 'FIXED']];

/** One run: summary, findings, the fixes the kit offers, and the full output. */
function RunView({ run, onRun }: { run: ToolkitRun; onRun: (r: ToolkitRun) => void }) {
  // Lines that start with two spaces are the kit's advice under the WARN or FAIL before them.
  const findings = useMemo(() => {
    const out: Array<{ line: string; how: string[] }> = [];
    if (run.status !== 'done' || !run.result) return out;
    for (const l of run.result.lines) {
      if (l.startsWith('  ')) out[out.length - 1]?.how.push(l.trim());
      else if (!l.startsWith('[FIX]')) out.push({ line: l, how: [] });
    }
    return out;
  }, [run]);
  const [picked, setPicked] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => { setPicked([]); setErr(''); }, [run.id]);
  useEffect(() => { if (run.status === 'running' && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [run.output, run.status]);
  const fixable = run.status !== 'running' && run.kind !== 'sles' ? run.result?.fixable ?? [] : [];
  const c = run.result?.counts;

  const applyFixes = async () => {
    setBusy(true); setErr(''); setConfirming(false);
    try {
      // Same target and account as the check, with the picked fixes.
      const [script, phase] = run.kind.split('-');
      const url = `/api/toolkit/${script}/${phase}`;
      const r = await api.post<ToolkitRun>(url, { ...run.request, fixKeys: picked });
      onRun(r);
    } catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <section className="panel run-view" aria-labelledby="tk-run-title" aria-busy={run.status === 'running'}>
      <div className="panel-head">
        <h2 className="panel-title" id="tk-run-title">{run.target} <span className="muted small">{KIND_LABEL[run.kind]}, {MODE_LABEL[run.mode]}</span></h2>
        <RunTag run={run} />
      </div>
      <p className="muted small">{run.where}{run.fixKeys?.length ? `, fixes: ${run.fixKeys.join(', ')}` : ''}</p>
      {c && run.status !== 'running' && (
        <p className="counts">
          <span>OK <strong>{c.ok}</strong></span><span>FIXED <strong>{c.fixed}</strong></span>
          <span className={c.warn ? 'warn-text' : ''}>WARN <strong>{c.warn}</strong></span><span className={c.fail ? 'bad-text' : ''}>FAIL <strong>{c.fail}</strong></span>
        </p>
      )}
      {run.status === 'failed' && (
        <Notice tone="bad" title="The run did not finish">
          <p>{run.error}</p>
          {run.hint && <p>{run.hint}</p>}
          {run.hostKey && <ForgetKey host={run.hostKey.host} port={run.hostKey.port} />}
        </Notice>
      )}
      {findings.length > 0 && (
        <ul className="findings">
          {findings.map((f, i) => {
            const m = LINE_TONE.find(([re]) => re.test(f.line));
            return (
              <li key={i}>{m && <Tag tone={m[1]}>{m[2]}</Tag>}
                <span>{f.line.replace(/^\[\w+\]\s*/, '')}
                  {f.how.length > 0 && <span className="finding-how">{f.how.map((h, j) => <span key={j}>{h}</span>)}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {fixable.length > 0 && (
        <fieldset className="fix-group">
          <legend>Fixes offered</legend>
          {fixable.map((f) => (
            <label key={f.key} className="check">
              <input type="checkbox" checked={picked.includes(f.key)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, f.key] : p.filter((k) => k !== f.key)))} />
              <span>{f.text} <code className="small">{f.key}</code></span>
            </label>
          ))}
          <div className="actions start">
            <button type="button" className="btn danger" disabled={!picked.length || busy || !run.request} onClick={() => setConfirming(true)}>{busy ? 'Starting...' : picked.length ? `Apply ${picked.length} fix${picked.length === 1 ? '' : 'es'}` : 'Apply fixes'}</button>
            {!picked.length && <span className="muted small">Tick the fixes to apply.</span>}
          </div>
        </fieldset>
      )}
      {run.kind === 'agent' && run.status !== 'running' && (c?.fail ?? 1) > 0 && typeof run.request?.serverId === 'number' && (
        <p className="small">Cannot be fixed from here? <a href={`/api/vme/servers/${run.request.serverId}/agent-script${typeof run.request.vmeId === 'string' ? `?vme=${encodeURIComponent(run.request.vmeId)}` : ''}`} download>Download agent script</a> and run it in the VM as Administrator or root, then delete it: it holds the VM's agent key.</p>
      )}
      {err && <Notice tone="bad">{err}</Notice>}
      <details className="advanced" open={run.status === 'running' || run.kind === 'sles'}>
        <summary>Full output</summary>
        <pre className="log run-log" ref={logRef} tabIndex={0} aria-label="Script output">{run.output || (run.status === 'running' ? 'Waiting for output...' : 'No output.')}</pre>
      </details>
      {confirming && (
        <Dialog title={`Apply fixes on ${run.target}?`} onClose={() => setConfirming(false)}>
          {run.kind.startsWith('legacy')
            ? <p>The script applies: <strong>{picked.join(', ')}</strong>. Files it changes (xorg.conf, udev rules, ifcfg) are copied to <code>/var/lib/vme-precheck/backup</code> first. Services are only stopped from starting at boot; nothing is uninstalled.</p>
            : <p>The kit applies: <strong>{picked.join(', ')}</strong>. Files it changes (fstab, registry) are backed up first; disk contents are never formatted or resized.</p>}
          {picked.includes('nofail') && <Notice tone="warn">nofail lets the VM boot without a data disk. Do not use it for database data disks.</Notice>}
          <div className="actions">
            <button type="button" className="btn" onClick={() => setConfirming(false)}>Cancel</button>
            <button type="button" className="btn danger" onClick={applyFixes}>Apply fixes</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function ForgetKey({ host, port }: { host: string; port: number }) {
  const [done, setDone] = useState(false);
  return done ? <p>Pinned key removed. Run the check again to pin the new key.</p> : (
    <button type="button" className="btn small" onClick={async () => { await api.post('/api/known-hosts/forget', { host, port }).catch(() => {}); setDone(true); }}>
      Forget the pinned key for {host}
    </button>
  );
}

