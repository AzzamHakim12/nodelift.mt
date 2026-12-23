import { useCallback, useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { api, loadPref, savePref, type MigrationJob, type StatusInfo, type ToolkitRun } from './api';
import { HelpDialog, openHelp, useHelpRequests, type HelpTopic } from './help';
import { Connections } from './pages/Connections';
import { Jobs } from './pages/Jobs';
import { Storage } from './pages/Storage';
import { Imports } from './pages/Imports';
import { Toolkit } from './pages/Toolkit';
import { Wizard } from './pages/Wizard';
import { SystemPage } from './pages/System';
import { WorkerPage } from './pages/Worker';
import { Field, Notice } from './ui';

export type Route = 'migrate' | 'jobs' | 'import' | 'toolkit' | 'connections' | 'storage' | 'worker' | 'system';

const PRODUCT = 'Nodelift Migration Tools';

const NAV: Array<{ route: Route; label: string }> = [
  { route: 'migrate', label: 'New migration' },
  { route: 'jobs', label: 'Jobs' },
  { route: 'import', label: 'Import files' },
  { route: 'toolkit', label: 'Toolkit' },
  { route: 'connections', label: 'Connections' },
  { route: 'storage', label: 'Storage' },
  { route: 'worker', label: 'Worker' },
  { route: 'system', label: 'System' },
];

const routeFromHash = (): Route => {
  const r = window.location.hash.replace(/^#\/?/, '').split('/')[0] as Route;
  return NAV.some((n) => n.route === r) ? r : 'migrate';
};

export const go = (r: Route, sub?: string) => { window.location.hash = `/${r}${sub ? '/' + sub : ''}`; };

type Theme = 'system' | 'light' | 'dark';

function applyTheme(t: Theme) {
  if (t === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
}

interface Session { authenticated: boolean; authEnabled: boolean; version?: string; mock?: boolean }

/**
 * The wordmark: Azzam's logo, then the version so it is always visible. The rail is always ink, so it gets the
 * light letters; on paper (login) the letters follow the theme, ink on light paper and light on dark paper.
 */
function Wordmark({ version, demo, as: Tag = 'span', onPaper }: { version?: string; demo?: boolean; as?: 'span' | 'h1'; onPaper?: boolean }) {
  return (
    <Tag className={`wordmark${onPaper ? ' on-paper' : ''}`}>
      {onPaper ? (
        <>
          <img className="wordmark-logo for-light" src="/nodelift-wordmark-dark.svg" alt={PRODUCT} />
          <img className="wordmark-logo for-dark" src="/nodelift-wordmark-light.svg" alt="" aria-hidden="true" />
        </>
      ) : (
        <img className="wordmark-logo" src="/nodelift-wordmark-light.svg" alt={PRODUCT} />
      )}
      <span className="wordmark-ver">Migration Tools{version !== undefined ? ` · v${version || 'dev'}${demo ? ' · demo' : ''}` : ''}</span>
    </Tag>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [sessionErr, setSessionErr] = useState('');

  const refreshSession = useCallback(() => {
    setSessionErr('');
    api.get<Session>('/api/session').then(setSession).catch((e) => setSessionErr(e.message));
  }, []);

  useEffect(() => {
    applyTheme((loadPref('vmm-theme') as Theme) ?? 'system');
    refreshSession();
    const onUnauth = () => setSession((s) => (s ? { ...s, authenticated: false } : s));
    window.addEventListener('vmm-unauthorized', onUnauth);
    return () => window.removeEventListener('vmm-unauthorized', onUnauth);
  }, [refreshSession]);

  if (sessionErr) {
    return (
      <main className="login">
        <div className="login-box">
          <Wordmark as="h1" onPaper />
          <Notice tone="bad" title="Cannot reach the server">{sessionErr}</Notice>
          <button className="btn primary" onClick={refreshSession}>Try again</button>
        </div>
      </main>
    );
  }
  if (!session) return <main className="login"><p className="loading" role="status">Connecting to the server...</p></main>;
  if (!session.authenticated) return <Login session={session} onDone={refreshSession} />;
  return <Shell authEnabled={session.authEnabled} onLogout={refreshSession} />;
}

function Login({ session, onDone }: { session: Session; onDone: () => void }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <main className="login">
      <form
        className="login-box"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr('');
          try { await api.post('/api/login', { password: pw }); onDone(); }
          catch (x) { setErr((x as Error).message); }
          finally { setBusy(false); }
        }}
      >
        <Wordmark as="h1" version={session.version} demo={session.mock} onPaper />
        <p className="muted">Cold migration of VMs from VMware vSphere to HPE VM Essentials.</p>
        <Field label="Admin password">
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus required autoComplete="current-password" />
        </Field>
        {err && <p className="error-text" role="alert">{err}</p>}
        <button className="btn primary block" disabled={busy}>{busy ? 'Checking...' : 'Sign in'}</button>
        <p className="credit">Tool idea by hfzhakim</p>
      </form>
    </main>
  );
}

function Shell({ authEnabled, onLogout }: { authEnabled: boolean; onLogout: () => void }) {
  const [route, setRoute] = useState<Route>(routeFromHash);
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [jobs, setJobs] = useState<MigrationJob[]>([]);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [online, setOnline] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [help, setHelp] = useState<HelpTopic | null>(null);
  const [runs, setRuns] = useState<ToolkitRun[]>([]);
  const [theme, setTheme] = useState<Theme>(() => (loadPref('vmm-theme') as Theme) ?? 'system');

  useHelpRequests((t) => { setMenuOpen(false); setHelp(t); });

  const loadStatus = useCallback(() => { api.get<StatusInfo>('/api/status').then(setStatus).catch(() => {}); }, []);
  const loadJobs = useCallback(() => {
    api.get<MigrationJob[]>('/api/jobs').then((j) => { setJobs(j); setJobsLoaded(true); }).catch(() => {});
  }, []);

  useEffect(() => {
    const onHash = () => { setRoute(routeFromHash()); setMenuOpen(false); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    loadStatus();
    loadJobs();
    const socket = io({ path: '/socket.io', withCredentials: true });
    socket.on('connect', () => { setOnline(true); loadJobs(); loadStatus(); });
    socket.on('disconnect', () => setOnline(false));
    socket.on('connect_error', () => setOnline(false));
    socket.on('job', (job: MigrationJob) => {
      setJobs((list) => {
        const i = list.findIndex((j) => j.id === job.id);
        if (i === -1) return [job, ...list];
        const next = list.slice();
        next[i] = job;
        return next;
      });
    });
    socket.on('job-removed', (id: string) => setJobs((list) => list.filter((j) => j.id !== id)));
    socket.on('toolkit-run', (run: ToolkitRun) => setRuns((list) => {
      const i = list.findIndex((r) => r.id === run.id);
      if (i === -1) return [run, ...list];
      const next = list.slice();
      next[i] = run;
      return next;
    }));
    socket.on('toolkit-runs-removed', (ids: string[]) => setRuns((list) => list.filter((r) => !ids.includes(r.id))));
    api.get<ToolkitRun[]>('/api/toolkit/runs').then(setRuns).catch(() => {});
    return () => { socket.disconnect(); };
  }, [loadStatus, loadJobs]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen]);

  const active = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  const failed = jobs.filter((j) => j.status === 'failed').length;
  const ready = (!!status?.connections.sources.length || !!status?.importLibrary?.items) && !!status?.connections.vme;

  const changeTheme = (t: Theme) => { setTheme(t); savePref('vmm-theme', t); applyTheme(t); };

  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <header className="mobilebar">
        <Wordmark version={status?.version ?? ''} demo={status?.mock} />
        <div className="mobilebar-actions">
          <button type="button" className="btn quiet small on-rail" onClick={() => openHelp()}>
            <span className="help-glyph" aria-hidden="true">?</span> Guide
          </button>
          <button type="button" className="btn quiet small on-rail" aria-expanded={menuOpen} aria-controls="rail" onClick={() => setMenuOpen((o) => !o)}>
            {menuOpen ? 'Close' : 'Menu'}
          </button>
        </div>
      </header>

      <nav id="rail" className={`rail${menuOpen ? ' open' : ''}`} aria-label="Main navigation">
        <div className="rail-head">
          <Wordmark version={status?.version ?? ''} demo={status?.mock} />
        </div>
        <ul className="rail-nav">
          {NAV.map((n) => (
            <li key={n.route}>
              <a href={`#/${n.route}`} aria-current={route === n.route ? 'page' : undefined}>
                <span>{n.label}</span>
                {n.route === 'jobs' && active > 0 && <span className="rail-count">{active} running</span>}
                {n.route === 'jobs' && active === 0 && failed > 0 && <span className="rail-count bad">{failed} failed</span>}
              </a>
            </li>
          ))}
        </ul>
        <div className="rail-help">
          <button type="button" className="rail-guide" onClick={() => openHelp()}>
            <span className="help-glyph" aria-hidden="true">?</span>
            <span>Guide</span>
          </button>
        </div>
        <div className="rail-foot">
          <label className="rail-theme">
            <span>Theme</span>
            <select value={theme} onChange={(e) => changeTheme(e.target.value as Theme)}>
              <option value="system">Match system</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          {authEnabled && (
            <button className="btn quiet small on-rail" onClick={async () => { await api.post('/api/logout').catch(() => {}); onLogout(); }}>Sign out</button>
          )}
          <p className="credit">Tool idea by hfzhakim</p>
        </div>
      </nav>
      {menuOpen && <div className="rail-scrim" onClick={() => setMenuOpen(false)} aria-hidden="true" />}

      <main className="main" id="main" tabIndex={-1}>
        {status?.version && status.version !== __APP_VERSION__ && (
          <Notice tone="info" title={`Nodelift was updated to ${status.version}`} role="status">
            This page still runs {__APP_VERSION__}. <button type="button" className="btn small" onClick={() => window.location.reload()}>Reload the page</button>
            {' '}Jobs keep running; nothing is lost.
          </Notice>
        )}
        {!online && (
          <Notice tone="bad" title="Lost connection to the server">
            Progress on this page has stopped updating. Check the service on the worker with <code>systemctl status vme-migrator</code>. The page reconnects by itself.
          </Notice>
        )}
        {status && !ready && route === 'migrate' && (
          <Notice tone="info" title="Connections are incomplete">
            Add a source (vCenter or ESXi on the <a href="#/connections">Connections</a> page, or a file on the <a href="#/import">Import files</a> page) and the VME Manager on the Connections page.
          </Notice>
        )}
        {/* Kept mounted so a dry run's selection is still there when the user comes back to run it for real. */}
        <div hidden={route !== 'migrate'} className="route-keep"><Wizard status={status} ready={ready} /></div>
        {route === 'jobs' && <Jobs jobs={jobs} loaded={jobsLoaded} status={status} />}
        {route === 'import' && <Imports onChanged={loadStatus} />}
        {route === 'toolkit' && <Toolkit status={status} runs={runs} jobs={jobs} />}
        {route === 'connections' && <Connections status={status} onSaved={loadStatus} />}
        {route === 'storage' && <Storage status={status} onChanged={loadStatus} />}
        {route === 'worker' && <WorkerPage onChanged={loadStatus} />}
        {route === 'system' && <SystemPage onChanged={loadStatus} />}
      </main>

      {help && <HelpDialog topic={help} onTopic={setHelp} onClose={() => setHelp(null)} version={status?.version ?? ''} demo={!!status?.mock} />}
    </div>
  );
}
