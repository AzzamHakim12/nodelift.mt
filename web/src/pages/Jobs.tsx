import { useEffect, useMemo, useState } from 'react';
import { api, duration, timeShort, TRANSFER_LABEL, type MigrationJob, type StatusInfo } from '../api';
import { Dialog, Empty, Notice, Pipeline, stepLabel, Tag, useTick, type Tone } from '../ui';
import { PageHead } from './Wizard';

const STATUS: Record<MigrationJob['status'], { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'live' },
  done: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'warn' },
};

// Failed and running jobs need attention first; finished ones sink.
const RANK: Record<MigrationJob['status'], number> = { running: 0, failed: 1, queued: 2, cancelled: 3, done: 4 };

type Filter = 'all' | 'active' | 'failed' | 'done';

const selectedFromHash = () => window.location.hash.split('/')[2] ?? '';

export function Jobs({ jobs, loaded, status }: { jobs: MigrationJob[]; loaded: boolean; status: StatusInfo | null }) {
  useTick(1000);
  const [filter, setFilter] = useState<Filter>('all');
  const [selectedId, setSelectedId] = useState(selectedFromHash);

  useEffect(() => {
    const onHash = () => setSelectedId(selectedFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const sorted = useMemo(() => [...jobs].sort((a, b) => RANK[a.status] - RANK[b.status] || b.createdAt.localeCompare(a.createdAt)), [jobs]);
  const shown = sorted.filter((j) => filter === 'all'
    || (filter === 'active' && (j.status === 'running' || j.status === 'queued'))
    || (filter === 'failed' && (j.status === 'failed' || j.status === 'cancelled'))
    || (filter === 'done' && j.status === 'done'));
  const selected = jobs.find((j) => j.id === selectedId) ?? shown[0];
  const count = (f: Filter) => jobs.filter((j) => f === 'all' || (f === 'active' ? j.status === 'running' || j.status === 'queued' : f === 'failed' ? j.status === 'failed' || j.status === 'cancelled' : j.status === 'done')).length;

  return (
    <>
      <PageHead title="Jobs" lead="Follow running migrations, read the logs, and roll back when needed."
        actions={<a className="btn small" href="/api/report.csv">Download CSV report</a>} />
      {!loaded && <p className="loading" role="status">Loading jobs...</p>}
      {loaded && jobs.length === 0 && (
        <Empty title="No jobs yet" action={<a className="btn primary" href="#/migrate">Start a migration</a>}>
          Pick VMs under New migration and start with a dry run to check that they are ready.
        </Empty>
      )}
      {jobs.length > 0 && (
        <div className="jobs">
          <section className="job-list panel flush" aria-label="Job list">
            <div className="filter-row" role="group" aria-label="Filter jobs">
              {([['all', 'All'], ['active', 'Running'], ['failed', 'Failed'], ['done', 'Done']] as const).map(([f, l]) => (
                <button key={f} type="button" className={`filter${filter === f ? ' on' : ''}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                  {l} <span className="filter-count">{count(f)}</span>
                </button>
              ))}
            </div>
            <ul>
              {shown.map((j) => {
                const cur = j.steps.find((s) => s.status === 'running');
                return (
                  <li key={j.id}>
                    <a href={`#/jobs/${j.id}`} className={`job-row${selected?.id === j.id ? ' on' : ''}`} aria-current={selected?.id === j.id ? 'true' : undefined}>
                      <span className="job-row-top">
                        <span className="strong">{j.vmName}</span>
                        <Tag tone={STATUS[j.status].tone}>{STATUS[j.status].label}</Tag>
                      </span>
                      <Pipeline job={j} />
                      <span className="job-row-sub">
                        {cur ? `${stepLabel(cur.id, j)}${cur.progress !== undefined ? ` ${Math.round(cur.progress)}%` : ''}` : j.options.dryRun ? 'Dry run' : j.result?.transfer ? TRANSFER_LABEL[j.result.transfer] : 'Migration'}
                        {' · '}{timeShort(j.createdAt)}
                      </span>
                    </a>
                  </li>
                );
              })}
              {shown.length === 0 && <li className="muted pad">No jobs match this filter.</li>}
            </ul>
          </section>
          {selected && <JobDetail key={selected.id} job={selected} status={status} />}
        </div>
      )}
    </>
  );
}

function JobDetail({ job, status }: { job: MigrationJob; status: StatusInfo | null }) {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [level, setLevel] = useState<'all' | 'problems'>('all');
  const [showPrecheck, setShowPrecheck] = useState(false);
  const pc = job.result?.precheck;
  const live = job.status === 'running' || job.status === 'queued';
  const failedStep = job.steps.find((s) => s.status === 'failed');
  const hostFailed = job.status === 'failed' && failedStep?.id === 'hvm' && !!job.result?.instanceId;
  const heldDisks = (status?.leases ?? []).filter((l) => l.jobId === job.id);
  const source = status?.connections.sources.find((s) => s.id === (job.sourceId ?? 'vc'));

  const act = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name); setErr('');
    try { await fn(); } catch (x) { setErr((x as Error).message); } finally { setBusy(''); }
  };
  const log = level === 'all' ? job.log : job.log.filter((l) => l.level !== 'info');

  return (
    <section className="job-detail panel" aria-label={`Job details for ${job.vmName}`}>
      <header className="detail-head">
        <div>
          <h2>{job.vmName} <Tag tone={STATUS[job.status].tone}>{STATUS[job.status].label}</Tag></h2>
          <p className="muted small">
            {job.options.dryRun ? 'Dry run' : 'Migration'}
            {job.result?.transfer ? `, ${TRANSFER_LABEL[job.result.transfer]}` : ''}
            {job.result?.workTarget === 'tempdisk' ? ', temporary vdisk' : ''}
            {source ? `, from ${source.host}` : ''}
            {`, created ${timeShort(job.createdAt)}`}
            {job.startedAt ? `, took ${duration(job.startedAt, job.endedAt)}` : ''}
            <span className="mono"> · {job.id}</span>
          </p>
        </div>
        <div className="actions">
          {live && <button className="btn small" disabled={!!busy} onClick={() => act('cancel', () => api.post(`/api/jobs/${job.id}/cancel`))}>{busy === 'cancel' ? 'Cancelling...' : 'Cancel'}</button>}
          {!live && job.result?.sourcePoweredOff && (
            <button className="btn small warn" disabled={!!busy} onClick={() => act('power', () => api.post(`/api/jobs/${job.id}/power-on-source`))}>
              {busy === 'power' ? 'Powering on...' : 'Power on source VM'}
            </button>
          )}
          {hostFailed && (
            <button className="btn small primary" disabled={!!busy} onClick={() => act('resume', () => api.post(`/api/jobs/${job.id}/resume-host`))}>
              {busy === 'resume' ? 'Resuming...' : 'Retry host step'}
            </button>
          )}
          {!live && <button className="btn small" disabled={!!busy} onClick={() => act('retry', () => api.post(`/api/jobs/${job.id}/retry`))}>Retry</button>}
          {pc && <button className="btn small" onClick={() => setShowPrecheck(true)}>Precheck output</button>}
          {!live && <button className="btn small quiet" disabled={!!busy} onClick={() => act('del', () => api.del(`/api/jobs/${job.id}`))}>Delete</button>}
        </div>
      </header>

      {err && <Notice tone="bad">{err}</Notice>}
      {job.status === 'failed' && (
        <Notice tone="bad" title={`Failed at ${failedStep ? stepLabel(failedStep.id, job) : 'start'}`}>
          {job.error}
          {hostFailed
            ? <p>Instance #{job.result?.instanceId} is already in VME. Fix the cause, then click "Retry host step": it repeats only this step and reuses that instance. "Retry" starts the whole migration again and creates a second instance.</p>
            : job.result?.sourcePoweredOff && <p>The source VM is still powered off. Click "Power on source VM" to roll back, or fix the cause and Retry.</p>}
        </Notice>
      )}
      {job.status === 'cancelled' && <Notice tone="warn" title="Cancelled">{job.result?.sourcePoweredOff ? 'The source VM is still powered off.' : 'The source VM was not changed.'}</Notice>}
      {job.status === 'done' && job.options.dryRun && <Notice tone="ok" title="Dry run passed">Ready to migrate with the same settings: open New migration and choose Real migration.</Notice>}
      {job.status === 'done' && !job.options.dryRun && (
        <Notice tone="ok" title={`Instance ${job.result?.instanceName} (#${job.result?.instanceId}) ${job.result?.instanceStatus ?? ''}`}>
          {job.result?.powerAfter === 'off'
            ? 'Instance left powered off as requested; power it on from VME Manager after checking its configuration. '
            : job.result?.instanceIps?.length ? `IP: ${job.result.instanceIps.join(', ')}. ` : ''}
          The source VM stays powered off in VMware as a fallback.
        </Notice>
      )}
      {heldDisks.length > 0 && !live && (
        <Notice tone="warn" title="Disks are still attached to the worker">
          {heldDisks.map((l) => l.fileName).join(', ')}. Detach them on the <a href="#/worker">Worker</a> page.
        </Notice>
      )}

      <Pipeline job={job} labels />

      <div className="table-wrap">
      <table className="grid steps">
        <caption className="sr-only">Step details</caption>
        <thead><tr><th>Step</th><th>Status</th><th>Detail</th><th className="num">Time</th></tr></thead>
        <tbody>
          {job.steps.map((s) => (
            <tr key={s.id} className={`step-${s.status}`}>
              <td>{stepLabel(s.id, job)}</td>
              <td>{s.status === 'pending' ? <span className="muted">waiting</span>
                : <Tag tone={s.status === 'done' ? 'ok' : s.status === 'failed' ? 'bad' : s.status === 'warning' ? 'warn' : s.status === 'running' ? 'live' : 'neutral'}>
                  {{ running: 'running', done: 'done', failed: 'failed', warning: 'warning', skipped: 'skipped', pending: '' }[s.status]}
                </Tag>}
              </td>
              <td className="small">{s.detail}</td>
              <td className="num small">{s.startedAt && s.status !== 'skipped' ? duration(s.startedAt, s.endedAt) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>

      {showPrecheck && pc && (
        <Dialog title={`Precheck output for ${job.vmName}`} onClose={() => setShowPrecheck(false)} wide>
          <p className="small">
            {pc.script}: OK {pc.counts.ok}, FIXED {pc.counts.fixed}, WARN {pc.counts.warn}, FAIL {pc.counts.fail}
            {pc.fixed ? '. Fixes were applied and the VM rebooted once before this check.' : '.'}
          </p>
          <button type="button" className="btn small" onClick={() => navigator.clipboard?.writeText(pc.output).catch(() => {})}>Copy</button>
          <pre className="json">{pc.output}</pre>
        </Dialog>
      )}

      <div className="log-head">
        <h3>Log</h3>
        <label className="check compact"><input type="checkbox" checked={level === 'problems'} onChange={(e) => setLevel(e.target.checked ? 'problems' : 'all')} /> Warnings and errors only</label>
      </div>
      <div className="log" role="log" tabIndex={0} aria-label="Job log">
        {log.length === 0 && <p className="muted">{job.log.length ? 'No warnings or errors.' : 'No log yet.'}</p>}
        {log.map((l, i) => (
          <p key={i} className={`log-line ${l.level}`}>
            <time>{new Date(l.t).toLocaleTimeString('en-GB')}</time>
            <span className="log-level">{l.level === 'info' ? '' : l.level === 'warn' ? 'Warning' : 'Error'}</span>
            <span>{l.msg}</span>
          </p>
        ))}
      </div>
    </section>
  );
}
