import { useState } from 'react';
import { api, type MigrationJob } from './api';
import { Dialog, Notice, stepLabel, type Tone } from './ui';

export const JOB_STATUS: Record<MigrationJob['status'], { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'live' },
  syncing: { label: 'Syncing', tone: 'live' },
  done: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

export const failedStepOf = (job: MigrationJob) => job.steps.find((s) => s.status === 'failed');

/** The server checks again; Resume is offered only where it can work. */
export const canResume = (job: MigrationJob) => {
  const f = failedStepOf(job);
  // A warm job does not resume (the server refuses it); its failure text says what to do instead.
  return job.status === 'failed' && !job.options.warm && !!f && ['upload', 'provision', 'hvm'].includes(f.id);
};

export function useJobAction() {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const act = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name); setErr('');
    try { await fn(); } catch (x) { setErr((x as Error).message); } finally { setBusy(''); }
  };
  return { busy, err, act };
}

/**
 * The choices after a failure, each with what it does. Used on the Overview card and the job page, so the two never
 * disagree about what Resume or Retry will do.
 */
export function FailedChoices({ job }: { job: MigrationJob }) {
  const { busy, err, act } = useJobAction();
  const [powerAsk, setPowerAsk] = useState(false);
  const r = job.result;
  const resume = canResume(job);
  return (
    <div className="choices-list">
      {err && <Notice tone="bad">{err}</Notice>}
      {resume && (
        <div className="choice-row">
          <p><b>Resume from {stepLabel(failedStepOf(job)!.id, job)}</b>Continues with the converted files{r?.instanceId ? ` and instance #${r.instanceId}` : ''}, without reading the source VM again. Fix the cause first.</p>
          <button type="button" className="btn small primary" disabled={!!busy} onClick={() => act('resume', () => api.post(`/api/jobs/${job.id}/resume`))}>{busy === 'resume' ? 'Resuming...' : 'Resume'}</button>
        </div>
      )}
      {r?.sourcePoweredOff && (
        <div className="choice-row">
          <p><b>Power on the source VM</b>Rolls back: the VM runs in VMware again.{r.instanceId ? ' Asks first, because the instance in VME has the same address.' : ''}</p>
          <button type="button" className="btn small" disabled={!!busy} onClick={() => (r.instanceId ? setPowerAsk(true) : act('power', () => api.post(`/api/jobs/${job.id}/power-on-source`)))}>
            {busy === 'power' ? 'Powering on...' : 'Power on source VM'}
          </button>
        </div>
      )}
      <div className="choice-row">
        <p><b>Retry the whole job</b>Starts again from the first step{r?.instanceId ? ' and creates a second instance in VME' : ''}.</p>
        <button type="button" className="btn small" disabled={!!busy} onClick={() => act('retry', () => api.post(`/api/jobs/${job.id}/retry`))}>{busy === 'retry' ? 'Starting...' : 'Retry'}</button>
      </div>
      {powerAsk && (
        <PowerOnDialog job={job} onClose={() => setPowerAsk(false)}
          onConfirm={(flags) => { setPowerAsk(false); void act('power', () => api.post(`/api/jobs/${job.id}/power-on-source`, flags)); }} />
      )}
    </div>
  );
}

/** Rollback once a copy exists in VME: the two share an IP, and a domain controller must never run twice. */
export function PowerOnDialog({ job, onClose, onConfirm }: { job: MigrationJob; onClose: () => void; onConfirm: (f: { ipConflict: boolean; dcCopyGone: boolean }) => void }) {
  const [ip, setIp] = useState(false);
  const [dc, setDc] = useState(false);
  const isDc = !!job.result?.roles?.dc;
  const ready = ip && (!isDc || dc);
  return (
    <Dialog title={`Power on ${job.vmName} in VMware?`} onClose={onClose}>
      <p>Instance #{job.result?.instanceId} ({job.result?.instanceName}) exists in VME with the same IP address{job.result?.network?.length ? ` (${job.result.network.map((n) => n.ipv4.map((a) => a.address).join(', ')).join('; ')})` : ''}. With both running, the network sees two machines with one address.</p>
      <label className="check consent"><input type="checkbox" checked={ip} onChange={(e) => setIp(e.target.checked)} /> The instance in VME is stopped or deleted</label>
      {isDc && (
        <>
          <Notice tone="bad" title="Domain controller">If the copy in VME ever ran and replicated, starting the source again causes a USN rollback in Active Directory. Delete the VME instance first; do not just stop it.</Notice>
          <label className="check consent"><input type="checkbox" checked={dc} onChange={(e) => setDc(e.target.checked)} /> The VME copy is deleted, or it never started</label>
        </>
      )}
      {job.result?.sourceNicsDisconnected && <p className="small muted">The source VM's NICs are connected again before it starts.</p>}
      <div className="actions">
        <button type="button" className="btn" onClick={onClose}>Keep it off</button>
        <button type="button" className="btn primary" disabled={!ready} onClick={() => onConfirm({ ipConflict: ip, dcCopyGone: dc })}>Power on source VM</button>
      </div>
    </Dialog>
  );
}

export function CopyButton({ text, label, caption }: { text: string; label: string; caption?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'refused'>('idle');
  return (
    <button type="button" className="copy" aria-label={caption ? undefined : `Copy ${label}`} onClick={() => {
      (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('no clipboard')))
        .then(() => setState('copied'), () => setState('refused'))
        .finally(() => setTimeout(() => setState('idle'), 1600));
    }}>{state === 'copied' ? 'Copied' : state === 'refused' ? 'Select and copy' : caption ?? 'Copy'}</button>
  );
}
