import { useCallback, useEffect, useRef, useState } from 'react';
import { api, fmtGiB, timeShort } from '../api';
import { Dialog, Empty, Field, Loading, Notice, Tag } from '../ui';
import { PageHead } from './Wizard';

interface BundleInfo { version: string; current: string; builtAt: string; changes: string[]; signedBy: string; sizeBytes: number; direction: 'newer' | 'same' | 'older' }
interface UpdateStatus { state: 'idle' | 'starting' | 'running' | 'done' | 'failed' | 'rolled-back'; mode?: 'install' | 'rollback'; step?: string; from?: string; to?: string; startedAt?: string; updatedAt?: string; message?: string }
interface HistoryEntry { at: string; mode: 'install' | 'rollback'; from: string; to: string; result: string; message?: string }
interface BackupEntry { id: string; version: string; createdAt: string; sizeBytes: number }
interface CertInfo { subject: string; issuer: string; validFrom: string; validTo: string; fingerprint: string; names: string; selfSigned: boolean }
interface TlsInfo { enabled: boolean; listening: { https: boolean; httpsPort: number; httpPort: number; reason?: string }; cert: CertInfo | null }
interface SystemInfo { version: string; node: string; keys: string[]; pending: BundleInfo | null; status: UpdateStatus; history: HistoryEntry[]; backups: BackupEntry[]; jobsRunning: boolean }

const STEPS: Record<'install' | 'rollback', Array<[string, string]>> = {
  install: [['verify', 'Verify'], ['backup', 'Back up'], ['stop', 'Stop service'], ['install', 'Copy files'], ['start', 'Start'], ['check', 'Check']],
  rollback: [['backup', 'Back up'], ['stop', 'Stop service'], ['restore', 'Restore'], ['start', 'Start'], ['check', 'Check']],
};
const RESULT: Record<string, { tone: 'ok' | 'bad' | 'warn'; word: string }> = {
  done: { tone: 'ok', word: 'Done' }, failed: { tone: 'bad', word: 'Failed' }, 'rolled-back': { tone: 'warn', word: 'Rolled back' },
};
const busyState = (s?: UpdateStatus) => s?.state === 'starting' || s?.state === 'running';
const fmtSize = (b: number) => (b >= 1024 ** 3 ? fmtGiB(b) : `${Math.max(1, Math.round(b / 1024 ** 2))} MB`);
/** Changelog lines mark file names and commands with backticks; show those as code. */
const withCode = (t: string) => t.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));

export function SystemPage({ onChanged }: { onChanged: () => void }) {
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [err, setErr] = useState('');
  const [offline, setOffline] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'install' } | { kind: 'rollback'; backup: BackupEntry } | null>(null);
  const loadedVersion = useRef('');

  const load = useCallback(() => {
    api.get<SystemInfo>('/api/system').then((s) => {
      setInfo(s); setErr(''); setOffline(false);
      loadedVersion.current ||= s.version;
    }).catch((e: Error & { status?: number }) => {
      // While the update restarts the service, requests fail for a minute; keep the last state on screen.
      if (info && busyState(info.status)) setOffline(true);
      else setErr(e.message);
    });
  }, [info]);

  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!busyState(info?.status) && !offline) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [info?.status, offline, load]);

  const upload = async () => {
    if (!file) return;
    setBusy('upload'); setMsg(null);
    try {
      const b = await api.upload<BundleInfo>('/api/system/update/upload', file);
      setMsg({ ok: true, text: `Version ${b.version} checked: the signature and checksum match.` });
      setFile(null); setInputKey((k) => k + 1);
      load();
    } catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
    finally { setBusy(''); }
  };
  const discard = async () => {
    setBusy('discard'); setMsg(null);
    try { await api.del('/api/system/update/pending'); load(); }
    catch (x) { setMsg({ ok: false, text: (x as Error).message }); }
    finally { setBusy(''); }
  };

  const st = info?.status;
  const running = busyState(st);
  const newVersionLive = !!info && !!loadedVersion.current && info.version !== loadedVersion.current;
  const pending = info?.pending;

  return (
    <>
      <PageHead title="System" lead="The version running here, updates from a signed bundle, and the backups of earlier versions." />
      {err && <Notice tone="bad" title="Could not load the system status">{err}</Notice>}
      {!info && !err && <Loading>Reading the system status...</Loading>}

      {info && (
        <div className="cols">
          <section className="panel" aria-labelledby="sys-version">
            <h2 className="panel-title" id="sys-version">This version</h2>
            <p className="bundle-version">{info.version || 'dev'}</p>
            <dl className="job-facts">
              <dt>Node.js</dt><dd className="mono">{info.node}</dd>
              <dt>Release keys</dt>
              <dd>{info.keys.length ? <span className="mono">{info.keys.join(', ')}</span> : 'None installed'}</dd>
            </dl>
            {!info.keys.length && (
              <Notice tone="warn" title="Updates cannot be installed yet">
                No release key is installed, so no bundle can be trusted. Copy the public key to <code>/etc/vme-migrator/release-keys/</code> on this machine.
              </Notice>
            )}
          </section>

          <section className="panel" aria-labelledby="sys-update">
            <h2 className="panel-title" id="sys-update">Update</h2>
            {newVersionLive && !running && (
              <Notice tone="ok" title={`Version ${info.version} is running`}>
                This page still shows the previous interface. <button type="button" className="btn small" onClick={() => window.location.reload()}>Reload the page</button>
              </Notice>
            )}
            {running && st && <Progress status={st} offline={offline} />}
            {!running && st && (st.state === 'failed' || st.state === 'rolled-back') && (
              <Notice tone={st.state === 'failed' ? 'bad' : 'warn'} title={st.state === 'failed' ? `The ${st.mode ?? 'update'} failed` : 'The update was rolled back'}>
                {st.message}
              </Notice>
            )}
            {!running && !pending && (
              <>
                <p className="small">Upload a Nodelift update bundle (<code>.nlu</code>). It is checked first: only bundles signed with an installed release key are accepted. Nothing changes until you install it.</p>
                <div className="kit-upload">
                  <Field label="Update bundle">
                    <input key={inputKey} type="file" accept=".nlu" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setMsg(null); }} />
                  </Field>
                  <div className="actions">
                    <button type="button" className="btn primary small" disabled={!file || !!busy || !info.keys.length} onClick={upload}>
                      {busy === 'upload' ? 'Uploading and checking...' : 'Upload and check'}
                    </button>
                  </div>
                </div>
              </>
            )}
            {msg && <Notice tone={msg.ok ? 'ok' : 'bad'} role="status">{msg.text}</Notice>}
            {!running && pending && (
              <div className="bundle">
                <p className="bundle-head">
                  <span className="bundle-version">Version {pending.version}</span>
                  <span className="muted small">now {pending.current || 'dev'}, {fmtSize(pending.sizeBytes)}, built {timeShort(pending.builtAt)}, signed with <span className="mono">{pending.signedBy}</span></span>
                </p>
                {pending.direction === 'older' && <Notice tone="warn">This version is older than the one running. Installing it goes back to {pending.version}; data stays, but newer settings may be ignored.</Notice>}
                {pending.direction === 'same' && <Notice tone="info">This is the version already running. Installing it again replaces the app files with the bundle's.</Notice>}
                {pending.changes.length > 0 && (
                  <ul className="bundle-changes small" tabIndex={0} aria-label="Changes in this version">{pending.changes.map((c, i) => <li key={i}>{withCode(c)}</li>)}</ul>
                )}
                {info.jobsRunning && <Notice tone="warn">Jobs are running or queued. Install after they finish: the service restarts during the update.</Notice>}
                <div className="actions">
                  <button type="button" className="btn small" disabled={!!busy} onClick={discard}>{busy === 'discard' ? 'Removing...' : 'Discard'}</button>
                  <button type="button" className="btn primary small" disabled={!!busy || info.jobsRunning} onClick={() => setConfirm({ kind: 'install' })}>Install version {pending.version}</button>
                </div>
              </div>
            )}
          </section>

          <CertPanel />
          <SettingsFilePanel jobsRunning={info.jobsRunning} onChanged={onChanged} />

          <section className="panel span-all" aria-labelledby="sys-history">
            <h2 className="panel-title" id="sys-history">Updates on this machine</h2>
            {info.history.length === 0
              ? <Empty title="No updates yet">Updates installed from this page or the appliance console appear here.</Empty>
              : (
                <div className="table-wrap">
                  <table className="grid">
                    <thead><tr><th>When</th><th>Change</th><th>Result</th><th>Note</th></tr></thead>
                    <tbody>
                      {info.history.map((h, i) => (
                        <tr key={i}>
                          <td>{timeShort(h.at)}</td>
                          <td className="mono">{h.from} {h.mode === 'rollback' ? 'back to' : 'to'} {h.to}</td>
                          <td><Tag tone={RESULT[h.result]?.tone ?? 'warn'}>{RESULT[h.result]?.word ?? h.result}</Tag></td>
                          <td className="small">{h.message}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </section>

          <section className="panel span-all" aria-labelledby="sys-backups">
            <h2 className="panel-title" id="sys-backups">Earlier versions</h2>
            <p className="muted small">Each update saves the version it replaces; the three newest are kept. Restoring one replaces the app files and restarts the service. Jobs, connections and settings are not touched.</p>
            {info.backups.length === 0
              ? <Empty title="No backups yet">The first update made from this page or the console creates one.</Empty>
              : (
                <div className="table-wrap">
                  <table className="grid">
                    <thead><tr><th>Version</th><th>Saved</th><th>Size</th><th><span className="sr-only">Action</span></th></tr></thead>
                    <tbody>
                      {info.backups.map((b) => (
                        <tr key={b.id}>
                          <td className="mono">{b.version}</td>
                          <td>{timeShort(b.createdAt)}</td>
                          <td>{fmtSize(b.sizeBytes)}</td>
                          <td className="row-actions">
                            <button type="button" className="btn small" disabled={running || info.jobsRunning} onClick={() => setConfirm({ kind: 'rollback', backup: b })}>Restore {b.version}</button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </section>
        </div>
      )}

      {confirm && info && (
        <PasswordConfirm
          title={confirm.kind === 'install' ? `Install version ${pending?.version}?` : `Restore version ${confirm.backup.version}?`}
          action={confirm.kind === 'install' ? 'Install update' : 'Restore'}
          onClose={() => setConfirm(null)}
          onConfirm={async (password) => {
            if (confirm.kind === 'install') await api.post('/api/system/update/install', { password });
            else await api.post('/api/system/rollback', { password, backup: confirm.backup.id });
            setConfirm(null); setMsg(null);
            load(); onChanged();
          }}
        >
          <p>
            {confirm.kind === 'install'
              ? <>Version {info.version} is saved first, then replaced by {pending?.version}.</>
              : <>Version {info.version} is saved first, then replaced by the backup of {confirm.backup.version}.</>}
            {' '}The service restarts, so this page and the API stop answering for about a minute. If the new version does not start, the saved one comes back by itself.
          </p>
        </PasswordConfirm>
      )}
    </>
  );
}

/** The address of the web interface and its certificate. */
function CertPanel() {
  const [tls, setTls] = useState<TlsInfo | null>(null);
  const [err, setErr] = useState('');
  const [cert, setCert] = useState<File | null>(null);
  const [key, setKey] = useState<File | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [ask, setAsk] = useState<'install' | 'renew' | null>(null);

  const load = useCallback(() => { api.get<TlsInfo>('/api/system/tls').then((t) => { setTls(t); setErr(''); }).catch((e: Error) => setErr(e.message)); }, []);
  useEffect(load, [load]);

  // Errors stay in the password dialog (wrong password, bad PEM); only success closes it.
  const install = async (password: string) => {
    if (!cert || !key) return;
    setBusy('install'); setMsg(null);
    try {
      await api.post('/api/system/tls', { cert: await cert.text(), key: await key.text(), password });
      setAsk(null);
      setMsg({ ok: true, text: 'Certificate installed. New connections use it now: reload the page to see it in the browser.' });
      setCert(null); setKey(null); setInputKey((k) => k + 1); load();
    } finally { setBusy(''); }
  };
  const renew = async (password: string) => {
    setBusy('renew'); setMsg(null);
    try {
      await api.post('/api/system/tls/self-signed', { password });
      setAsk(null);
      setMsg({ ok: true, text: 'A new self-signed certificate is in use. The browser asks to accept it again after a reload.' });
      load();
    } finally { setBusy(''); }
  };

  const port = tls?.listening.httpsPort ?? 443;
  const address = `https://${window.location.hostname}${port === 443 ? '' : `:${port}`}`;
  return (
    <section className="panel span-all" aria-labelledby="sys-tls">
      <h2 className="panel-title" id="sys-tls">Web address and certificate</h2>
      {err && <Notice tone="bad" title="Could not read the certificate">{err}</Notice>}
      {!tls && !err && <Loading>Reading the certificate...</Loading>}
      {tls && !tls.enabled && (
        <Notice tone="info" title="This worker uses plain HTTP">
          Passwords typed here cross the network unencrypted. To switch to HTTPS, add <code>VMM_TLS=1</code> to <code>/etc/vme-migrator.env</code> and
          run <code>systemctl restart vme-migrator</code>. The address becomes <code>https://{window.location.hostname}</code>; the old one redirects to it.
        </Notice>
      )}
      {tls?.enabled && !tls.listening.https && (
        <Notice tone="warn" title="HTTPS did not start">
          {tls.listening.reason ?? `Port ${port} could not be used.`} Until this is fixed the web interface runs on plain HTTP port {tls.listening.httpPort}; the
          server log has the detail (<code>journalctl -u vme-migrator</code>).
        </Notice>
      )}
      {tls?.enabled && tls.listening.https && tls.cert && (
        <>
          <dl className="job-facts">
            <dt>Address</dt><dd className="mono">{address}</dd>
            <dt>Certificate</dt><dd>{tls.cert.subject} {tls.cert.selfSigned && <Tag tone="plain">self-signed</Tag>}</dd>
            {!tls.cert.selfSigned && <><dt>Issued by</dt><dd>{tls.cert.issuer}</dd></>}
            <dt>Names</dt><dd className="mono">{tls.cert.names}</dd>
            <dt>Valid until</dt><dd>{new Date(tls.cert.validTo).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</dd>
            <dt>SHA-256</dt><dd className="mono small">{tls.cert.fingerprint}</dd>
          </dl>
          {tls.cert.selfSigned && <p className="small muted">Browsers warn about a self-signed certificate once per address. Install one from your own CA to remove the warning.</p>}
          <div className="cert-upload">
            <Field label="Certificate (PEM, chain allowed)">
              <input key={`c${inputKey}`} type="file" accept=".pem,.crt,.cer" onChange={(e) => { setCert(e.target.files?.[0] ?? null); setMsg(null); }} />
            </Field>
            <Field label="Private key (PEM, no passphrase)">
              <input key={`k${inputKey}`} type="file" accept=".pem,.key" onChange={(e) => { setKey(e.target.files?.[0] ?? null); setMsg(null); }} />
            </Field>
            <div className="actions">
              <button type="button" className="btn primary small" disabled={!cert || !key || !!busy} onClick={() => setAsk('install')}>Install certificate</button>
              <button type="button" className="btn small" disabled={!!busy} onClick={() => setAsk('renew')}>New self-signed certificate</button>
            </div>
          </div>
        </>
      )}
      {msg && <Notice tone={msg.ok ? 'ok' : 'bad'} role="status">{msg.text}</Notice>}
      {ask && (
        <PasswordConfirm
          title={ask === 'install' ? 'Install this certificate?' : 'Make a new self-signed certificate?'}
          action={ask === 'install' ? 'Install certificate' : 'Make certificate'}
          onClose={() => setAsk(null)}
          onConfirm={ask === 'install' ? install : renew}
        >
          <p>
            {ask === 'install'
              ? <>The worker checks that the key belongs to <span className="mono">{cert?.name}</span> and that it has not expired, then serves it to every new connection.</>
              : <>The current certificate is replaced. Browsers that accepted it warn once more after a reload.</>}
          </p>
        </PasswordConfirm>
      )}
    </section>
  );
}

/**
 * One file with the connections, guest accounts, HVM hosts and settings, for moving to a new worker or keeping a
 * backup. The saved passwords are inside, so the file gets its own password and the admin password is asked again.
 */
function SettingsFilePanel({ jobsRunning, onChanged }: { jobsRunning: boolean; onChanged: () => void }) {
  const [mode, setMode] = useState<'export' | 'import' | null>(null);
  const [filePw, setFilePw] = useState('');
  const [filePw2, setFilePw2] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const open = (m: 'export' | 'import') => { setMode(m); setConfirming(false); setFilePw(''); setFilePw2(''); setFile(null); setMsg(null); };
  const mismatch = mode === 'export' && filePw2.length > 0 && filePw !== filePw2;
  const ready = mode === 'export' ? filePw.length >= 10 && filePw === filePw2 : !!file && filePw.length > 0;

  const doExport = async (password: string) => {
    const { blob, name } = await api.download('/api/system/settings/export', { password, filePassword: filePw });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setMode(null);
    setMsg({ ok: true, text: `Saved as ${name}. Keep the file password apart from the file: together they open every saved password.` });
  };
  const doImport = async (password: string) => {
    if (!file) return;
    const r = await api.post<{ sources: number; vme: boolean; vmes?: number; guestAccounts: number; hvmHosts: number; from: { version: string; host: string }; exported: string }>(
      '/api/system/settings/import', { password, filePassword: filePw, file: await file.text() });
    setMode(null);
    setMsg({ ok: true, text: `Imported from ${r.from.host} (version ${r.from.version}, ${timeShort(r.exported)}): ${r.sources} vCenter or ESXi connection${r.sources === 1 ? '' : 's'}, ${r.vmes ? `${r.vmes} VME Manager${r.vmes === 1 ? '' : 's'}` : r.vme ? 'the VME connection' : 'no VME connection'}, ${r.guestAccounts} guest account${r.guestAccounts === 1 ? '' : 's'}, ${r.hvmHosts} HVM host${r.hvmHosts === 1 ? '' : 's'}. Run Test in Connections, then Detect on the Worker page.` });
    onChanged();
  };

  return (
    <section className="panel span-all" aria-labelledby="sys-settings">
      <h2 className="panel-title" id="sys-settings">Settings file</h2>
      <p className="small">
        Connections, guest accounts, HVM hosts, pinned certificates and host keys, datastore read settings and job limits, in one file encrypted with a
        password you choose. Use it to move to a new worker or to keep a backup. Jobs, the work folder, kit versions, the web certificate and the admin
        password stay on each worker.
      </p>
      <div className="actions">
        <button type="button" className="btn small" onClick={() => open('export')}>Export settings</button>
        <button type="button" className="btn small" disabled={jobsRunning} onClick={() => open('import')}>Import settings</button>
      </div>
      {jobsRunning && <p className="small muted">Import is possible once no job runs or waits.</p>}
      {msg && <Notice tone={msg.ok ? 'ok' : 'bad'} role="status">{msg.text}</Notice>}

      {mode && !confirming && (
        <Dialog title={mode === 'export' ? 'Export settings' : 'Import settings'} onClose={() => setMode(null)}>
          {mode === 'export' ? (
            <>
              <Field label="File password" hint="At least 10 characters. Needed to import the file; it cannot be recovered.">
                <input type="password" value={filePw} onChange={(e) => setFilePw(e.target.value)} autoComplete="new-password" autoFocus />
              </Field>
              <Field label="File password again">
                <input type="password" value={filePw2} onChange={(e) => setFilePw2(e.target.value)} autoComplete="new-password" aria-invalid={mismatch} />
              </Field>
              {mismatch && <p className="small" role="alert">The two passwords differ.</p>}
            </>
          ) : (
            <>
              <Notice tone="warn" title="This replaces what is saved here">
                The connections, guest accounts, HVM hosts, pins and settings on this worker are replaced by those in the file.
              </Notice>
              <Field label="Settings file (.nlsettings)">
                <input type="file" accept=".nlsettings" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              </Field>
              <Field label="File password">
                <input type="password" value={filePw} onChange={(e) => setFilePw(e.target.value)} autoComplete="off" />
              </Field>
            </>
          )}
          <div className="actions">
            <button type="button" className="btn" onClick={() => setMode(null)}>Cancel</button>
            <button type="button" className="btn primary" disabled={!ready} onClick={() => setConfirming(true)}>Continue</button>
          </div>
        </Dialog>
      )}
      {mode && confirming && (
        <PasswordConfirm
          title={mode === 'export' ? 'Export settings?' : `Import ${file?.name}?`}
          action={mode === 'export' ? 'Export' : 'Import'}
          danger={mode === 'import'}
          onClose={() => setConfirming(false)}
          onConfirm={mode === 'export' ? doExport : doImport}
        >
          <p>{mode === 'export'
            ? 'The file holds every saved password and token, encrypted with the file password.'
            : 'The connections, guest accounts, HVM hosts, pins and settings on this worker are replaced by those in the file.'}</p>
        </PasswordConfirm>
      )}
    </section>
  );
}

function Progress({ status, offline }: { status: UpdateStatus; offline: boolean }) {
  const steps = STEPS[status.mode ?? 'install'];
  const at = steps.findIndex(([id]) => id === status.step);
  return (
    <div className="update-progress" role="status" aria-live="polite">
      <p className="small"><strong>{status.mode === 'rollback' ? 'Restoring' : 'Updating'} {status.from} to {status.to}</strong>{status.message ? `: ${status.message}` : ''}</p>
      <ol className="pipeline labelled" aria-label="Update steps">
        {steps.map(([id, label], i) => {
          const s = i < at ? 'done' : i === at ? 'running' : 'pending';
          return (
            <li key={id} className={`seg ${s}`}>
              <span className="seg-bar" aria-hidden="true">{s === 'running' && <i style={{ width: '50%' }} />}</span>
              <span className="seg-label">{label}<span className="sr-only">: {s === 'pending' ? 'waiting' : s}</span></span>
            </li>
          );
        })}
      </ol>
      {offline && <p className="muted small">The service is restarting. This page reconnects by itself.</p>}
    </div>
  );
}

/** Asks for the admin password again before a risky action; the server checks it. */
export function PasswordConfirm({ title, action, danger, children, onClose, onConfirm }: {
  title: string; action: string; danger?: boolean; children: React.ReactNode; onClose: () => void; onConfirm: (password: string) => Promise<void>;
}) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true); setErr('');
        try { await onConfirm(pw); } catch (x) { setErr((x as Error).message); setPw(''); } finally { setBusy(false); }
      }}>
        {children}
        <Field label="Admin password" hint="The password you sign in with. Three wrong answers lock this for 5 minutes.">
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" autoFocus required />
        </Field>
        {err && <Notice tone="bad" role="alert">{err}</Notice>}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy || !pw}>{busy ? 'Checking...' : action}</button>
        </div>
      </form>
    </Dialog>
  );
}
