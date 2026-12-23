import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { MigrationJob, StepId } from './api';

export function Dialog({ title, onClose, children, wide, className }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  // Callers pass a new onClose on every render; the focus setup below must run once, or typing in a later field
  // sends the focus back to the first one.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = [...(ref.current?.querySelectorAll<HTMLElement>('input, select, textarea, button:not(.dialog-close)') ?? [])].find((el) => el.offsetParent !== null);
    (first ?? ref.current)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close.current();
      if (e.key !== 'Tab' || !ref.current) return;
      // Keep Tab inside the dialog.
      const items = [...ref.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea, summary, [tabindex="0"]')].filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const [a, z] = [items[0], items[items.length - 1]];
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); prev?.focus?.(); };
  }, []);
  return (
    <div className="backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`dialog${wide ? ' wide' : ''}${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-label={title} ref={ref} tabIndex={-1}>
        <header className="dialog-head">
          <h2>{title}</h2>
          <button type="button" className="btn quiet small dialog-close" onClick={onClose}>Close</button>
        </header>
        <div className="dialog-body">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, hint, children, className }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={`field ${className ?? ''}`}>
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

/** Native radio inputs styled as a segmented control, so arrow keys work. */
export function Segmented<T extends string>({ label, value, options, onChange, disabled }: {
  label: string;
  value: T;
  options: Array<[T, string]>;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className="segmented" disabled={disabled}>
      <legend className="sr-only">{label}</legend>
      {options.map(([v, text]) => (
        <label key={v} className={value === v ? 'on' : ''}>
          <input type="radio" name={name} value={v} checked={value === v} onChange={() => onChange(v)} />
          <span>{text}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** Radio choices with a line of explanation each; an unavailable choice stays visible with its reason. */
export function ChoiceList<T extends string>({ label, value, options, onChange, help }: {
  label: string;
  help?: ReactNode;
  value: T;
  options: Array<{ value: T; title: string; body: ReactNode; disabledReason?: string }>;
  onChange: (v: T) => void;
}) {
  const name = useId();
  return (
    <fieldset className="choices">
      <legend className={help ? 'with-help' : undefined}><span>{label}</span>{help}</legend>
      {options.map((o) => (
        <label key={o.value} className={`choice${value === o.value ? ' on' : ''}${o.disabledReason ? ' off' : ''}`}>
          <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
          <span className="choice-text">
            <span className="choice-title">{o.title}</span>
            <span className="choice-body">{o.body}</span>
            {o.disabledReason && <span className="choice-off">{o.disabledReason}</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral' | 'live' | 'skipped' | 'plain';

/** Status always as words; the tone only reinforces it. */
export function Tag({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`tag ${tone}`}>{children}</span>;
}

export function Notice({ tone, title, children, role }: { tone: 'warn' | 'bad' | 'ok' | 'info'; title?: string; children?: ReactNode; role?: 'alert' | 'status' }) {
  return (
    <div className={`notice ${tone}`} role={role ?? (tone === 'bad' ? 'alert' : undefined)}>
      {title && <p className="notice-title">{title}</p>}
      {children && <div className="notice-body">{children}</div>}
    </div>
  );
}

export function Checks({ items }: { items: Array<{ ok: boolean; label: string; detail?: string }> }) {
  return (
    <ul className="checks">
      {items.map((c) => (
        <li key={c.label} className={c.ok ? 'ok' : 'bad'}>
          <span className="check-word">{c.ok ? 'OK' : 'Failed'}</span>
          <span><strong>{c.label}</strong>{c.detail ? `: ${c.detail}` : ''}</span>
        </li>
      ))}
    </ul>
  );
}

export function CopyBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy-block">
      <pre>{text}</pre>
      <button type="button" className="btn quiet small" onClick={() => {
        navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {});
      }}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <p className="empty-body">{children}</p>}
      {action}
    </div>
  );
}

export function Loading({ children }: { children: ReactNode }) {
  return <p className="loading" role="status">{children}</p>;
}

/** Space meters turn amber at 70% and red at 90%; progress meters stay in the accent. The number is always printed. */
export function Usage({ used, total, label, progress }: { used: number; total: number; label: string; progress?: boolean }) {
  const pct = total ? Math.min(100, (used / total) * 100) : 0;
  return (
    <span className="usage">
      <span className="usage-text">{label} · {Math.round(pct)}%{progress ? '' : ' used'}</span>
      <span className="usage-bar" aria-hidden="true"><i style={{ width: `${pct}%` }} className={progress ? 'run' : pct >= 90 ? 'high' : pct >= 70 ? 'mid' : ''} /></span>
    </span>
  );
}

export const STEP_ORDER: StepId[] = ['preflight', 'precheck', 'shutdown', 'download', 'convert', 'upload', 'provision', 'cleanup'];

/** Step names follow the transfer mode the job actually used. */
export function stepLabel(id: StepId, job?: MigrationJob): string {
  const t = job?.result?.transfer;
  switch (id) {
    case 'preflight': return 'Preflight';
    case 'precheck': return 'Precheck VirtIO';
    case 'shutdown': return 'Shut down source';
    case 'download': return t === 'hotadd' ? 'Attach disk' : t === 'stream' ? 'Prepare stream' : t === 'mount' ? 'Read mount' : 'Download';
    case 'convert': return t === 'stream' ? 'Stream + convert' : t === 'hotadd' ? 'Read + convert' : 'Convert';
    case 'upload': return job?.options.warm ? 'Empty image' : 'Upload image';
    case 'provision': return 'Provision';
    case 'sync': return 'Sync';
    case 'hvm': {
      if (job?.options.warm) return 'Final sync + start';
      const many = (job?.snapshot?.disks.length ?? 1) > 1;
      const sles = (!!job?.snapshot && /^SLES_?11/i.test(job.snapshot.guestOS) && job.options.slesConvert !== false) || !!job?.result?.legacyBus;
      return many && sles ? 'Data disks + SATA' : many ? 'Write data disks' : sles ? 'SATA + e1000' : 'HVM host';
    }
    case 'agent': return 'VME agent';
    case 'cleanup': return 'Clean up';
  }
}

const STEP_STATUS_WORD: Record<string, string> = {
  pending: 'waiting', running: 'running', done: 'done', skipped: 'skipped', failed: 'failed', warning: 'done with warnings',
};

/**
 * The motif: one segment per step, filled by status. The large form (labels) adds a legend line: where the job is,
 * and the reason on the right when it failed.
 */
export function Pipeline({ job, labels }: { job: MigrationJob; labels?: boolean }) {
  const cur = job.steps.findIndex((s) => s.status === 'running' || s.status === 'failed');
  const at = cur >= 0 ? job.steps[cur] : undefined;
  return (
    <div>
      <ol className={`pipeline${labels ? ' labelled' : ''}`} aria-label="Job steps">
        {job.steps.map((s) => {
          const pct = s.progress !== undefined ? `, ${Math.round(s.progress)} percent` : '';
          return (
            <li key={s.id} className={`seg ${s.status}`} title={`${stepLabel(s.id, job)}: ${STEP_STATUS_WORD[s.status]}`}>
              <span className="seg-bar" aria-hidden="true">
                {s.status === 'running' && <i className={s.progress === undefined ? 'indeterminate' : ''} style={{ width: `${s.progress ?? 0}%` }} />}
              </span>
              <span className="sr-only">{stepLabel(s.id, job)}, {STEP_STATUS_WORD[s.status]}{s.status === 'running' ? pct : ''}</span>
            </li>
          );
        })}
      </ol>
      {labels && (
        <p className="strip-legend">
          <span>
            {at ? <>Step {cur + 1} of {job.steps.length} · <b className={at.status === 'failed' ? 'bad' : 'run'}>{stepLabel(at.id, job)}{at.status === 'running' && at.progress !== undefined ? ` ${Math.round(at.progress)}%` : ''}</b>{at.status === 'running' && at.progress === undefined ? ' · No % for this step' : ''}</>
              : job.status === 'done' ? <>All {job.steps.length} steps finished</> : job.status === 'queued' ? 'Waiting for a free job slot' : <>{job.steps.filter((s) => s.status === 'done').length} of {job.steps.length} steps done</>}
          </span>
          {at?.status === 'failed' ? <span>Failed at this step</span> : at?.detail ? <span>{at.detail}</span> : null}
        </p>
      )}
    </div>
  );
}

export function useTick(ms: number) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}
