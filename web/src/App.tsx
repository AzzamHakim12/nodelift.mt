import { useCallback, useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { api, loadPref, savePref, type MigrationJob, type StatusInfo, type ToolkitRun } from './api';
import { HelpDialog, openHelp, useHelpRequests, type HelpTopic } from './help';
import { Connections, failingTests } from './pages/Connections';
import { Inventory } from './pages/Inventory';
import { Jobs } from './pages/Jobs';
import { Overview } from './pages/Overview';
import { Storage } from './pages/Storage';
import { Imports } from './pages/Imports';
import { Toolkit } from './pages/Toolkit';
import { Wizard } from './pages/Wizard';
import { SystemPage } from './pages/System';
import { WorkerPage } from './pages/Worker';
import { Field, Notice } from './ui';

export type Route = 'overview' | 'inventory' | 'migrate' | 'jobs' | 'import' | 'toolkit' | 'connections' | 'storage' | 'worker' | 'system';

const PRODUCT = 'Nodelift Migration Tools';

const NAV_GROUPS: Array<{ label: string; items: Array<{ route: Route; label: string }> }> = [
  { label: 'Migrate', items: [{ route: 'overview', label: 'Overview' }, { route: 'migrate', label: 'New migration' }, { route: 'jobs', label: 'Jobs' }, { route: 'inventory', label: 'Inventory' }] },
  { label: 'Get ready', items: [{ route: 'toolkit', label: 'Toolkit' }, { route: 'import', label: 'Import files' }, { route: 'connections', label: 'Connections' }] },
  { label: 'Appliance', items: [{ route: 'storage', label: 'Storage' }, { route: 'worker', label: 'Worker' }, { route: 'system', label: 'System' }] },
];
const NAV = NAV_GROUPS.flatMap((g) => g.items);

const routeFromHash = (): Route => {
  const r = window.location.hash.replace(/^#\/?/, '').split('/')[0] as Route;
  return NAV.some((n) => n.route === r) ? r : 'overview';
};

export const go = (r: Route, sub?: string) => { window.location.hash = `/${r}${sub ? '/' + sub : ''}`; };

/** Fixed reconnect interval of the live connection (DESIGN.md: "Reconnecting in 5 s"). */
const RETRY_MS = 5000;

type Theme = 'system' | 'light' | 'dark';

function applyTheme(t: Theme) {
  if (t === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
}

interface Session { authenticated: boolean; authEnabled: boolean; version?: string; mock?: boolean }

/** Text wordmark (DESIGN.md: no logo until one is designed), with the version always in view. */
function Wordmark({ version, demo, as: Tag = 'span' }: { version?: string; demo?: boolean; as?: 'span' | 'h1' }) {
  return (
    <Tag className="brand" aria-label={`${PRODUCT}${version ? `, version ${version}` : ''}`}>
      <span className="brand-name" aria-hidden="true">Nodelift</span>
      <span className="brand-sub" aria-hidden="true">Migration Tools{version !== undefined ? <> <span className="brand-ver">{version || 'dev'}{demo ? ' demo' : ''}</span></> : null}</span>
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
          <Wordmark as="h1" />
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
        <Wordmark as="h1" version={session.version} demo={session.mock} />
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
  const [lostAt, setLostAt] = useState<Date | null>(null);
  // Next reconnect attempt, for the countdown in the banner; null while an attempt is running.
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [tick, setTick] = useState(() => Date.now());
  const [menuOpen, setMenuOpen] = useState(false);
  const [help, setHelp] = useState<HelpTopic | null>(null);
  const [runs, setRuns] = useState<ToolkitRun[]>([]);
  const [theme, setTheme] = useState<Theme>(() => (loadPref('vmm-theme') as Theme) ?? 'system');
  const socketRef = useRef<Socket | null>(null);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const railRef = useRef<HTMLElement>(null);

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
    // A fixed retry interval, so the banner can count down to the next attempt.
    const socket = io({ path: '/socket.io', withCredentials: true, reconnectionDelay: RETRY_MS, reconnectionDelayMax: RETRY_MS, randomizationFactor: 0 });
    socketRef.current = socket;
    const lost = () => { setOnline((was) => { if (was) setLostAt(new Date()); return false; }); setRetryAt(Date.now() + RETRY_MS); };
    socket.io.on('reconnect_attempt', () => setRetryAt(null));
    socket.io.on('reconnect_error', () => setRetryAt(Date.now() + RETRY_MS));
    socket.on('connect', () => { setOnline(true); setLostAt(null); setRetryAt(null); loadJobs(); loadStatus(); });
    socket.on('disconnect', lost);
    socket.on('connect_error', lost);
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
    return () => { socket.disconnect(); socketRef.current = null; };
  }, [loadStatus, loadJobs]);

  useEffect(() => {
    if (online) return;
    const t = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [online]);

  // Phone menu: the rail opens as a sheet; Escape closes it and the focus goes back to the Menu button.
  useEffect(() => {
    if (!menuOpen) return;
    railRef.current?.querySelector<HTMLElement>('a[aria-current="page"], a')?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); menuBtn.current?.focus(); };
  }, [menuOpen]);

  const open = jobs.filter((j) => j.status === 'running' || j.status === 'queued' || j.status === 'syncing').length;
  const failed = jobs.filter((j) => j.status === 'failed').length;
  // A saved VME Manager is the target, and it can also be read as a source, so it is enough to start.
  const ready = !!status?.connections.vmes?.length;
  const failing = failingTests(status);

  const changeTheme = (t: Theme) => { setTheme(t); savePref('vmm-theme', t); applyTheme(t); };

  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <header className="mobilebar">
        <Wordmark version={status?.version ?? ''} demo={status?.mock} />
        <div className="mobilebar-actions">
          <button type="button" ref={menuBtn} className="btn small" aria-expanded={menuOpen} aria-controls="rail" onClick={() => setMenuOpen((o) => !o)}>
            {menuOpen ? 'Close' : 'Menu'}
          </button>
        </div>
      </header>

      <nav id="rail" ref={railRef} className={`rail${menuOpen ? ' open' : ''}`} aria-label="Main navigation">
        <Wordmark version={status?.version ?? ''} demo={status?.mock} />
        <div className="nav">
          {NAV_GROUPS.map((g) => (
            <div className="nav-group" key={g.label}>
              <p>{g.label}</p>
              <ul>
                {g.items.map((n) => (
                  <li key={n.route}>
                    <a className="nav-item" href={`#/${n.route}`} aria-current={route === n.route ? 'page' : undefined}>
                      <span className="label">{n.label}</span>
                      {n.route === 'overview' && failed > 0 && <span className="count danger" aria-label={`${failed} failed ${failed === 1 ? 'job needs' : 'jobs need'} action`}>{failed}</span>}
                      {n.route === 'jobs' && open > 0 && <span className="count plain" aria-label={`${open} open ${open === 1 ? 'job' : 'jobs'}`}>{open}</span>}
                      {n.route === 'connections' && failing > 0 && <span className="count danger" aria-label={`${failing} ${failing === 1 ? 'connection test' : 'connection tests'} failed`}>{failing}</span>}
                    </a>
                  </li>
                ))}
                {g.label === 'Appliance' && (
                  <li>
                    <button type="button" className="nav-item" aria-haspopup="dialog" onClick={() => { setMenuOpen(false); openHelp(); }}>
                      <span className="label">Guide</span>
                    </button>
                  </li>
                )}
              </ul>
            </div>
          ))}
        </div>
        <div className="rail-foot">
          {authEnabled && (
            <div className="user">
              <span className="initials" aria-hidden="true">AD</span>
              <span className="user-name">admin</span>
              <button type="button" className="btn-text" onClick={async () => { await api.post('/api/logout').catch(() => {}); onLogout(); }}>Sign out</button>
            </div>
          )}
          <label className="rail-theme">
            <span>Theme</span>
            <select value={theme} onChange={(e) => changeTheme(e.target.value as Theme)}>
              <option value="system">Match system</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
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
          <div className="notice warn" role="alert">
            <p className="notice-title">Connection to the worker lost{lostAt ? ` at ${lostAt.toLocaleTimeString('en-GB')}` : ''}</p>
            <div className="notice-body">
              Showing the last state.{' '}
              {/* The countdown changes every second, so screen readers get the fixed interval instead. */}
              <span aria-hidden="true" className="countdown">{retryAt === null ? 'Reconnecting...' : `Reconnecting in ${Math.max(0, Math.ceil((retryAt - tick) / 1000))} s.`}</span>
              <span className="sr-only">The page tries again every {RETRY_MS / 1000} seconds.</span>
              {' '}Jobs keep running on the worker. If it does not come back, check the service with <code>systemctl status vme-migrator</code>.
              {' '}<button type="button" className="btn small" onClick={() => { setRetryAt(null); socketRef.current?.connect(); }}>Reconnect now</button>
            </div>
          </div>
        )}
        {status && !ready && route === 'migrate' && (
          <Notice tone="info" title="Connections are incomplete">
            Add the VME Manager on the <a href="#/connections">Connections</a> page. VMs come from a vCenter or ESXi host saved there, a file on the <a href="#/import">Import files</a> page, or another VME Manager.
          </Notice>
        )}
        {route === 'overview' && <Overview jobs={jobs} loaded={jobsLoaded} status={status} ready={ready} />}
        {/* Kept mounted so a dry run's selection is still there when the user comes back to run it for real. */}
        <div hidden={route !== 'migrate'} className="route-keep"><Wizard status={status} ready={ready} /></div>
        {route === 'inventory' && <Inventory status={status} jobs={jobs} />}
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
