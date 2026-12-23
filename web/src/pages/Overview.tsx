import { useEffect, useState } from 'react';
import { api, fmtGiB, sourceLabel, timeShort, vmeSourceOf, type MigrationJob, type PublicSource, type StatusInfo, type VmSummary } from '../api';
import { CopyButton, FailedChoices, failedStepOf, JOB_STATUS, useJobAction } from '../jobs';
import { Notice, Pipeline, stepLabel, Tag, Usage, useTick, type Tone } from '../ui';
import { PageHead } from './Wizard';

const isToday = (iso?: string) => !!iso && new Date(iso).toDateString() === new Date().toDateString();
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const newest = (a: MigrationJob, b: MigrationJob) => (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt);
// Long lists stop here and link to Jobs, so a busy day does not push the Environment panel off the page.
const QUEUE_SHOWN = 5;
const DONE_SHOWN = 6;

/** Home page: what needs the user first, then what runs, then whether the next batch can start. */
export function Overview({ jobs, loaded, status, ready }: { jobs: MigrationJob[]; loaded: boolean; status: StatusInfo | null; ready: boolean }) {
  useTick(1000);
  const failed = jobs.filter((j) => j.status === 'failed').sort(newest);
  // Warm jobs between syncs are in progress too: they own a source VM and an instance.
  const running = jobs.filter((j) => j.status === 'running' || j.status === 'syncing');
  const queued = jobs.filter((j) => j.status === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const doneToday = jobs.filter((j) => j.status === 'done' && isToday(j.endedAt)).sort(newest);
  const now = new Date();
  const meta = `${now.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })} · ${now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}${status?.version ? ` · version ${status.version}` : ''}`;

  if (!loaded) {
    return (
      <>
        <PageHead meta={meta} title="Overview" />
        <p className="loading" role="status">Reading jobs from the worker...</p>
      </>
    );
  }

  const title = failed.length
    ? <><span>{plural(failed.length, 'job needs', 'jobs need')} you.</span><span className="soft">{running.length ? `${plural(running.length, 'job', 'jobs')} running` : 'Nothing else running'}{queued.length ? `, ${queued.length} queued` : ''}.</span></>
    : running.length
      ? <><span>{plural(running.length, 'job', 'jobs')} running.</span><span className="soft">Nothing needs you right now.</span></>
      : jobs.length
        ? <><span>Nothing running.</span><span className="soft">{doneToday.length ? `${plural(doneToday.length, 'job', 'jobs')} done today.` : 'Start the next batch when ready.'}</span></>
        : <><span>No jobs yet.</span><span className="soft">Set up two connections, then start a migration.</span></>;

  return (
    <>
      <PageHead meta={meta} title={title} actions={<a className="btn primary" href="#/migrate">Start a migration</a>} />

      {jobs.length === 0 ? (
        <div className="empty">
          <p className="empty-title">No jobs yet</p>
          <p className="empty-body">A migration needs a source (vCenter, ESXi or an imported file) and the VME Manager where instances are created.</p>
          <ul className="list" style={{ width: '100%' }}>
            <li className="row"><span>Source: {status?.connections.sources.length ? `${status.connections.sources.length} saved` : status?.importLibrary?.items ? `${status.importLibrary.items} file(s) in the import library` : 'none yet'}</span>
              {status?.connections.sources.length || status?.importLibrary?.items ? <Tag tone="ok">Saved</Tag> : <a className="btn small" href="#/connections">Add in Connections</a>}</li>
            <li className="row"><span>VME Manager: {status?.connections.vmes?.length ? status.connections.vmes.map((v) => v.name).join(', ') : 'none yet'}</span>
              {status?.connections.vmes?.length ? <Tag tone="ok">Saved</Tag> : <a className="btn small" href="#/connections">Add in Connections</a>}</li>
          </ul>
          <div className="actions start">
            <a className="btn" href="#/import">Import files</a>
            {ready && <a className="btn primary" href="#/migrate">Start a migration</a>}
          </div>
        </div>
      ) : (
        <>
          <section className="kpis" aria-label="Jobs at a glance">
            <Kpi label="Needs action" n={failed.length} chip={failed[0] ? <Tag tone="bad">{failedStepOf(failed[0]) ? `Failed at ${stepLabel(failedStepOf(failed[0])!.id, failed[0])}` : 'Failed'}</Tag> : null} names={failed} />
            <Kpi label="Running" n={running.length} chip={running[0] ? <Tag tone="live">{currentText(running[0])}</Tag> : null} names={running} />
            <Kpi label="Queued" n={queued.length} chip={queued[0] ? <Tag tone="neutral">Next up</Tag> : null} names={queued} />
            <Kpi label="Done today" n={doneToday.length} chip={doneToday[0]?.result?.instanceIps?.length ? <Tag tone="ok">IP ready</Tag> : doneToday[0] ? <Tag tone="ok">Done</Tag> : null} names={doneToday} />
          </section>

          {failed.map((j) => <FailedCard key={j.id} job={j} />)}

          <div className="ov-grid">
            <section className="sec" aria-labelledby="ov-running">
              <div className="sec-title"><h2 id="ov-running">Running jobs</h2><a href="#/jobs">All jobs</a></div>
              {running.length === 0 && <p className="muted">No job is running.</p>}
              {running.map((j) => <RunningCard key={j.id} job={j} />)}
            </section>
            <section className="sec" aria-labelledby="ov-queued">
              <div className="sec-title"><h2 id="ov-queued">Queued</h2>{queued.length > QUEUE_SHOWN && <a href="#/jobs">All {queued.length}</a>}</div>
              {queued.length === 0 ? <p className="muted">Nothing waiting.</p> : (
                <ul className="list">
                  {queued.slice(0, QUEUE_SHOWN).map((j, i) => (
                    <li key={j.id} className="row"><a className="job-name" href={`#/jobs/${j.id}`} title={j.vmName}>{j.vmName}</a><span className="small muted">{i === 0 ? 'next' : `#${i + 1}`}</span></li>
                  ))}
                  {queued.length > QUEUE_SHOWN && <li className="row small muted">and {queued.length - QUEUE_SHOWN} more</li>}
                </ul>
              )}
            </section>
          </div>
          <DoneToday jobs={doneToday} />
        </>
      )}

      <Environment status={status} running={running.filter((j) => j.status === 'running').length} />
    </>
  );
}

function currentText(j: MigrationJob) {
  const w = j.result?.warm;
  if (j.status === 'syncing' && w && !w.busy) {
    return w.cutoverAt ? 'Cutover next' : `Syncing, next ${w.nextSyncAt ? new Date(w.nextSyncAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : 'soon'}`;
  }
  const s = j.steps.find((x) => x.status === 'running');
  return s ? `${stepLabel(s.id, j)}${s.progress !== undefined ? ` ${Math.round(s.progress)}%` : ''}` : 'Starting';
}

function Kpi({ label, n, chip, names }: { label: string; n: number; chip: React.ReactNode; names: MigrationJob[] }) {
  const list = names.map((j) => j.vmName).join(', ');
  return (
    <div className="kpi">
      <span className="kpi-label">{label}</span>
      <div className="kpi-num"><strong>{n}</strong>{chip}</div>
      <span className="kpi-sub" title={list}>{list || 'none'}</span>
    </div>
  );
}

function FailedCard({ job }: { job: MigrationJob }) {
  const { busy, err, act } = useJobAction();
  const f = failedStepOf(job);
  const r = job.result;
  return (
    <section className="action-card" aria-label={`Failed job ${job.vmName}`}>
      <div>
        <p className="eyebrow"><Tag tone="bad">Failed</Tag><span>{f ? stepLabel(f.id, job) : 'at start'}</span><span>{timeShort(job.endedAt ?? job.createdAt)}</span></p>
        <h2 className="vm">{job.vmName}</h2>
        <p className="reason">{job.error ?? 'The job stopped without a reason. Open the log.'}</p>
        <Pipeline job={job} labels />
        <dl className="facts">
          <dt>Converted files</dt><dd>{f && ['upload', 'provision', 'hvm'].includes(f.id) ? 'Kept on the worker' : 'Not kept'}</dd>
          <dt>Source VM</dt><dd>{r?.sourcePoweredOff ? 'Powered off by this job' : 'Not changed'}</dd>
          <dt>Instance in VME</dt><dd>{r?.instanceId ? `#${r.instanceId}${r.instanceName ? ` (${r.instanceName})` : ''}` : 'None'}</dd>
        </dl>
      </div>
      <div className="choices-list">
        <FailedChoices job={job} />
        {err && <Notice tone="bad">{err}</Notice>}
        <div className="choice-foot">
          <a href={`#/jobs/${job.id}`}>Open job and log</a>
          <button type="button" className="btn-text danger" disabled={!!busy} onClick={() => act('del', () => api.del(`/api/jobs/${job.id}`))}>{busy === 'del' ? 'Deleting...' : 'Delete job'}</button>
        </div>
      </div>
    </section>
  );
}

function RunningCard({ job }: { job: MigrationJob }) {
  const warns = job.log.filter((l) => l.level === 'warn');
  return (
    <article className="job-card">
      <div className="job-top">
        <div>
          <a className="job-name" href={`#/jobs/${job.id}`} title={job.vmName}>{job.vmName}</a>
          <span className="job-sub">{job.options.dryRun ? 'Dry run' : job.options.warm ? 'Warm migration' : 'Real run'} · started {timeShort(job.startedAt ?? job.createdAt)}</span>
        </div>
        <Tag tone={JOB_STATUS[job.status].tone}>{JOB_STATUS[job.status].label}</Tag>
      </div>
      <Pipeline job={job} labels />
      {job.status === 'syncing' && (
        <p className="small" style={{ margin: 0 }}><span className="muted">{currentText(job)}. The source keeps running.</span> <a href={`#/jobs/${job.id}`}>Open the job to cut over</a></p>
      )}
      {warns.length > 0 && (
        <p className="small" style={{ margin: 0 }}><Tag tone="warn">{plural(warns.length, 'warning', 'warnings')}</Tag> <span className="muted">{warns[warns.length - 1].msg}</span></p>
      )}
    </article>
  );
}

/** Finished today, one line per job: what to hand over (instance name and IP), newest first. */
function DoneToday({ jobs }: { jobs: MigrationJob[] }) {
  return (
    <section className="sec" aria-labelledby="ov-done">
      <div className="sec-title">
        <h2 id="ov-done">Done today</h2>
        {jobs.length > DONE_SHOWN && <a href="#/jobs">All {jobs.length} in Jobs</a>}
      </div>
      {jobs.length === 0 ? <p className="muted">No job finished today.</p> : (
        <div className="table-wrap">
          <table className="grid">
            <thead><tr><th>VM</th><th>Instance</th><th>IP</th><th>Finished</th></tr></thead>
            <tbody>
              {jobs.slice(0, DONE_SHOWN).map((j) => (
                <tr key={j.id}>
                  <td><a className="job-name trunc" href={`#/jobs/${j.id}`} title={j.vmName}>{j.vmName}</a></td>
                  {j.options.dryRun ? <td colSpan={2} className="small muted">Dry run passed</td> : (
                    <>
                      <td>{j.result?.instanceName
                        ? <span className="copy-row"><code className="trunc" title={j.result.instanceName}>{j.result.instanceName}</code><CopyButton text={j.result.instanceName} label={`instance name of ${j.vmName}`} /></span>
                        : <span className="small muted">none</span>}</td>
                      <td>{j.result?.instanceIps?.length
                        ? <span className="copy-row"><code>{j.result.instanceIps.join(', ')}</code><CopyButton text={j.result.instanceIps.join(', ')} label={`IP of ${j.vmName}`} /></span>
                        : <span className="small muted">not reported yet</span>}</td>
                    </>
                  )}
                  <td className="small nowrap">{timeShort(j.endedAt ?? j.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {jobs.length > DONE_SHOWN && <p className="small muted">{jobs.length - DONE_SHOWN} more finished today.</p>}
    </section>
  );
}

interface Health {
  version: string;
  hypervisor: string;
  worker: Array<{ sourceId: string; endpoint: string; name: string | null; needsDetect: boolean }>;
  disks: Array<{ label: string; path: string; totalBytes: number; freeBytes: number }>;
  changedCerts: number;
  pendingUpdate: string | null;
  updateRunning: boolean;
}

// VM counts cost one inventory call per source, so they are kept for a few minutes across visits to this page.
const COUNT_TTL = 5 * 60_000;
const counts = new Map<string, { n?: number; err?: string; at: number }>();

function useVmCounts(sources: PublicSource[]) {
  const [, bump] = useState(0);
  const ids = sources.map((s) => s.id).join(',');
  const load = (force = false) => {
    for (const s of sources) {
      const c = counts.get(s.id);
      if (!force && c && Date.now() - c.at < COUNT_TTL) continue;
      counts.set(s.id, { at: Date.now() });
      api.get<VmSummary[]>(`/api/sources/${encodeURIComponent(s.id)}/vms`)
        .then((l) => counts.set(s.id, { n: l.length, at: Date.now() }), (e: Error) => counts.set(s.id, { err: e.message, at: Date.now() }))
        .finally(() => bump((x) => x + 1));
    }
    bump((x) => x + 1);
  };
  useEffect(() => load(), [ids]); // eslint-disable-line react-hooks/exhaustive-deps
  return { get: (id: string) => counts.get(id), reload: () => load(true) };
}

function VmCount({ c, noun }: { c?: { n?: number; err?: string }; noun: [string, string] }) {
  if (!c || (c.n === undefined && !c.err)) return <span className="small muted">counting...</span>;
  if (c.err) return <span className="small bad-text" title={c.err}>not readable</span>;
  return <span className="small">{plural(c.n!, noun[0], noun[1])}</span>;
}

type Attention = { tone: Tone; text: string; href?: string; action?: 'detect' };

/** Everything the next batch depends on: connections and their last tests, the worker VM, disks and tools. */
function Environment({ status, running }: { status: StatusInfo | null; running: number }) {
  const [health, setHealth] = useState<Health | null>(null);
  const [healthErr, setHealthErr] = useState('');
  const [detecting, setDetecting] = useState(false);
  const [detectMsg, setDetectMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const loadHealth = () => api.get<Health>('/api/health').then((h) => { setHealth(h); setHealthErr(''); }, (e: Error) => setHealthErr(e.message));
  useEffect(() => { loadHealth(); }, []);
  const vmes = status?.connections.vmes ?? [];
  const sources = status?.connections.sources ?? [];
  const all = [...sources, ...vmes.map(vmeSourceOf)];
  const vmCount = useVmCounts(all);
  if (!status) return null;

  const detect = async () => {
    setDetecting(true); setDetectMsg(null);
    try {
      const r = await api.post<{ found: Array<{ name: string }>; errors: Record<string, string> }>('/api/worker/detect');
      const errs = Object.values(r.errors);
      setDetectMsg(errs.length
        ? { ok: false, text: `Found ${r.found.map((f) => f.name).join(', ') || 'nothing'}. ${errs.join(' ')}` }
        : { ok: !!r.found.length, text: r.found.length ? `Worker VM found: ${r.found.map((f) => f.name).join(', ')}.` : 'This worker was not found in any source. It may not run in VMware.' });
      loadHealth();
    } catch (e) { setDetectMsg({ ok: false, text: (e as Error).message }); }
    finally { setDetecting(false); }
  };

  const items: Attention[] = [];
  if (!vmes.length) items.push({ tone: 'warn', text: 'No VME Manager saved: New migration needs one.', href: '#/connections' });
  for (const s of sources) if (s.lastTest && !s.lastTest.ok) items.push({ tone: 'bad', text: `${s.host}: last test failed. ${s.lastTest.message}`, href: '#/connections' });
  for (const v of vmes) {
    if (v.lastTest && !v.lastTest.ok) items.push({ tone: 'bad', text: `${v.name}: last test failed. ${v.lastTest.message}`, href: '#/connections' });
    if (!status.hvmHosts.some((h) => h.vmeId === v.id)) items.push({ tone: 'warn', text: `${v.name} has no HVM host: data disks, older Windows and reading its instances need one.`, href: '#/connections' });
  }
  for (const h of status.hvmHosts) {
    if (h.lastTest && !h.lastTest.ok) items.push({ tone: 'bad', text: `HVM host ${h.host}: last test failed. ${h.lastTest.message}`, href: '#/connections' });
    else if (!h.fingerprint) items.push({ tone: 'warn', text: `HVM host ${h.host}: host key not pinned yet. Run Test once.`, href: '#/connections' });
  }
  if (health) {
    for (const w of health.worker.filter((x) => x.needsDetect)) items.push({ tone: 'warn', text: `Worker VM not detected in ${w.endpoint}: HotAdd and the temporary vdisk are off for it.`, action: 'detect' });
    for (const d of health.disks) {
      const pct = d.totalBytes ? 100 - (d.freeBytes / d.totalBytes) * 100 : 0;
      if (pct >= 90) items.push({ tone: 'bad', text: `${d.label} is ${Math.round(pct)}% full (${fmtGiB(d.freeBytes)} free).`, href: '#/storage' });
    }
    if (health.changedCerts) items.push({ tone: 'bad', text: `${plural(health.changedCerts, 'certificate', 'certificates')} changed since it was trusted.`, href: '#/connections' });
    if (health.pendingUpdate) items.push({ tone: 'neutral', text: `Update ${health.pendingUpdate} is uploaded but not installed.`, href: '#/system' });
  }
  if (!status.tools.v2v) items.push({ tone: 'warn', text: `virt-v2v is not ready (${status.tools.v2vReason ?? 'missing'}): Windows jobs stop at preflight.`, href: '#/worker' });
  const urgent = items.filter((i) => i.tone === 'bad').length;
  // One line with what this worker can see: counts come from the saved connections and the live VM lists.
  const known = (ids: string[]) => ids.map((id) => vmCount.get(id)?.n).filter((n): n is number => n !== undefined);
  const vmTotal = known(sources.map((s) => s.id)).reduce((a, b) => a + b, 0);
  const instTotal = known(vmes.map((v) => vmeSourceOf(v).id)).reduce((a, b) => a + b, 0);
  const summary = [
    plural(sources.length, 'VMware source', 'VMware sources') + (sources.length ? ` with ${plural(vmTotal, 'VM', 'VMs')}` : ''),
    plural(vmes.length, 'VME Manager', 'VME Managers') + (vmes.length ? ` with ${plural(instTotal, 'instance', 'instances')}` : ''),
    plural(status.hvmHosts.length, 'HVM host', 'HVM hosts'),
    ...(status.importLibrary?.items ? [plural(status.importLibrary.items, 'imported file', 'imported files')] : []),
  ].join(' · ');

  return (
    <section className="blue-panel" aria-labelledby="ov-env">
      <div className="blue-head">
        <div>
          <h2 id="ov-env">Environment</h2>
          <p>{summary}</p>
        </div>
        <div className="env-head-side">
          {items.length === 0 ? <Tag tone="ok">Nothing needs attention</Tag> : <Tag tone={urgent ? 'bad' : 'warn'}>{plural(items.length, 'item needs', 'items need')} attention</Tag>}
          <button type="button" className="btn small" onClick={() => { loadHealth(); vmCount.reload(); }}>Refresh</button>
        </div>
      </div>

      {items.length > 0 && (
        <ul className="attention" aria-label="Needs attention">
          {items.map((it, i) => (
            <li key={i}>
              <Tag tone={it.tone}>{it.tone === 'bad' ? 'Fix' : it.tone === 'warn' ? 'Check' : 'Note'}</Tag>
              <span className="attention-text">{it.text}</span>
              {it.action === 'detect'
                ? <button type="button" className="btn small" disabled={detecting} onClick={detect}>{detecting ? 'Searching...' : 'Detect worker VM'}</button>
                : it.href ? <a className="small" href={it.href}>Open</a> : null}
            </li>
          ))}
        </ul>
      )}
      {detectMsg && <Notice tone={detectMsg.ok ? 'ok' : 'bad'} role="status">{detectMsg.text}</Notice>}
      {healthErr && <Notice tone="bad" title="Worker status could not be read">{healthErr}</Notice>}

      <div className="env-grid">
        <div className="check-card">
          <span className="strong">Sources</span>
          {sources.length === 0 && !status.importLibrary?.items && <span className="muted small">No VMware source saved. <a href="#/connections">Add one</a></span>}
          {sources.map((s) => (
            <div key={s.id} className="env-row">
              <span className="host" title={sourceLabel(s)}>{s.host}</span>
              <span className="minis"><Tag tone="plain">{s.kind === 'esxi' ? 'ESXi' : 'vCenter'}</Tag><TestChip t={s.lastTest} /></span>
              <VmCount c={vmCount.get(s.id)} noun={['VM', 'VMs']} />
            </div>
          ))}
          {!!status.importLibrary?.items && (
            <div className="env-row">
              <span className="host env-name">Import library</span>
              <span className="minis"><Tag tone="plain">Files</Tag></span>
              <span className="small">{plural(status.importLibrary.items, 'file', 'files')}</span>
            </div>
          )}
        </div>

        <div className="check-card">
          <span className="strong">Targets</span>
          {vmes.length === 0 && <span className="muted small">No VME Manager saved. <a href="#/connections">Add one</a></span>}
          {vmes.map((v) => {
            const nodes = status.hvmHosts.filter((h) => h.vmeId === v.id);
            const bad = nodes.filter((h) => h.lastTest && !h.lastTest.ok);
            return (
              <div key={v.id} className="env-row">
                <span className="host env-name" title={v.url}>{v.name}</span>
                <span className="minis"><Tag tone="plain">VME</Tag><TestChip t={v.lastTest} /></span>
                <VmCount c={vmCount.get(vmeSourceOf(v).id)} noun={['instance', 'instances']} />
                <span className="small env-sub">
                  {nodes.length ? `${plural(nodes.length, 'HVM host', 'HVM hosts')}${bad.length ? `, failing: ${bad.map((h) => h.host).join(', ')}` : ''}` : 'No HVM host'}
                </span>
              </div>
            );
          })}
        </div>

        <div className="check-card">
          <span className="strong">Worker and system</span>
          <div className="env-row">
            <span className="small">Version {health?.version ?? status.version}{health?.hypervisor && health.hypervisor !== 'vmware' ? `, runs on ${health.hypervisor || 'bare metal'}` : ''}</span>
          </div>
          <div className="env-row"><span className="small">Job slots: {running} of {status.maxParallel} in use</span></div>
          {health?.worker.map((w) => (
            <div key={w.sourceId} className="env-row">
              <span className="small">Worker VM in <span className="mono">{w.endpoint}</span>: {w.name ? <span className="mono">{w.name}</span> : <span className="muted">not detected</span>}</span>
            </div>
          ))}
          <div className="env-row">
            <span className="small">virt-v2v</span>
            <span className="minis">{status.tools.v2v ? <Tag tone="ok">Ready</Tag> : <Tag tone="warn">Not ready</Tag>}</span>
          </div>
          {!health && !healthErr && <span className="small muted">Reading disks...</span>}
          {health?.disks.map((d) => (
            <Usage key={d.path} used={d.totalBytes - d.freeBytes} total={d.totalBytes} label={`${d.label} (${d.path}): ${fmtGiB(d.freeBytes)} free of ${fmtGiB(d.totalBytes)}`} />
          ))}
        </div>
      </div>
    </section>
  );
}

function TestChip({ t }: { t?: { ok: boolean; at: string } }) {
  if (!t) return <Tag tone="skipped">Not tested</Tag>;
  return <span title={`Tested ${timeShort(t.at)}`}><Tag tone={t.ok ? 'ok' : 'bad'}>{t.ok ? 'Passed' : 'Failed'}</Tag></span>;
}
