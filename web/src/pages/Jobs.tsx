import { useEffect, useMemo, useRef, useState } from 'react';
import { api, duration, fmtGiB, timeShort, TRANSFER_LABEL, type MigrationJob, type StatusInfo } from '../api';
import { canResume, CopyButton, FailedChoices, failedStepOf, JOB_STATUS, useJobAction } from '../jobs';
import { Dialog, Empty, Notice, Pipeline, stepLabel, Tag, useTick } from '../ui';
import { PageHead } from './Wizard';

// Failed and running jobs need attention first; finished ones sink.
const RANK: Record<MigrationJob['status'], number> = { failed: 0, running: 1, queued: 2, cancelled: 3, done: 4 };

type Filter = 'all' | 'running' | 'failed' | 'queued' | 'done' | 'cancelled';
const FILTERS: Array<[Filter, string]> = [['all', 'All'], ['running', 'Running'], ['failed', 'Failed'], ['queued', 'Queued'], ['done', 'Done'], ['cancelled', 'Cancelled']];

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
              {FILTERS.filter(([f]) => f !== 'cancelled' || count('cancelled') > 0).map(([f, l]) => (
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
                          {cur ? `${stepLabel(cur.id, j)}${cur.progress !== undefined ? ` ${Math.round(cur.progress)}%` : ''}`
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
  const live = job.status === 'running' || job.status === 'queued';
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
