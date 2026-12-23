import { useEffect, useMemo, useRef, useState } from 'react';
import { api, DEFAULT_SYNC_MINUTES, duration, fmtGiB, syncEvery, timeShort, TRANSFER_LABEL, type MigrationJob, type StatusInfo, type WarmState } from '../api';
import { canResume, CopyButton, FailedChoices, failedStepOf, JOB_STATUS, useJobAction } from '../jobs';
import { Dialog, Empty, Notice, Pipeline, stepLabel, Tag, useTick } from '../ui';
import { PageHead } from './Wizard';

// Failed and running jobs need attention first; finished ones sink.
const RANK: Record<MigrationJob['status'], number> = { failed: 0, running: 1, syncing: 2, queued: 3, cancelled: 4, done: 5 };

type Filter = 'all' | 'running' | 'syncing' | 'failed' | 'queued' | 'done' | 'cancelled';
const FILTERS: Array<[Filter, string]> = [['all', 'All'], ['running', 'Running'], ['syncing', 'Syncing'], ['failed', 'Failed'], ['queued', 'Queued'], ['done', 'Done'], ['cancelled', 'Cancelled']];
/** Shown only when a job has the status: Syncing (warm jobs) and Cancelled. */
const OPTIONAL: Filter[] = ['syncing', 'cancelled'];
const clock = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');

const selectedFromHash = () => window.location.hash.split('/')[2] ?? '';

export function Jobs({ jobs, loaded, status }: { jobs: MigrationJob[]; loaded: boolean; status: StatusInfo | null }) {
  useTick(1000);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [selectedId, setSelectedId] = useState(selectedFromHash);
  const detailRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const onHash = () => setSelectedId(selectedFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const sorted = useMemo(() => [...jobs].sort((a, b) => RANK[a.status] - RANK[b.status] || b.createdAt.localeCompare(a.createdAt)), [jobs]);
  const count = (f: Filter) => jobs.filter((j) => f === 'all' || j.status === f).length;
  const shown = sorted.filter((j) => (filter === 'all' || j.status === filter) && (!q || j.vmName.toLowerCase().includes(q.toLowerCase())));
  const selected = jobs.find((j) => j.id === selectedId) ?? shown[0];

  // Under 1100px the detail sits below the list: picking a job scrolls to it.
  const pick = () => {
    if (window.matchMedia('(max-width: 1100px)').matches) setTimeout(() => detailRef.current?.scrollIntoView({ block: 'start' }), 0);
  };

  return (
    <>
      <PageHead title="Jobs" lead="Follow running migrations, read the logs, and roll back when needed."
        actions={jobs.length > 0 ? <a className="btn" href="/api/report.csv">Download CSV report</a> : undefined} />
      {!loaded && <p className="loading" role="status">Reading jobs from the worker...</p>}
      {loaded && jobs.length === 0 && (
        <Empty title="No jobs yet" action={<a className="btn primary" href="#/migrate">Start a migration</a>}>
          Pick VMs under New migration and start with a dry run to check that they are ready.
        </Empty>
      )}
      {jobs.length > 0 && (
        <>
          <div className="toolbar">
            <div className="tabs" role="group" aria-label="Filter jobs">
              {FILTERS.filter(([f]) => !OPTIONAL.includes(f) || count(f) > 0).map(([f, l]) => (
                <button key={f} type="button" className="tab" aria-pressed={filter === f} onClick={() => setFilter(f)}>
                  {l} <span className={`count ${f === 'failed' && count(f) > 0 ? 'danger' : 'plain'}`}>{count(f)}</span>
                </button>
              ))}
            </div>
            <label className="search">
              <span className="sr-only">Search by VM name</span>
              <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by VM name" />
            </label>
          </div>
          <div className="jobs">
            <div className="job-list-wrap">
              <ul className="job-list" aria-label="Job list">
                {shown.map((j) => {
                  const cur = j.steps.find((s) => s.status === 'running');
                  const f = failedStepOf(j);
                  return (
                    <li key={j.id}>
                      <a href={`#/jobs/${j.id}`} onClick={pick} className={`job-row${selected?.id === j.id ? ' on' : ''}`} aria-current={selected?.id === j.id ? 'true' : undefined}>
                        <span className="job-row-top">
                          <span className="strong" title={j.vmName}>{j.vmName}</span>
                          <Tag tone={JOB_STATUS[j.status].tone}>{JOB_STATUS[j.status].label}</Tag>
                        </span>
                        <Pipeline job={j} />
                        <span className="job-row-sub">
                          {j.status === 'syncing' && !j.result?.warm?.busy ? `Waiting, next sync ${clock(j.result?.warm?.nextSyncAt)}`
                            : cur ? `${stepLabel(cur.id, j)}${cur.progress !== undefined ? ` ${Math.round(cur.progress)}%` : ''}`
                            : f ? `Failed at ${stepLabel(f.id, j)}`
                            : j.options.dryRun ? 'Dry run' : j.result?.transfer ? TRANSFER_LABEL[j.result.transfer] : 'Migration'}
                          {' · '}{timeShort(j.createdAt)}
                        </span>
                      </a>
                    </li>
                  );
                })}
                {shown.length === 0 && (
                  <li className="empty"><p className="empty-title">No job matches</p><p className="empty-body">{q ? `No VM name contains "${q}".` : 'No job has this status.'}</p></li>
                )}
              </ul>
            </div>
            {selected && <JobDetail key={selected.id} job={selected} status={status} sectionRef={detailRef} />}
          </div>
        </>
      )}
    </>
  );
}

function JobDetail({ job, status, sectionRef }: { job: MigrationJob; status: StatusInfo | null; sectionRef: React.RefObject<HTMLElement> }) {
  const { busy, err, act } = useJobAction();
  const [showPrecheck, setShowPrecheck] = useState(false);
  const pc = job.result?.precheck;
  const live = job.status === 'running' || job.status === 'queued' || job.status === 'syncing';
  const [cancelWarm, setCancelWarm] = useState(false);
  const failedStep = failedStepOf(job);
  const resume = canResume(job);
  const heldDisks = (status?.leases ?? []).filter((l) => l.jobId === job.id && !l.keep);
  const keptDisk = (status?.leases ?? []).find((l) => l.jobId === job.id && l.keep);
  const r = job.result;
  const roles = [r?.roles?.dc && 'domain controller', r?.roles?.dns && 'DNS server', r?.roles?.adsync && 'Entra Connect'].filter(Boolean).join(', ');
  const source = status?.connections.sources.find((s) => s.id === (job.sourceId ?? 'vc'));
  const vmes = status?.connections.vmes ?? [];
  const sourceVme = job.sourceId?.startsWith('vme:') ? vmes.find((v) => `vme:${v.id}` === job.sourceId) : undefined;
  const targetVme = vmes.find((v) => v.id === (job.target.vmeId ?? vmes[0]?.id));
  const disks = job.snapshot?.disks ?? [];
  const size = disks.length ? `${disks.length} disk${disks.length > 1 ? 's' : ''}, ${fmtGiB(disks.reduce((t, d) => t + d.capacityBytes, 0))}` : '';

  return (
    <section ref={sectionRef} className="job-detail" aria-label={`Job details for ${job.vmName}`}>
      <header className="detail-head">
        <div>
          <p className="eyebrow">
            <Tag tone={JOB_STATUS[job.status].tone}>{JOB_STATUS[job.status].label}</Tag>
            <span>{job.options.dryRun ? 'Dry run' : 'Real run'}</span>
            <span>created {timeShort(job.createdAt)}</span>
          </p>
          <h2>{job.vmName}</h2>
          <p className="muted small">
            {[size, job.snapshot?.guestFullName].filter(Boolean).join(' · ')}
            {job.startedAt ? `${size ? ' · ' : ''}took ${duration(job.startedAt, job.endedAt)}` : ''}
          </p>
        </div>
        <div className="actions">
          {job.status === 'running' && <button type="button" className="btn small" disabled={!!busy} onClick={() => act('cancel', () => api.post(`/api/jobs/${job.id}/cancel`))}>{busy === 'cancel' ? 'Cancelling...' : 'Cancel job'}</button>}
          {job.status === 'queued' && <button type="button" className="btn small" disabled={!!busy} onClick={() => act('cancel', () => api.post(`/api/jobs/${job.id}/cancel`))}>{busy === 'cancel' ? 'Removing...' : 'Remove from queue'}</button>}
          {job.status === 'syncing' && <button type="button" className="btn small" disabled={!!busy || !!r?.warm?.cutoverAt} onClick={() => setCancelWarm(true)}>Cancel warm migration</button>}
          {pc && <button type="button" className="btn small" onClick={() => setShowPrecheck(true)}>Precheck output</button>}
          {!live && job.status !== 'failed' && r?.sourcePoweredOff && (
            <button type="button" className="btn small" disabled={!!busy} onClick={() => act('power', () => api.post(`/api/jobs/${job.id}/power-on-source`))}>{busy === 'power' ? 'Powering on...' : 'Power on source VM'}</button>
          )}
          {!live && job.status !== 'failed' && <button type="button" className="btn small" disabled={!!busy} onClick={() => act('retry', () => api.post(`/api/jobs/${job.id}/retry`))}>Retry</button>}
          {!live && <button type="button" className="btn small quiet" disabled={!!busy} onClick={() => act('del', () => api.del(`/api/jobs/${job.id}`))}>{busy === 'del' ? 'Deleting...' : 'Delete'}</button>}
        </div>
      </header>

      {err && <Notice tone="bad">{err}</Notice>}
      {job.status === 'failed' && (
        <>
          <Notice tone="bad" title={`Failed at ${failedStep ? stepLabel(failedStep.id, job) : 'start'}`}>
            {job.error}
            {resume
              ? <p>{r?.instanceId ? `Instance #${r.instanceId} is already in VME. ` : ''}Resume continues from this step with the converted files; Retry starts the whole migration again{r?.instanceId ? ' and creates a second instance' : ''}.</p>
              : r?.sourcePoweredOff ? <p>The source VM is still powered off. Power it on to roll back, or fix the cause and Retry.</p> : null}
          </Notice>
          <FailedChoices job={job} />
        </>
      )}
      {keptDisk && !live && (
        <Notice tone="info" title="Converted files kept for Resume">
          They are on the temporary vdisk {keptDisk.fileName}. If you will not resume this job, detach it on the <a href="#/worker">Worker</a> page to free the datastore.
        </Notice>
      )}
      {job.status === 'cancelled' && <Notice tone="warn" title="Cancelled">{r?.sourcePoweredOff ? 'The source VM is still powered off.' : 'The source VM was not changed.'}</Notice>}
      {job.status === 'done' && job.options.dryRun && <Notice tone="ok" title="Dry run passed">Ready to migrate with the same settings: open New migration and choose Real migration.</Notice>}
      {job.status === 'done' && !job.options.dryRun && (
        <>
          <div className="copy-boxes">
            <div className="copy-box"><span>Instance name</span><div className="copy-row"><code title={r?.instanceName}>{r?.instanceName ?? 'not reported'}</code>{r?.instanceName && <CopyButton text={r.instanceName} label="instance name" />}</div></div>
            <div className="copy-box"><span>IP address</span><div className="copy-row"><code>{r?.instanceIps?.join(', ') || 'not reported yet'}</code>{!!r?.instanceIps?.length && <CopyButton text={r.instanceIps.join(', ')} label="IP address" />}</div></div>
            <div className="copy-box"><span>Instance ID</span><div className="copy-row"><code>{r?.instanceId ? `#${r.instanceId}` : 'not reported'}</code>{r?.instanceId && <CopyButton text={String(r.instanceId)} label="instance ID" />}</div></div>
          </div>
          <p className="small muted">
            {r?.powerAfter === 'off' ? 'Instance left powered off as requested; power it on from VME Manager after checking its configuration. ' : `Instance ${r?.instanceStatus ?? ''} in VME. `}
            The source VM stays powered off in VMware as a fallback.
          </p>
        </>
      )}
      {job.status === 'done' && r?.agent?.serverId && r.agent.status !== 'installed' && (
        <Notice tone={r.agent.status === 'script' ? 'info' : 'warn'} title={r.agent.status === 'script' ? 'VME agent script ready' : 'VME agent not installed'}>
          {r.agent.status === 'script' ? 'Run the script in the VM as Administrator (Windows) or root (Linux). ' : `${r.agent.reason ?? 'See the job log.'} `}
          <a href={`/api/vme/servers/${r.agent.serverId}/agent-script${job.target.vmeId ? `?vme=${encodeURIComponent(job.target.vmeId)}` : ''}`} download>Download agent script</a>, or retry from <a href="#/toolkit/agent">Toolkit, VME agents</a>.
          {' '}The script holds this VM's agent key: delete it after the run.
        </Notice>
      )}
      {heldDisks.length > 0 && !live && (
        <Notice tone="warn" title="Disks are still attached to the worker">
          {heldDisks.map((l) => l.fileName).join(', ')}. Detach them on the <a href="#/worker">Worker</a> page.
        </Notice>
      )}

      {r?.warm && <WarmPanel job={job} warm={r.warm} />}

      <Pipeline job={job} labels />
      {live && <p className="small muted">Jobs keep running on the worker. You can close this page and come back.</p>}

      <dl className="job-facts">
        <dt>Source</dt><dd>{source ? <span className="mono">{source.host}</span> : sourceVme ? <>{sourceVme.name} (VME){r?.sourceHost ? <>, node <span className="mono">{r.sourceHost}</span></> : null}</> : job.sourceId === 'files' ? 'Import library' : job.sourceId?.startsWith('vme:') ? 'A VME Manager that is no longer saved' : 'not known'}</dd>
        <dt>Target</dt><dd>{targetVme ? targetVme.name : job.target.vmeId ? 'A VME Manager that is no longer saved' : 'VME Manager'}</dd>
        {r?.transfer && <><dt>Transfer</dt><dd>{TRANSFER_LABEL[r.transfer]}{r.workTarget === 'tempdisk' ? ', temporary vdisk' : ''}</dd></>}
        {job.startedAt && <><dt>Started</dt><dd>{timeShort(job.startedAt)}</dd></>}
        {r?.hvmHost && <><dt>HVM host</dt><dd className="mono">{r.hvmHost}</dd></>}
        {r?.network?.length ? <><dt>Static IP</dt><dd>{r.network.map((n) => `${n.ipv4.map((a) => `${a.address}/${a.prefix}`).join(', ')}${n.gateway ? ` via ${n.gateway}` : ''}`).join('; ')}{r.networkApplied ? `. ${r.networkApplied}.` : ''}</dd></> : null}
        {roles ? <><dt>Roles</dt><dd>{roles}{r?.sourceNicsDisconnected ? '. Source NICs disconnected in vSphere.' : ''}{r?.entraPaused ? ' Sync scheduler paused in the source.' : ''}</dd></> : null}
        {r?.legacyBus ? <><dt>Bus</dt><dd>SATA disks and e1000 NIC (Windows legacy mode)</dd></> : null}
        {r?.estimate ? <><dt>Estimate</dt><dd>about {r.estimate.seconds < 3600 ? `${Math.max(1, Math.round(r.estimate.seconds / 60))} min` : `${(r.estimate.seconds / 3600).toFixed(1)} h`} ({r.estimate.basis})</dd></> : null}
        <dt>Job ID</dt><dd className="mono">{job.id}</dd>
      </dl>

      <ol className="timeline" aria-label="Steps">
        {job.steps.map((s) => (
          <li key={s.id}>
            <span className={`dot ${s.status}`} aria-hidden="true" />
            <div>
              <div className="tl-name">{stepLabel(s.id, job)}</div>
              {s.detail && <div className="tl-detail">{s.detail}</div>}
            </div>
            <div className="tl-side">
              <Tag tone={s.status === 'done' ? 'ok' : s.status === 'failed' ? 'bad' : s.status === 'warning' ? 'warn' : s.status === 'running' ? 'live' : s.status === 'skipped' ? 'skipped' : 'neutral'}>{s.status}</Tag>
              {s.startedAt && s.status !== 'skipped' && <span className="tl-time">{duration(s.startedAt, s.endedAt)}</span>}
            </div>
          </li>
        ))}
      </ol>

      {cancelWarm && (
        <Dialog title={`Cancel the warm migration of ${job.vmName}?`} onClose={() => setCancelWarm(false)}>
          <ul className="confirm-list">
            <li>{job.vmName} keeps running in VMware. Its disks were not changed; Changed Block Tracking stays on.</li>
            <li>The job's snapshots on {job.vmName} and its files on the worker are removed.</li>
            {r?.instanceId ? <li>Instance #{r.instanceId} {r.instanceName ? <code>{r.instanceName}</code> : null} stays stopped in VME. Delete it in VME Manager.</li> : null}
          </ul>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setCancelWarm(false)}>Keep syncing</button>
            <button type="button" className="btn danger" disabled={!!busy} onClick={() => { setCancelWarm(false); act('cancel', () => api.post(`/api/jobs/${job.id}/cancel`)); }}>Cancel warm migration</button>
          </div>
        </Dialog>
      )}

      {showPrecheck && pc && (
        <Dialog title={`Precheck output for ${job.vmName}`} onClose={() => setShowPrecheck(false)} wide>
          <p className="small">
            {pc.script}: OK {pc.counts.ok}, FIXED {pc.counts.fixed}, WARN {pc.counts.warn}, FAIL {pc.counts.fail}
            {pc.fixed ? '. Fixes were applied and the VM rebooted once before this check.' : '.'}
          </p>
          <div className="actions start"><CopyButton text={pc.output} label="precheck output" /></div>
          <pre className="json">{pc.output}</pre>
        </Dialog>
      )}

      <JobLog job={job} live={live} />
    </section>
  );
}

/** A warm job: when it last copied, when it syncs next, and the cutover. The blue panel holds the next decision. */
function WarmPanel({ job, warm }: { job: MigrationJob; warm: WarmState }) {
  const { busy, err, act } = useJobAction();
  const [cutting, setCutting] = useState(false);
  const [agree, setAgree] = useState(false);
  const syncing = job.status === 'syncing';
  const last = warm.rounds[warm.rounds.length - 1];
  const next = warm.nextSyncAt ? Date.parse(warm.nextSyncAt) - Date.now() : 0;
  const nextText = !syncing ? '' : warm.busy ? 'running now' : next <= 0 ? 'starting' : next < 60_000 ? `in ${Math.ceil(next / 1000)} s` : `in ${Math.ceil(next / 60_000)} min (${clock(warm.nextSyncAt)})`;
  const r = job.result;
  const win = /win/i.test(`${job.snapshot?.guestOS ?? ''} ${job.snapshot?.guestFullName ?? ''}`);
  const rounds = [...warm.rounds].reverse().slice(0, 8);
  const KIND = { base: 'Base copy', delta: 'Sync', final: 'Final sync' } as const;
  return (
    <section className="blue-panel warm-panel" aria-labelledby={`warm-${job.id}`}>
      <div className="panel-head">
        <h3 id={`warm-${job.id}`}>Warm migration</h3>
        {warm.cutoverAt && syncing ? <Tag tone="live">Cutover requested</Tag> : null}
      </div>
      <p className="warm-lead">
        {syncing ? `${job.vmName} keeps running in VMware. The instance in VME stays stopped and gets the changes every ${syncEvery(job.options.syncMinutes ?? DEFAULT_SYNC_MINUTES)} until the cutover.`
          : job.status === 'running' && warm.phase === 'cutover' ? 'Cutover in progress: see the steps below.'
          : job.status === 'done' ? `Cut over after ${warm.rounds.length} copies.`
          : `${warm.rounds.length} cop${warm.rounds.length === 1 ? 'y' : 'ies'} made before the job ended.`}
      </p>
      {syncing && (
        <dl className="warm-facts">
          <div><dt>Last copy</dt><dd>{last ? `${clock(last.at)}, ${fmtGiB(last.bytes)}` : 'none yet'}</dd></div>
          <div><dt>Next sync</dt><dd>{warm.cutoverAt ? 'none, cutover next' : nextText}</dd></div>
          <div><dt>Copies</dt><dd>{warm.rounds.length}</dd></div>
        </dl>
      )}
      {syncing && warm.lastError && (
        <Notice tone="warn" title="The last sync failed">{warm.lastError} The next sync copies these changes again.</Notice>
      )}
      {err && <Notice tone="bad">{err}</Notice>}
      {syncing && (
        <div className="actions start">
          <button type="button" className="btn primary" disabled={!!busy || !!warm.cutoverAt} onClick={() => { setAgree(false); setCutting(true); }}>Cut over now</button>
          <button type="button" className="btn" disabled={!!busy || !!warm.busy || !!warm.cutoverAt} onClick={() => act('sync', () => api.post(`/api/jobs/${job.id}/sync-now`))}>
            {busy === 'sync' ? 'Starting...' : warm.busy ? 'Syncing...' : 'Sync now'}
          </button>
        </div>
      )}
      {rounds.length > 0 && (
        <div className="table-wrap">
          <table className="grid">
            <caption className="sr-only">Copies of {job.vmName}, newest first</caption>
            <thead><tr><th>Time</th><th>Copy</th><th className="num">Data</th><th className="num">Took</th></tr></thead>
            <tbody>
              {rounds.map((x) => (
                <tr key={x.at}><td>{clock(x.at)}</td><td>{KIND[x.kind]}</td><td className="num">{fmtGiB(x.bytes)}</td><td className="num">{x.seconds < 60 ? `${x.seconds} s` : `${Math.round(x.seconds / 60)} min`}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cutting && (
        <Dialog title={`Cut over ${job.vmName} now?`} onClose={() => setCutting(false)}>
          <ol className="confirm-list">
            <li>{job.vmName} is shut down in VMware (guest shutdown{job.options.allowHardStop ? `, powered off after ${job.options.shutdownTimeoutSec} s` : ''}).</li>
            <li>The changes since {last ? clock(last.at) : 'the last copy'} are copied into the instance.</li>
            <li>{[win && job.options.offlineFix !== false ? 'The VirtIO drivers are injected' : '', job.options.keepStaticIp !== false && r?.network?.length ? 'the static IP is set for the new NIC' : ''].filter(Boolean).join(' and ') || 'The system disk is checked'}.</li>
            <li>Instance {r?.instanceName ? <code>{r.instanceName}</code> : `#${r?.instanceId}`} starts in VME. {job.vmName} stays off as the fallback.</li>
          </ol>
          <label className="check consent"><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} /> The people who use {job.vmName} know it goes down now</label>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setCutting(false)}>Keep syncing</button>
            <button type="button" className="btn primary" disabled={!agree || !!busy} onClick={() => { setCutting(false); act('cut', () => api.post(`/api/jobs/${job.id}/cutover`)); }}>Shut down and cut over</button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

type Level = 'info' | 'warn' | 'error';
const logText = (job: MigrationJob) => job.log.map((l) => `${l.t}  ${l.level.padEnd(5)}  ${l.msg}`).join('\n') + '\n';

/** The whole log is copied or downloaded, not only the lines in view (the box scrolls). */
function JobLog({ job, live }: { job: MigrationJob; live: boolean }) {
  const [levels, setLevels] = useState<Record<Level, boolean>>({ info: true, warn: true, error: true });
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lines = job.log.filter((l) => levels[l.level]);

  // Follow the end while the job runs, unless the reader scrolled up.
  useEffect(() => {
    if (live && atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [job.log.length, live]);

  const download = () => {
    const url = URL.createObjectURL(new Blob([logText(job)], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `nodelift-${job.vmName.replace(/[^\w.-]+/g, '_')}-${job.id.slice(0, 8)}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <>
      <div className="log-head">
        <h3>Log <span className="muted small">({job.log.length} lines)</span></h3>
        <div className="toggles" role="group" aria-label="Log levels shown">
          {(['info', 'warn', 'error'] as Level[]).map((lv) => (
            <button key={lv} type="button" className="toggle" aria-pressed={levels[lv]} onClick={() => setLevels((s) => ({ ...s, [lv]: !s[lv] }))}>
              {lv} {job.log.filter((l) => l.level === lv).length}
            </button>
          ))}
          <CopyButton text={logText(job)} label="log" caption="Copy log" />
          <button type="button" className="copy" onClick={download} disabled={!job.log.length}>Download log</button>
        </div>
      </div>
      <div className="log" role="log" tabIndex={0} aria-label="Job log" ref={box}
        onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
        {lines.length === 0 && <p className="log-empty">{job.log.length ? 'No lines at the chosen levels.' : 'No log yet.'}</p>}
        {lines.map((l, i) => (
          <p key={i} className={`log-line ${l.level}`}>
            <time>{new Date(l.t).toLocaleTimeString('en-GB')}</time>
            <span className="log-level">{l.level === 'info' ? '' : l.level}</span>
            <span>{l.msg}</span>
          </p>
        ))}
      </div>
    </>
  );
}
