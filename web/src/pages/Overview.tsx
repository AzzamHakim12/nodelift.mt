import { useEffect, useState } from 'react';
import { api, fmtGiB, timeShort, type ImportsInfo, type MigrationJob, type StatusInfo } from '../api';
import { CopyButton, FailedChoices, failedStepOf, JOB_STATUS, useJobAction } from '../jobs';
import { Notice, Pipeline, stepLabel, Tag, useTick } from '../ui';
import { PageHead } from './Wizard';

const isToday = (iso?: string) => !!iso && new Date(iso).toDateString() === new Date().toDateString();
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const newest = (a: MigrationJob, b: MigrationJob) => (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt);

/** Home page: what needs the user first, then what runs, then whether the next batch can start. */
export function Overview({ jobs, loaded, status, ready }: { jobs: MigrationJob[]; loaded: boolean; status: StatusInfo | null; ready: boolean }) {
  useTick(1000);
  const failed = jobs.filter((j) => j.status === 'failed').sort(newest);
  const running = jobs.filter((j) => j.status === 'running');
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
            <div className="sec">
              <section className="sec" aria-labelledby="ov-queued">
                <div className="sec-title"><h2 id="ov-queued">Queued</h2></div>
                {queued.length === 0 ? <p className="muted">Nothing waiting.</p> : (
                  <ul className="list">
                    {queued.map((j, i) => (
                      <li key={j.id} className="row"><a className="job-name" href={`#/jobs/${j.id}`} title={j.vmName}>{j.vmName}</a><span className="small muted">{i === 0 ? 'next' : `#${i + 1}`}</span></li>
                    ))}
                  </ul>
                )}
              </section>
              <section className="sec" aria-labelledby="ov-done">
                <div className="sec-title"><h2 id="ov-done">Done today</h2></div>
                {doneToday.length === 0 ? <p className="muted">No job finished today.</p> : (
                  <ul className="list">
                    {doneToday.map((j) => (
                      <li key={j.id}>
                        <a className="job-name" href={`#/jobs/${j.id}`} title={j.vmName}>{j.vmName}</a>
                        {j.options.dryRun ? <span className="small muted">Dry run passed</span> : (
                          <>
                            {j.result?.instanceName && <div className="copy-row"><code title={j.result.instanceName}>{j.result.instanceName}</code><CopyButton text={j.result.instanceName} label={`instance name of ${j.vmName}`} /></div>}
                            {j.result?.instanceIps?.length ? <div className="copy-row"><code>{j.result.instanceIps.join(', ')}</code><CopyButton text={j.result.instanceIps.join(', ')} label={`IP of ${j.vmName}`} /></div> : <span className="small muted">No IP reported yet</span>}
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </div>
        </>
      )}

      <NextBatch status={status} running={running.length} />
    </>
  );
}

function hostOf(url: string) {
  try { return new URL(url).host; } catch { return url; }
}

function currentText(j: MigrationJob) {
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
          <span className="job-sub">{job.options.dryRun ? 'Dry run' : 'Real run'} · started {timeShort(job.startedAt ?? job.createdAt)}</span>
        </div>
        <Tag tone={JOB_STATUS[job.status].tone}>{JOB_STATUS[job.status].label}</Tag>
      </div>
      <Pipeline job={job} labels />
      {warns.length > 0 && (
        <p className="small" style={{ margin: 0 }}><Tag tone="warn">{plural(warns.length, 'warning', 'warnings')}</Tag> <span className="muted">{warns[warns.length - 1].msg}</span></p>
      )}
    </article>
  );
}

function NextBatch({ status, running }: { status: StatusInfo | null; running: number }) {
  const [imp, setImp] = useState<ImportsInfo | null>(null);
  useEffect(() => { api.get<ImportsInfo>('/api/imports').then(setImp).catch(() => setImp(null)); }, []);
  if (!status) return null;
  const sources = status.connections.sources;
  const vmes = status.connections.vmes ?? [];
  const failing = [...sources.map((s) => s.lastTest), ...vmes.map((v) => v.lastTest), ...status.hvmHosts.map((h) => h.lastTest)].filter((t) => t && !t.ok).length;
  const missing = [!vmes.length && 'a VME Manager'].filter(Boolean);
  return (
    <section className="blue-panel" aria-labelledby="ov-next">
      <div className="blue-head">
        <div>
          <h2 id="ov-next">Before the next batch</h2>
          <p>What is saved on this worker. Run Test on the Connections page to check each one.</p>
        </div>
        {missing.length ? <Tag tone="warn">{`Missing ${missing.join(' and ')}`}</Tag> : failing ? <Tag tone="bad">{`${failing} test${failing === 1 ? '' : 's'} failed`}</Tag> : <Tag tone="ok">Connections saved</Tag>}
      </div>
      <div className="check-cards">
        <div className="check-card">
          <span className="strong">VMware sources</span>
          {sources.length ? sources.map((s) => <span key={s.id} className="host">{s.host}</span>) : <span className="muted small">None saved{status.importLibrary?.items ? `; ${status.importLibrary.items} file(s) in the import library` : ''}</span>}
        </div>
        {vmes.length === 0 && (
          <div className="check-card">
            <span className="strong">VME Manager</span>
            <span className="muted small">Not saved. <a href="#/connections">Add it in Connections</a></span>
          </div>
        )}
        {vmes.map((v) => {
          const nodes = status.hvmHosts.filter((h) => h.vmeId === v.id);
          return (
            <div className="check-card" key={v.id}>
              <span className="strong">{v.name}</span>
              <span className="host">{hostOf(v.url)}</span>
              {v.lastTest && !v.lastTest.ok && <span className="minis"><Tag tone="bad">Last test failed</Tag></span>}
              {nodes.length ? nodes.map((h) => (
                <span key={h.id}><span className="host">{h.host}</span> <span className="minis">
                  {h.lastTest && !h.lastTest.ok ? <Tag tone="bad">Test failed</Tag> : <Tag tone={h.fingerprint ? 'ok' : 'warn'}>{h.fingerprint ? 'Host key pinned' : 'Host key not pinned'}</Tag>}
                </span></span>
              )) : <span className="muted small">No HVM host. Needed for data disks, older Windows and reading VME instances.</span>}
            </div>
          );
        })}
        <div className="check-card">
          <span className="strong">Worker</span>
          <span className="small">Job slots: {running} of {status.maxParallel} in use</span>
          {imp?.freeBytes != null ? <span className="small">Work folder free: {fmtGiB(imp.freeBytes)} <span className="mono muted">{status.workDir}</span></span> : <span className="small muted">Work folder: <span className="mono">{status.workDir}</span></span>}
        </div>
      </div>
    </section>
  );
}
