import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { instanceNameFor, instanceNameProblem } from './naming.js';
import { Server as IoServer } from 'socket.io';
import { config } from './config.js';
import { QemuImgConverter, type Converter } from './convert.js';
import { Engine } from './engine.js';
import { MockConverter, MockHvmHost, MockSource, MockVme, mockWarmIo } from './mock.js';
import { realWarmIo } from './warmio.js';
import { RealHvmHost, type HvmHostApi } from './hvm.js';
import { agentRuns, guestAfter, guestBefore, listRuns, precheckAt, removeRuns, setToolkitEmitter, slesConvert, slesSwitchAll } from './toolkit.js';
import { agentScript } from './agent.js';
import * as update from './update.js';
import { activate, activeLabels, activeVersion, addUpload, kitUploadLimit, listVersions, removeVersion, uploadDir, type KitKind } from './kit.js';
import { createPrecheck, kitStatus } from './precheck.js';
import { jobsToCsv } from './report.js';
import { DEFAULT_SMB_OPTIONS, mountSmb, normalizeShare, smbFstabLine, validateSmb, type SmbShare } from './smb.js';
import * as store from './store.js';
import { EsxiSource, type SourceApi } from './source.js';
import { RealVCenter } from './vcenter.js';
import { RealVme, type VmeApi } from './vme.js';
import { biosUuidCandidates, detectTools, hypervisor } from './worker.js';
import { certInfo, loadCert, makeSelfSigned, setOwnCert, writeListenState } from './tls.js';
import { changedCerts, setPinStore, trustNewCert } from './http.js';
import { DEFAULT_NFS_OPTIONS, DEFAULT_WORK_NFS_OPTIONS, SYSTEM_DIR, fsStats, fstabLine, mountInfo, mountNfs, testAccess, testWorkDir, unmountNfs, validateAccess } from './datastores.js';
import { DEFAULT_ENGINE_SETTINGS, DEFAULT_SYNC_MINUTES, jobActive, SYNC_MINUTES } from './types.js';
import { crossOrigin, limitKey } from './guard.js';
import { openSettings, sealSettings, type SettingsFile } from './settingsfile.js';
import {
  appendChunk, cancelUpload, checkSpec, CHUNK_MAX, deleteUploaded, FileSource, FILES_SOURCE_ID, findItem, finishUpload, freeBytes, importShareProblem,
  importsDir, listUploads, mountShare, normalizeImportShare, remountShares, scan, startUpload, unmountShare,
} from './imports.js';
import type { DatastoreAccess, EngineSettings, GuestAccount, HvmHost, JobOptions, MigrationJob, SourceConnection, TargetSpec, VmDetail, VmeConnection, WorkerRef } from './types.js';
import { isVmeSourceId, vmeIdOfSource, VME_SOURCE_PREFIX, VmeSource } from './vmesource.js';

const APP_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../package.json'), 'utf8')).version as string; } catch { return ''; }
})();

if (!config.mock && !config.adminPassword && !config.adminPasswordHash) {
  console.error('VMM_ADMIN_PASSWORD_HASH (or VMM_ADMIN_PASSWORD) is required outside demo mode: this tool stores vCenter and VME credentials.');
  process.exit(1);
}

store.initStore();

// API clients are cached per connection and rebuilt when a connection changes.

const sourceClients = new Map<string, SourceApi>();
const vmeClients = new Map<string, VmeApi>();
const mockVmes = new Map<string, MockVme>();

if (config.mock && !store.listSources().length) {
  store.setSource({ id: 'vc', kind: 'vcenter', host: 'vcenter.demo.local', username: 'administrator@vsphere.local', password: 'demo', allowSelfSigned: true });
}
if (config.mock && !store.listVmes().length) {
  store.setVme({ id: store.FIRST_VME_ID, name: 'VME DC', url: 'https://vme-manager.demo.local', authMode: 'token', token: 'demo', allowSelfSigned: true });
}

function makeSource(c: SourceConnection): SourceApi {
  if (config.mock) return new MockSource(c);
  return c.kind === 'esxi' ? new EsxiSource(c) : new RealVCenter(c);
}

const fileSource = new FileSource();

function source(id: string): SourceApi {
  if (id === FILES_SOURCE_ID) return fileSource;
  // A VME Manager read as a source; built per call, so a changed connection or HVM host is used at once.
  if (isVmeSourceId(id)) {
    const vmeId = vmeIdOfSource(id);
    const c = store.getVme(vmeId);
    if (!c) throw new Error('This VME Manager is not saved any more. Pick another source.');
    return new VmeSource(vmeId, c.name ?? c.url, vme(vmeId), store.hvmHosts.forVme(vmeId).map(hvmApi));
  }
  let s = sourceClients.get(id);
  if (!s) {
    const c = store.getSource(id);
    if (!c) throw new Error('Source connection not found. It may have been removed.');
    s = makeSource(c);
    sourceClients.set(id, s);
  }
  return s;
}

const hvmApi = (h: HvmHost): HvmHostApi => (config.mock ? new MockHvmHost(h) : new RealHvmHost(h));

const firstVcenter = () => store.listSources().find((s) => s.kind === 'vcenter') ?? store.listSources()[0];

/** API client for one saved VME Manager; without an id, the first one. */
function vme(id?: string): VmeApi {
  const c = store.getVme(id);
  if (!c) throw new Error(id ? 'This VME Manager is not saved any more. Pick another one under Connections.' : 'The VME Manager connection is not set up');
  const key = c.id ?? store.FIRST_VME_ID;
  if (config.mock) {
    let m = mockVmes.get(key);
    if (!m) { m = new MockVme(500 + mockVmes.size * 10_000); mockVmes.set(key, m); }
    return m;
  }
  let v = vmeClients.get(key);
  if (!v) { v = new RealVme(c); vmeClients.set(key, v); }
  return v;
}

/** The ?vme= query parameter of the VME option and Toolkit endpoints. */
const vmeParam = (req: Request) => (typeof req.query.vme === 'string' && req.query.vme ? req.query.vme : undefined);

const converter: Converter = config.mock ? new MockConverter() : new QemuImgConverter(config.qemuImg);
const precheck = createPrecheck();


const authEnabled = !!(config.adminPassword || config.adminPasswordHash);

function passwordMatches(pw: string) {
  if (config.adminPasswordHash) {
    const m = /^scrypt:(\d+):(\d+):(\d+):([0-9a-f]+):([0-9a-f]+)$/.exec(config.adminPasswordHash);
    if (!m) return false;
    const want = Buffer.from(m[5], 'hex');
    const got = crypto.scryptSync(pw, Buffer.from(m[4], 'hex'), want.length, { N: +m[1], r: +m[2], p: +m[3], maxmem: 256 * 1024 * 1024 });
    return crypto.timingSafeEqual(got, want);
  }
  // Digests of equal length, so the comparison time does not tell the password length.
  const digest = (x: string) => crypto.createHash('sha256').update(x).digest();
  return crypto.timingSafeEqual(digest(pw), digest(config.adminPassword));
}
const sessions = new Map<string, number>();
const SESSION_MS = 12 * 3600_000;

function readCookie(header: string | undefined, name: string) {
  return header?.split(';').map((c) => c.trim().split('=')).find(([k]) => k === name)?.[1];
}

// Over HTTPS the cookie has its own name: browsers refuse a plain-HTTP cookie that would replace a Secure one with the
// same name, which left the login page looping after switching a worker between HTTPS and HTTP (lab, 0.9.10).
const COOKIE_HTTP = 'vmm_session';
const COOKIE_HTTPS = '__Host-vmm_session';

function validToken(token: string | undefined) {
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp || exp < Date.now()) { sessions.delete(token); return false; }
  return true;
}

function validSession(cookieHeader: string | undefined) {
  if (!authEnabled) return true;
  return [readCookie(cookieHeader, COOKIE_HTTPS), readCookie(cookieHeader, COOKIE_HTTP)].some(validToken);
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (validSession(req.headers.cookie)) return next();
  res.status(401).json({ error: 'Not signed in' });
}


setPinStore(store.tlsPins);

const app = express();
app.disable('x-powered-by');
const io = new IoServer({ path: '/socket.io' });

// The UI loads only its own files; inline styles come from React style attributes.
const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "connect-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'"].join('; ');
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Requests that change something must come from this server's own pages (review 2026-11-29, finding 11).
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const why = crossOrigin(req.headers as Record<string, string>);
  if (!why) return next();
  console.warn(`[origin] refused ${req.method} ${req.path}: ${why}`);
  res.status(403).json({ error: 'Refused: the request did not come from this server\'s own pages.' });
});

io.use((socket, next) => {
  const why = crossOrigin(socket.handshake.headers as Record<string, string>);
  if (why) { console.warn(`[origin] refused live updates: ${why}`); return next(new Error('unauthorized')); }
  if (validSession(socket.handshake.headers.cookie)) return next();
  next(new Error('unauthorized'));
});

const engine = new Engine({ source, sources: store.listSources, vme, converter, precheck, hvm: (vmeId) => store.hvmHosts.forVme(vmeId).map(hvmApi), warmIo: config.mock ? mockWarmIo : realWarmIo, emit: (job) => io.emit('job', job) });
setToolkitEmitter((r) => io.emit('toolkit-run', r));
void engine.recoverLeases();
void remountShares();

app.use(express.json({ limit: '1mb' }));

type Handler = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: Handler) => (req: Request, res: Response) => {
  fn(req, res).then(
    (out) => { if (!res.headersSent) res.json(out ?? { ok: true }); },
    (e: Error) => { if (!res.headersSent) res.status(400).json({ error: e.message }); },
  );
};

// Wrong passwords per client address: after LOGIN_LIMIT failures within LOGIN_WINDOW_MS, every login from that address
// is refused until the window has passed since the last failure.
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60_000;
const loginFails = new Map<string, { count: number; last: number }>();
const LOGIN_TRACKED_MAX = 10_000;
const clientAddr = (req: Request) => (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
function noteLoginFail(key: string) {
  const now = Date.now();
  if (loginFails.size >= LOGIN_TRACKED_MAX) {
    for (const [k, v] of loginFails) if (now - v.last > LOGIN_WINDOW_MS) loginFails.delete(k);
    // Still full: drop the oldest entries (a Map keeps insertion order).
    for (const k of loginFails.keys()) { if (loginFails.size < LOGIN_TRACKED_MAX) break; loginFails.delete(k); }
  }
  const n = (loginFails.get(key)?.count ?? 0) + 1;
  loginFails.delete(key);
  loginFails.set(key, { count: n, last: now });
  return n;
}
const cookieFor = (req: Request, value: string, maxAge: number) =>
  `${req.secure ? COOKIE_HTTPS : COOKIE_HTTP}=${value}; HttpOnly; SameSite=Strict; Path=/${req.secure ? '; Secure' : ''}; Max-Age=${maxAge}`;

app.post('/api/login', h(async (req, res) => {
  const addr = limitKey(clientAddr(req));
  const f = loginFails.get(addr);
  if (f && Date.now() - f.last > LOGIN_WINDOW_MS) loginFails.delete(addr);
  const blocked = loginFails.get(addr);
  if (blocked && blocked.count >= LOGIN_LIMIT) {
    const mins = Math.ceil((LOGIN_WINDOW_MS - (Date.now() - blocked.last)) / 60_000);
    console.warn(`[login] refused from ${addr}: ${blocked.count} wrong passwords, locked for ${mins} more min`);
    res.status(429).json({ error: `Too many wrong passwords from this address. Try again in ${mins} min.` });
    return;
  }
  const pw = String(req.body?.password ?? '');
  const ok = !authEnabled || passwordMatches(pw);
  if (!ok) {
    const n = noteLoginFail(addr);
    console.warn(`[login] wrong password from ${addr} (${n} of ${LOGIN_LIMIT})`);
    await new Promise((r) => setTimeout(r, 1000));
    res.status(401).json({ error: 'Wrong password' });
    return;
  }
  loginFails.delete(addr);
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + SESSION_MS);
  res.setHeader('Set-Cookie', cookieFor(req, token, SESSION_MS / 1000));
  return { ok: true };
}));

app.post('/api/logout', (req, res) => {
  for (const name of [COOKIE_HTTPS, COOKIE_HTTP]) { const t = readCookie(req.headers.cookie, name); if (t) sessions.delete(t); }
  res.setHeader('Set-Cookie', req.secure ? [cookieFor(req, '', 0), `${COOKIE_HTTP}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`] : cookieFor(req, '', 0));
  res.json({ ok: true });
});

app.get('/api/session', (req, res) => {
  res.json({ authenticated: validSession(req.headers.cookie), authEnabled, version: APP_VERSION, mock: config.mock });
});

app.use('/api', requireAuth);

app.get('/api/status', h(async () => {
  let qemu = '';
  try { qemu = await converter.check(); } catch (e) { qemu = `ERROR: ${(e as Error).message}`; }
  const conns = store.publicConnections();
  return {
    mock: config.mock,
    version: APP_VERSION,
    qemuImg: qemu,
    tools: await detectTools(),
    precheck: process.env.VMM_PRECHECK_CMD ? 'command' : 'not-integrated',
    workDir: store.getWorkDir(),
    maxParallel: config.maxParallelJobs,
    workers: store.worker.all(),
    tempDiskDatastore: store.worker.tempDiskDatastore(),
    leases: store.leases.all(),
    guestAccounts: store.guestAccounts.public(),
    hvmHosts: store.hvmHosts.public(),
    precheckKit: { files: kitStatus() },
    importLibrary: { items: libraryCount() },
    connections: conns,
  };
}));

app.put('/api/sources/:id', h(async (req) => {
  const b = req.body as Partial<SourceConnection>;
  const id = req.params.id === 'new' ? crypto.randomUUID().slice(0, 6) : req.params.id;
  const prev = store.getSource(id);
  const conn: SourceConnection = {
    id,
    kind: b.kind === 'esxi' ? 'esxi' : 'vcenter',
    host: String(b.host ?? '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, ''),
    username: String(b.username ?? '').trim(),
    password: b.password || '',
    allowSelfSigned: !!b.allowSelfSigned,
    hostAlias: b.hostAlias ? String(b.hostAlias).trim() : undefined,
  };
  // A saved password is reused only for the same host: it is never sent to a host someone just typed in.
  if (!conn.password && prev) {
    if (prev.host.toLowerCase() !== conn.host.toLowerCase()) throw new Error('The host changed: enter the password again.');
    conn.password = prev.password;
  }
  if (!conn.host || !conn.username || !conn.password) throw new Error('Host, username and password are required');
  const dup = store.listSources().find((s) => s.id !== id && s.host.toLowerCase() === conn.host.toLowerCase());
  if (dup) throw new Error(`${conn.host} is already registered.`);
  const msg = await makeSource(conn).test();
  store.setSource(conn);
  store.connTests.set(`source:${id}`, true, msg);
  sourceClients.delete(id);
  return { ok: true, id, message: msg };
}));

app.post('/api/sources/:id/test', h(async (req) => {
  const c = store.getSource(req.params.id);
  if (!c) throw new Error('Source connection not found.');
  try {
    const msg = await makeSource(c).test();
    store.connTests.set(`source:${c.id}`, true, msg);
    return { ok: true, message: msg };
  } catch (e) {
    store.connTests.set(`source:${c.id}`, false, (e as Error).message);
    throw e;
  }
}));

app.delete('/api/sources/:id', h(async (req) => {
  const id = req.params.id;
  if (store.jobs.all().some((j) => (j.sourceId ?? 'vc') === id && jobActive(j))) throw new Error('Jobs from this connection are still running.');
  if (store.leases.all().some((l) => l.sourceId === id)) throw new Error('Disks are still attached to the worker through this connection. Detach them on the Worker page first.');
  store.removeSource(id);
  sourceClients.delete(id);
}));

/** Test and save one VME Manager. A saved token or password is reused only for the same Manager URL. */
async function saveVme(id: string, b: Partial<VmeConnection>) {
  const prev = store.getVme(id);
  const conn: VmeConnection = {
    id,
    name: String(b.name ?? prev?.name ?? '').trim(),
    url: String(b.url ?? '').trim().replace(/\/+$/, ''),
    authMode: b.authMode === 'password' ? 'password' : 'token',
    token: b.token || undefined,
    username: b.username ? String(b.username).trim() : undefined,
    password: b.password || undefined,
    allowSelfSigned: !!b.allowSelfSigned,
  };
  const sameUrl = !!prev && prev.url.replace(/\/+$/, '').toLowerCase() === conn.url.toLowerCase();
  if (conn.authMode === 'token' && !conn.token) {
    if (prev?.token && !sameUrl) throw new Error('The VME Manager URL changed: enter the token again.');
    conn.token = sameUrl ? prev?.token : undefined;
  }
  if (conn.authMode === 'password' && !conn.password) {
    if (prev?.password && !sameUrl) throw new Error('The VME Manager URL changed: enter the password again.');
    conn.password = sameUrl ? prev?.password : undefined;
  }
  if (!/^https:\/\/[^/\s]+/.test(conn.url)) throw new Error('The VME Manager URL must start with https://');
  if (conn.authMode === 'token' && !conn.token) throw new Error('The token is required');
  if (conn.authMode === 'password' && (!conn.username || !conn.password)) throw new Error('Username and password are required');
  if (conn.name && conn.name.length > 60) throw new Error('Keep the name under 60 characters.');
  const dup = store.listVmes().find((v) => v.id !== id && v.url.replace(/\/+$/, '').toLowerCase() === conn.url.toLowerCase());
  if (dup) throw new Error(`${conn.url} is already saved as "${dup.name}".`);
  const named = store.listVmes().find((v) => v.id !== id && conn.name && (v.name ?? '').toLowerCase() === conn.name.toLowerCase());
  if (named) throw new Error(`Another VME Manager is already called "${conn.name}". Pick another name.`);
  const msg = config.mock ? await new MockVme().test() : await new RealVme(conn).test();
  store.setVme(conn);
  store.connTests.set(`vme:${id}`, true, msg);
  vmeClients.delete(id);
  mockVmes.delete(id);
  return { ok: true, id, message: msg };
}

app.put('/api/vmes/:id', h(async (req) => {
  const id = req.params.id === 'new' ? crypto.randomUUID().slice(0, 6) : req.params.id;
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error('Invalid VME connection id.');
  if (req.params.id !== 'new' && !store.getVme(id)) throw new Error('VME connection not found.');
  return saveVme(id, req.body as Partial<VmeConnection>);
}));

// 0.9.14 and earlier: the one VME connection; now the first saved one (or a new first one).
app.put('/api/connections/vme', h(async (req) => saveVme(store.getVme()?.id ?? store.FIRST_VME_ID, req.body as Partial<VmeConnection>)));

app.post('/api/vmes/:id/test', h(async (req) => {
  const c = store.getVme(req.params.id);
  if (!c) throw new Error('VME connection not found.');
  try {
    const msg = await vme(c.id).test();
    store.connTests.set(`vme:${c.id}`, true, msg);
    return { ok: true, message: msg };
  } catch (e) {
    store.connTests.set(`vme:${c.id}`, false, (e as Error).message);
    throw e;
  }
}));

app.delete('/api/vmes/:id', h(async (req) => {
  const id = req.params.id;
  if (!store.getVme(id)) throw new Error('VME connection not found.');
  const first = store.defaultVmeId();
  const uses = (j: MigrationJob) => (j.target.vmeId ?? first) === id || j.sourceId === `${VME_SOURCE_PREFIX}${id}`;
  if (store.jobs.all().some((j) => uses(j) && jobActive(j))) throw new Error('Jobs for this VME Manager are still running or queued.');
  const nodes = store.hvmHosts.forVme(id);
  if (nodes.length) throw new Error(`Remove its HVM hosts first (${nodes.map((x) => x.host).join(', ')}), or edit them to belong to another VME Manager.`);
  store.removeVme(id);
  vmeClients.delete(id);
  mockVmes.delete(id);
}));

app.get('/api/sources/:id/vms', h(async (req) => source(req.params.id).listVms()));
app.get('/api/sources/:id/vms/:vmId', h(async (req) => source(req.params.id).getVm(req.params.vmId)));

// ---- Import library: OVA, OVF and VMDK files as a source without vCenter ----------------------------------------

function libraryCount() {
  try { return scan().filter((r) => !r.item.problem).length; } catch { return 0; }
}

app.get('/api/imports', h(async () => {
  let free: number | null = null;
  try { free = config.mock ? 300 * 1024 ** 3 : freeBytes(); } catch { free = null; }
  return {
    dir: importsDir(), freeBytes: free, chunkMax: CHUNK_MAX,
    items: scan().map((r) => r.item),
    uploads: listUploads(),
    shares: store.imports.publicShares().map((x) => ({ ...x, mounted: config.mock || mountInfo(x.mountPath).mounted })),
  };
}));

app.post('/api/imports/uploads', h(async (req) => startUpload(String(req.body?.name ?? ''), Number(req.body?.size))));

// One piece of an upload, sent as the raw request body at the offset the server reported.
app.put('/api/imports/uploads/:id', (req, res) => {
  const length = Number(req.headers['content-length']);
  appendChunk(req.params.id, Number(req.query.offset), req, length).then((m) => res.json(m), (e: Error & { status?: number; received?: number }) => {
    if (!res.headersSent) res.status(e.status ?? 400).json({ error: e.message, received: e.received });
    req.resume();
  });
});

app.post('/api/imports/uploads/:id/finish', h(async (req) => {
  const item = finishUpload(req.params.id);
  console.log(`[import] upload finished: ${item?.file ?? req.params.id}`);
  return { item };
}));
app.delete('/api/imports/uploads/:id', h(async (req) => { cancelUpload(req.params.id); return { ok: true }; }));

app.delete('/api/imports/items/:id', h(async (req) => {
  if (store.jobs.all().some((j) => j.sourceId === FILES_SOURCE_ID && j.vmId === req.params.id && jobActive(j))) {
    throw new Error('A job is migrating this file. Delete it after the job ends.');
  }
  deleteUploaded(req.params.id);
  console.log(`[import] deleted ${req.params.id}`);
  return { ok: true };
}));

app.put('/api/imports/items/:id/spec', h(async (req) => {
  const r = findItem(req.params.id);
  if (r.item.kind !== 'vmdk') throw new Error('Only a lone VMDK takes VM settings; an OVA or OVF carries its own.');
  store.imports.setSpec(r.item.id, checkSpec(req.body ?? {}));
  return findItem(req.params.id).item;
}));

app.put('/api/imports/shares/:id', h(async (req) => {
  const id = req.params.id === 'new' ? `s${crypto.randomBytes(4).toString('hex')}` : req.params.id;
  const old = req.params.id === 'new' ? undefined : store.imports.share(id);
  if (req.params.id !== 'new' && !old) throw new Error('Import share not found.');
  const x = normalizeImportShare(req.body ?? {}, id);
  // An empty password field keeps the saved one, but only for the same share address.
  if (x.kind === 'smb' && !x.password && old?.kind === 'smb' && old.source === x.source) x.password = old.password;
  const why = importShareProblem(x);
  if (why) throw new Error(why);
  if (x.kind === 'smb' && !x.password) throw new Error('The password is required.');
  if (old && mountInfo(old.mountPath).mounted && !config.mock) {
    const u = await unmountShare(old);
    if (!u.ok) throw new Error(u.message);
  }
  store.imports.setShare(x);
  const m = await mountShare(x);
  console.log(`[import] share ${x.name} (${x.kind} ${x.source}): ${m.message}`);
  return { id, ...m };
}));

app.post('/api/imports/shares/:id/mount', h(async (req) => {
  const x = store.imports.share(req.params.id);
  if (!x) throw new Error('Import share not found.');
  return mountShare(x);
}));

app.delete('/api/imports/shares/:id', h(async (req) => {
  const x = store.imports.share(req.params.id);
  if (!x) throw new Error('Import share not found.');
  if (store.jobs.all().some((j) => j.sourceId === FILES_SOURCE_ID && jobActive(j) && j.snapshot?.disks.some((d) => d.datastore === x.name))) {
    throw new Error('A job is reading from this share. Remove it after the job ends.');
  }
  const u = await unmountShare(x);
  if (!u.ok) throw new Error(u.message);
  store.imports.removeShare(x.id);
  return { ok: true };
}));

// Transfer plan per VM for the wizard: what is possible and what "auto" would pick.
app.post('/api/sources/:id/plan', h(async (req) => {
  const ids = (req.body?.vmIds ?? []) as string[];
  const options = { ...(req.body?.options ?? {}) } as JobOptions;
  const out = [];
  for (const id of ids.slice(0, 50)) {
    try {
      const vm = await source(req.params.id).getVm(id);
      out.push(await engine.plan(req.params.id, vm, options));
    } catch (e) {
      out.push({ vmId: id, error: (e as Error).message });
    }
  }
  return out;
}));

// Worker VM: find it in every source by BIOS UUID.
app.get('/api/worker', h(async () => {
  const tools = await detectTools();
  const rows = [];
  for (const c of store.listSources()) {
    const w = store.worker.get(c.id);
    if (!w) { rows.push({ sourceId: c.id, endpoint: c.host, kind: c.kind, found: false }); continue; }
    try {
      const info = await source(c.id).workerOps().workerInfo(w.moref);
      // Independent disks are what this tool attaches (HotAdd and temp disks); one without a lease was left behind.
      const known = new Set(store.leases.all().map((l) => l.fileName));
      const orphans = info.disks.filter((d) => d.diskMode?.startsWith('independent') && !known.has(d.fileName))
        .map((d) => ({ fileName: d.fileName, capacityBytes: d.capacityBytes, diskMode: d.diskMode, unit: `${d.controllerKey}:${d.unitNumber}` }));
      rows.push({ sourceId: c.id, endpoint: c.host, kind: c.kind, found: true, moref: w.moref, ...info, freeSlots: info.freeSlots.length, orphans });
    } catch (e) {
      rows.push({ sourceId: c.id, endpoint: c.host, kind: c.kind, found: true, moref: w.moref, name: w.name, error: (e as Error).message });
    }
  }
  return { uuids: biosUuidCandidates(), hypervisor: hypervisor(), tools, sources: rows, tempDiskDatastore: store.worker.tempDiskDatastore(), leases: store.leases.all() };
}));

app.post('/api/worker/detect', h(async () => {
  const uuids = biosUuidCandidates();
  if (!uuids.length) throw new Error('Cannot read the worker BIOS UUID (/sys/class/dmi/id). The server must run as root on a VMware VM.');
  const found: WorkerRef[] = [];
  const errors: Record<string, string> = {};
  for (const c of store.listSources()) {
    try {
      const r = await source(c.id).workerOps().findVmByBiosUuid(uuids);
      if (r) found.push({ sourceId: c.id, moref: r.moref, name: r.name });
    } catch (e) { errors[c.id] = (e as Error).message; }
  }
  store.worker.setAll(found);
  return { found, errors };
}));

app.put('/api/worker/tempdisk', h(async (req) => {
  const ds = req.body?.datastore ? String(req.body.datastore) : null;
  store.worker.setTempDiskDatastore(ds);
  return { ok: true };
}));

// A disk left on the worker by an earlier job the tool no longer tracks. Files are never deleted here.
app.post('/api/worker/orphans/detach', h(async (req) => {
  const sourceId = String(req.body?.sourceId ?? '');
  const fileName = String(req.body?.fileName ?? '');
  const w = store.worker.get(sourceId);
  if (!w) throw new Error('The worker VM is not detected for this connection.');
  if (store.jobs.all().some((j) => j.status === 'running' || j.status === 'queued')) throw new Error('A job is running. Detach after it finishes.');
  const ops = source(sourceId).workerOps();
  const d = (await ops.workerInfo(w.moref)).disks.find((x) => x.fileName === fileName);
  if (!d) throw new Error('That disk is no longer attached.');
  if (!d.diskMode?.startsWith('independent')) throw new Error('Only disks this tool attaches (independent mode) can be detached here. The worker\'s own disks stay.');
  await ops.removeDisk(w.moref, d.key, false, fileName);
  return { ok: true, note: d.diskMode === 'independent_persistent' ? `Detached. The file ${fileName} is still on the datastore; delete it in vCenter if it was a temporary vdisk.` : 'Detached. The source VM is unlocked.' };
}));

app.post('/api/worker/leases/:id/release', h(async (req) => {
  const l = store.leases.all().find((x) => x.id === req.params.id);
  if (!l) throw new Error('Disk not found (it may already be detached).');
  const job = store.jobs.get(l.jobId);
  if (job && jobActive(job)) throw new Error('The job that owns it is still running.');
  await engine.releaseLease(l, job);
  if (job) io.emit('job', job);
}));

app.get('/api/vme/options', h(async (req) => vme(vmeParam(req)).targetOptions()));
app.get('/api/vme/clouds/:id/options', h(async (req) => {
  const layoutId = req.query.layoutId ? Number(req.query.layoutId) : undefined;
  return vme(vmeParam(req)).cloudOptions(Number(req.params.id), layoutId);
}));

app.get('/api/vme/clouds/:id/debug', h(async (req) => {
  const layoutId = req.query.layoutId ? Number(req.query.layoutId) : undefined;
  return vme(vmeParam(req)).debugCloud(Number(req.params.id), layoutId);
}));

// Datastore access settings.

app.get('/api/datastores', h(async (req) => {
  const sid = req.query.source ? String(req.query.source) : firstVcenter()?.id;
  if (!sid) throw new Error('No source connection yet.');
  const vc = await source(sid).listDatastores();
  const names = new Set(vc.map((d) => d.name));
  const orphan = store.datastoreAccess.all().filter((a) => !names.has(a.datastore));
  const describe = (a?: DatastoreAccess) => {
    if (!a || a.mode !== 'mount') return null;
    const m = config.mock ? { mounted: true, source: a.nfsSource } : mountInfo(a.mountPath);
    return { mounted: m.mounted, source: m.source, fstab: a.nfsSource ? fstabLine(a) : null };
  };
  return {
    datastores: [
      ...vc.map((d) => ({ ...d, access: store.datastoreAccess.get(d.name) ?? null, effectiveMode: store.readModeFor(d.name), mount: describe(store.datastoreAccess.get(d.name)) })),
      ...orphan.map((a) => ({ id: '', name: a.datastore, type: '?', access: a, mount: describe(a), missing: true })),
    ],
    workDir: config.mock ? { ...fsStats(config.workDir), path: store.getWorkDir() } : fsStats(store.getWorkDir()),
    workNfs: (() => {
      const n = store.getWorkNfs();
      if (!n) return null;
      const a = { datastore: '_work', mode: 'mount' as const, ...n };
      return { ...n, mounted: config.mock ? true : mountInfo(n.mountPath).mounted, fstab: fstabLine({ ...a, mountOptions: n.mountOptions || DEFAULT_WORK_NFS_OPTIONS }) };
    })(),
    defaultWorkNfsOptions: DEFAULT_WORK_NFS_OPTIONS,
    workSmb: (() => {
      const m = store.getWorkSmb();
      if (!m) return null;
      return {
        source: m.source, mountPath: m.mountPath, username: m.username, domain: m.domain, mountOptions: m.mountOptions,
        hasPassword: !!m.password, mounted: config.mock ? true : mountInfo(m.mountPath).mounted, fstab: smbFstabLine(m),
      };
    })(),
    defaultSmbOptions: DEFAULT_SMB_OPTIONS,
    runningAsRoot: typeof process.getuid === 'function' && process.getuid() === 0,
    defaultNfsOptions: DEFAULT_NFS_OPTIONS,
  };
}));

function accessFromBody(name: string, b: Partial<DatastoreAccess>): DatastoreAccess {
  const a: DatastoreAccess = {
    datastore: name,
    mode: b.mode === 'mount' ? 'mount' : 'vcenter',
    mountPath: String(b.mountPath ?? '').trim().replace(/\/+$/, ''),
    nfsSource: b.nfsSource ? String(b.nfsSource).trim() : undefined,
    mountOptions: b.mountOptions ? String(b.mountOptions).trim() : undefined,
  };
  const err = validateAccess(a);
  if (err) throw new Error(err);
  return a;
}

app.put('/api/datastores/:name', h(async (req) => {
  const a = accessFromBody(req.params.name, req.body);
  if (a.mode === 'vcenter') store.datastoreAccess.remove(a.datastore);
  else store.datastoreAccess.set(a);
  return { ok: true };
}));

app.post('/api/datastores/:name/mount', h(async (req) => mountNfs(accessFromBody(req.params.name, { ...req.body, mode: 'mount' }))));
app.post('/api/datastores/:name/unmount', h(async (req) => unmountNfs(accessFromBody(req.params.name, { ...req.body, mode: 'mount' }))));

app.post('/api/datastores/:name/test', h(async (req) => {
  const a = accessFromBody(req.params.name, { ...req.body, mode: 'mount' });
  // Match VM folders in the mount root against vCenter VM names, then confirm a few disk paths.
  let candidates: string[] = [];
  try { candidates = config.mock ? [] : fs.readdirSync(a.mountPath); } catch { /* reported by testAccess */ }
  const sid = req.body?.source ? String(req.body.source) : firstVcenter()?.id;
  if (!sid) throw new Error('No source connection yet.');
  const vms = await source(sid).listVms();
  const sample = (config.mock ? vms : vms.filter((v) => candidates.includes(v.name))).slice(0, 5);
  const details: VmDetail[] = [];
  for (const v of sample) {
    try { details.push(await source(sid).getVm(v.id)); } catch { /* skip */ }
  }
  return testAccess(a, details.filter((d) => d.disks.some((x) => x.datastore === a.datastore)));
}));

function workNfsFromBody(b: Record<string, unknown>) {
  if (!b?.nfsSource) return null;
  const a: DatastoreAccess = {
    datastore: '_work', mode: 'mount',
    mountPath: String(b.mountPath ?? '').trim().replace(/\/+$/, ''),
    nfsSource: String(b.nfsSource).trim(),
    mountOptions: b.mountOptions ? String(b.mountOptions).trim() : undefined,
  };
  const err = validateAccess(a);
  if (err) throw new Error(err);
  return a;
}

app.post('/api/settings/workdir/mount', h(async (req) => {
  const a = workNfsFromBody(req.body);
  if (!a) throw new Error('Fill in the NFS source (server:/export) first.');
  return mountNfs(a, 'work');
}));

function smbFromBody(b: Record<string, unknown>): SmbShare | null {
  if (!b?.source) return null;
  const saved = store.getWorkSmb();
  const share: SmbShare = {
    source: normalizeShare(String(b.source)),
    mountPath: String(b.mountPath ?? '').trim().replace(/\/+$/, ''),
    username: String(b.username ?? '').trim(),
    domain: b.domain ? String(b.domain).trim() : undefined,
    mountOptions: b.mountOptions ? String(b.mountOptions).trim() : undefined,
    password: b.password ? String(b.password) : undefined,
  };
  // Keep the stored password when the form leaves it empty for the same share and user.
  if (!share.password && saved && saved.source === share.source && saved.username === share.username) share.password = saved.password;
  const err = validateSmb(share);
  if (err) throw new Error(err);
  return share;
}

app.post('/api/settings/workdir/mount-smb', h(async (req) => {
  const s = smbFromBody(req.body);
  if (!s) throw new Error('Fill in the share address (\\\\server\\share) first.');
  return mountSmb(s);
}));

app.post('/api/settings/workdir/unmount', h(async (req) => {
  const mp = String(req.body?.mountPath ?? '').trim();
  const known = [store.getWorkNfs()?.mountPath, store.getWorkSmb()?.mountPath].filter(Boolean);
  if (!mp || !known.includes(mp)) throw new Error('Unknown mount path.');
  return unmountNfs({ datastore: '_work', mode: 'mount', mountPath: mp });
}));

app.post('/api/settings/workdir/test', h(async (req) => {
  const dir = String(req.body?.path ?? '').trim();
  if (!dir.startsWith('/')) throw new Error('The path must be absolute.');
  const mountPath = req.body?.mountPath ? String(req.body.mountPath).trim().replace(/\/+$/, '') : undefined;
  return testWorkDir(dir, mountPath);
}));

app.put('/api/settings/workdir', h(async (req) => {
  const dir = String(req.body?.path ?? '').trim();
  if (!dir.startsWith('/')) throw new Error('The path must be absolute, for example /mnt/migration-scratch.');
  if (SYSTEM_DIR.test(path.resolve(dir))) throw new Error('A system folder cannot be the work folder.');
  if (store.jobs.all().some((j) => j.status === 'running')) throw new Error('Wait for running jobs to finish first.');
  const nfs = workNfsFromBody(req.body?.nfs ?? {});
  const smb = smbFromBody(req.body?.smb ?? {});
  const share = nfs ?? smb;
  if (share && !config.mock && !mountInfo(share.mountPath).mounted) throw new Error(`${share.mountPath} is not mounted. Click Mount first.`);
  if (share && !dir.startsWith(share.mountPath)) throw new Error('The work folder must be inside the mount path.');
  if (!config.mock) fs.mkdirSync(dir, { recursive: true });
  const st = config.mock ? { ...fsStats(store.getWorkDir()), path: dir } : fsStats(dir);
  if (!config.mock && !st.writable) throw new Error(`${dir} is not writable by the server process.`);
  store.setWorkDir(dir, nfs ? { nfsSource: nfs.nfsSource!, mountPath: nfs.mountPath, mountOptions: nfs.mountOptions } : null, smb);
  return st;
}));

// Guest accounts for the precheck (passwords never leave the server).

app.put('/api/guest-accounts/:id', h(async (req) => {
  const b = req.body as Partial<GuestAccount>;
  const id = req.params.id === 'new' ? crypto.randomUUID().slice(0, 6) : req.params.id;
  const prev = store.guestAccounts.get(id);
  const a: GuestAccount = {
    id,
    name: String(b.name ?? '').trim(),
    os: b.os === 'linux' ? 'linux' : 'windows',
    username: String(b.username ?? '').trim(),
    password: b.password || prev?.password || '',
  };
  if (!a.name || !a.username || !a.password) throw new Error('Name, username and password are required.');
  store.guestAccounts.set(a);
  return { ok: true, id };
}));

app.delete('/api/guest-accounts/:id', h(async (req) => { store.guestAccounts.remove(req.params.id); }));

// HVM hosts (VME nodes over SSH): data disks for multi-disk VMs and the SLES 11 SATA/e1000 switch.

app.put('/api/hvm-hosts/:id', h(async (req) => {
  const b = req.body as Partial<HvmHost>;
  const id = req.params.id === 'new' ? crypto.randomUUID().slice(0, 6) : req.params.id;
  const prev = store.hvmHosts.get(id);
  const host: HvmHost = {
    id,
    host: String(b.host ?? '').trim(),
    port: Number(b.port) || 22,
    username: String(b.username ?? '').trim(),
    password: b.password || '',
    vmeId: b.vmeId ? String(b.vmeId) : prev?.vmeId ?? store.defaultVmeId(),
  };
  if (store.listVmes().length && !store.getVme(host.vmeId)) throw new Error('Pick the VME Manager this node belongs to.');
  // The saved password is reused only for the same host and port.
  if (!host.password && prev) {
    if (prev.host !== host.host || prev.port !== host.port) throw new Error('The host changed: enter the password again.');
    host.password = prev.password;
  }
  if (!host.host || !host.username || !host.password) throw new Error('Host, username and password are required.');
  if (!/^[A-Za-z0-9.:-]+$/.test(host.host)) throw new Error('Enter an IP address or host name.');
  if (store.hvmHosts.all().some((x) => x.id !== id && x.host === host.host && x.port === host.port)) throw new Error(`${host.host} is already saved.`);
  // Test before saving, so a wrong password or a non-HVM machine is never stored.
  const t = await hvmApi(host).test();
  store.hvmHosts.set(host);
  store.connTests.set(`hvm:${id}`, !t.problems.length, t.problems.length ? t.problems.join(' ') : `Ready: ${t.hostname} as ${t.user}${t.root ? '' : ' (sudo)'}, ${t.domains} domain(s).`);
  return { ok: true, id, test: t };
}));

app.post('/api/hvm-hosts/:id/test', h(async (req) => {
  const host = store.hvmHosts.get(req.params.id);
  if (!host) throw new Error('HVM host not found.');
  try {
    const t = await hvmApi(host).test();
    store.connTests.set(`hvm:${host.id}`, !t.problems.length, t.problems.length ? t.problems.join(' ') : `Ready: ${t.hostname} as ${t.user}${t.root ? '' : ' (sudo)'}, ${t.domains} domain(s).`);
    return t;
  } catch (e) {
    store.connTests.set(`hvm:${host.id}`, false, (e as Error).message);
    throw e;
  }
}));

app.delete('/api/hvm-hosts/:id', h(async (req) => { store.hvmHosts.remove(req.params.id); }));

app.post('/api/known-hosts/forget', h(async (req) => {
  const host = String(req.body?.host ?? '');
  const port = Number(req.body?.port) || 22;
  if (!host) throw new Error('Host is required.');
  store.knownHosts.forget(host, port);
}));

// Toolkit: kit scripts on demand.

const accountFor = (id: unknown, os?: 'windows' | 'linux') => {
  const a = store.guestAccounts.get(String(id ?? ''));
  if (!a) throw new Error('Pick a guest account (Connections, Guest accounts).');
  if (os && a.os !== os) throw new Error(`Account "${a.name}" is for ${a.os}.`);
  return a;
};

app.get('/api/toolkit/runs', h(async () => listRuns()));
// Finished runs only: one by id, or a list (the finished runs of one Toolkit tab).
app.delete('/api/toolkit/runs/:id', h(async (req) => {
  const gone = removeRuns([req.params.id]);
  io.emit('toolkit-runs-removed', gone);
  return { removed: gone };
}));
app.post('/api/toolkit/runs/remove', h(async (req) => {
  const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(String) : undefined;
  const gone = ids?.length === 0 ? [] : removeRuns(ids, true);
  io.emit('toolkit-runs-removed', gone);
  return { removed: gone };
}));

// Kit and virtio-win versions (Worker page).
const kitKind = (k: string): KitKind => { if (k !== 'kit' && k !== 'virtio') throw new Error('Unknown kind.'); return k; };
const kitState = () => ({ kit: listVersions('kit'), virtio: listVersions('virtio'), active: activeLabels(), activeIds: { kit: activeVersion('kit').id, virtio: activeVersion('virtio').id }, files: kitStatus() });
app.get('/api/kit', h(async () => kitState()));
app.post('/api/kit/:kind/:id/activate', h(async (req) => {
  // A job reads kit files at several steps; switching under it would mix two versions in one migration.
  if (store.jobs.all().some((j) => j.status === 'running')) throw new Error('A migration is running. Switch versions after it ends, so one job does not mix two versions.');
  activate(kitKind(req.params.kind), req.params.id);
  return kitState();
}));
app.delete('/api/kit/:kind/:id', h(async (req) => { removeVersion(kitKind(req.params.kind), req.params.id); return kitState(); }));
// The file comes as the raw request body (application/octet-stream), so a 30 MB installer is streamed to disk.
app.post('/api/kit/upload', (req, res) => {
  const name = String(req.query.name ?? '').slice(0, 200);
  const label = String(req.query.label ?? '');
  const fail = (code: number, error: string) => { if (!res.headersSent) res.status(code).json({ error }); };
  if (!name) return fail(400, 'The file name is missing.');
  if (Number(req.headers['content-length'] ?? 0) > kitUploadLimit) return fail(413, `The file is larger than ${kitUploadLimit / 1024 / 1024} MB.`);
  const tmp = path.join(uploadDir(), `.recv-${crypto.randomUUID()}`);
  const out = fs.createWriteStream(tmp, { mode: 0o600 });
  let size = 0;
  let tooBig = false;
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size > kitUploadLimit && !tooBig) { tooBig = true; req.unpipe(out); out.destroy(); fs.rmSync(tmp, { force: true }); fail(413, `The file is larger than ${kitUploadLimit / 1024 / 1024} MB.`); }
  });
  req.on('aborted', () => { out.destroy(); fs.rmSync(tmp, { force: true }); });
  out.on('error', (e) => { fs.rmSync(tmp, { force: true }); fail(500, `Could not save the upload: ${e.message}`); });
  out.on('finish', () => {
    if (tooBig) return;
    addUpload(tmp, name, label)
      .then((r) => res.json({ ...r, state: kitState() }), (e: Error) => fail(400, e.message))
      .finally(() => fs.rmSync(tmp, { force: true }));
  });
  req.pipe(out);
});

// :script is "disks" (multi-disk check) or "legacy" (older Linux).
const guestScript = (v: string) => {
  if (v !== 'disks' && v !== 'legacy') throw new Error('Unknown toolkit script.');
  return v;
};

app.post('/api/toolkit/:script/before', h(async (req) => {
  const b = req.body as { sourceId: string; vmId: string; accountId: string; fixKeys?: string[]; os?: 'linux' | 'windows'; host?: string; port?: number };
  const script = guestScript(req.params.script);
  // With an address: SSH or WinRM, for a source VM whose VMware Tools do not run.
  if (b.host) {
    const os = script === 'legacy' || b.os !== 'windows' ? 'linux' : 'windows';
    return guestAfter({ script, os, phase: 'before', host: String(b.host).trim(), port: Number(b.port) || undefined, account: accountFor(b.accountId, os), fixKeys: b.fixKeys });
  }
  return guestBefore({ script, source: source(String(b.sourceId)), vmId: String(b.vmId), account: accountFor(b.accountId), fixKeys: b.fixKeys });
}));

app.post('/api/toolkit/precheck', h(async (req) => {
  const b = req.body as { os?: 'linux' | 'windows'; host?: string; accountId: string };
  const os = b.os === 'windows' ? 'windows' : 'linux';
  return precheckAt({ os, host: String(b.host ?? '').trim(), account: accountFor(b.accountId, os) });
}));

app.post('/api/toolkit/:script/after', h(async (req) => {
  const b = req.body as { os: 'linux' | 'windows'; host: string; port?: number; accountId: string; fixKeys?: string[] };
  const script = guestScript(req.params.script);
  const os = script === 'legacy' || b.os !== 'windows' ? 'linux' : 'windows';
  return guestAfter({ script, os, host: String(b.host ?? '').trim(), port: Number(b.port) || undefined, account: accountFor(b.accountId, os), fixKeys: b.fixKeys });
}));

app.get('/api/toolkit/hvm/:id/domains', h(async (req) => {
  const host = store.hvmHosts.get(req.params.id);
  if (!host) throw new Error('HVM host not found.');
  return hvmApi(host).listDomains();
}));

app.post('/api/toolkit/sles', h(async (req) => {
  const b = req.body as { hostId: string; vm: string; mode: 'preview' | 'apply' | 'rollback'; forceOff?: boolean; start?: boolean; virtioDisks?: boolean };
  const host = store.hvmHosts.get(String(b.hostId));
  if (!host) throw new Error('HVM host not found.');
  const mode = b.mode === 'apply' || b.mode === 'rollback' ? b.mode : 'preview';
  if (mode === 'apply' && b.virtioDisks) return slesSwitchAll({ api: hvmApi(host), vm: String(b.vm ?? ''), forceOff: !!b.forceOff, start: !!b.start });
  return slesConvert({ api: hvmApi(host), vm: String(b.vm ?? ''), mode, forceOff: !!b.forceOff, start: !!b.start });
}));

// VME agent: the servers VME manages, check or install from the worker, and the script for a manual run.
app.get('/api/vme/servers', h(async (req) => vme(vmeParam(req)).listServers()));
app.post('/api/toolkit/agent', h(async (req) => {
  const b = req.body as { servers?: Array<{ id: number; host?: string }>; accountWindows?: string; accountLinux?: string; mode?: string; reinstall?: boolean; vmeId?: string };
  const picked = Array.isArray(b.servers) ? b.servers.slice(0, 200) : [];
  if (!picked.length) throw new Error('Pick at least one VM.');
  const api = vme(b.vmeId ? String(b.vmeId) : undefined);
  const all = await api.listServers();
  const servers = picked.map((p) => {
    const s = all.find((x) => x.id === Number(p.id));
    if (!s) throw new Error(`Server #${p.id} is not in VME any more. Refresh the list.`);
    const host = String(p.host ?? '').trim();
    if (host && !/^[A-Za-z0-9.:-]+$/.test(host)) throw new Error(`"${host}" is not an IP address or host name.`);
    return { id: s.id, name: s.name, os: s.os, host: host || undefined };
  });
  const accounts = {
    windows: b.accountWindows ? accountFor(b.accountWindows, 'windows') : undefined,
    linux: b.accountLinux ? accountFor(b.accountLinux, 'linux') : undefined,
  };
  return agentRuns({ vme: api, servers, accounts, mode: b.mode === 'install' ? 'install' : 'check', reinstall: !!b.reinstall, vmeId: b.vmeId ? String(b.vmeId) : undefined });
}));
// The script holds the server's apiKey: it is built on request and never written to disk or logs.
app.get('/api/vme/servers/:id/agent-script', async (req, res) => {
  try {
    const api = vme(vmeParam(req));
    const s = await api.getServer(Number(req.params.id));
    if (!s.apiKey) throw new Error('VME did not return the apiKey of this server.');
    const os = s.os === 'other' ? (req.query.os === 'linux' ? 'linux' : 'windows') : s.os;
    const manager = await api.applianceUrl();
    const f = agentScript(os, manager, s.apiKey, await api.managerKeys(manager).catch(() => null));
    const name = `${s.name.replace(/[^A-Za-z0-9-]/g, '_')}-${f.name.replace('nodelift-', '')}`;
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-disposition', `attachment; filename="${name}"`);
    res.setHeader('cache-control', 'no-store');
    res.send(os === 'windows' ? f.body.replace(/\r?\n/g, '\r\n') : f.body);
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});

// Leftovers: job folders in the work location and virtual images the tool uploaded to VME.

const JOB_DIR = /^[0-9a-f]{8}$/;
const workRoot = () => (config.mock ? config.workDir : store.getWorkDir());
const activeJob = (id: string) => store.jobs.all().some((j) => j.id === id && jobActive(j));

function dirBytes(dir: string): number {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirBytes(p);
      else if (e.isFile()) total += fs.statSync(p).blocks * 512;
    } catch { /* vanished while scanning */ }
  }
  return total;
}

function workFolders() {
  const root = workRoot();
  let names: string[] = [];
  try { names = fs.readdirSync(root).filter((n) => JOB_DIR.test(n) && fs.statSync(path.join(root, n)).isDirectory()); } catch { /* unreadable root */ }
  return names.map((n) => {
    const job = store.jobs.get(n);
    const p = path.join(root, n);
    return {
      jobId: n, path: p, bytes: dirBytes(p), modified: fs.statSync(p).mtime.toISOString(),
      job: job ? { vmName: job.vmName, status: job.status, endedAt: job.endedAt } : null,
      deletable: !activeJob(n),
    };
  });
}

app.get('/api/cleanup', h(async () => {
  let images: Array<Record<string, unknown>> = [];
  const errs: string[] = [];
  for (const c of store.listVmes()) {
    try {
      images.push(...(await vme(c.id).listVirtualImages('-mig-'))
        .map((i) => ({ ...i, jobId: /-mig-([0-9a-f]{8})$/.exec(i.name)?.[1], vmeId: c.id, vmeName: c.name }))
        .filter((i) => i.jobId)
        .map((i) => {
          const job = store.jobs.get(i.jobId!);
          return { ...i, job: job ? { vmName: job.vmName, status: job.status, instanceId: job.result?.instanceId, instanceStatus: job.result?.instanceStatus } : null };
        }));
    } catch (e) { errs.push(`${c.name}: ${(e as Error).message}`); }
  }
  if (!store.listVmes().length) images = [];
  const imagesError = errs.join(' ');
  return { workRoot: workRoot(), folders: workFolders(), images, imagesError, leases: store.leases.all() };
}));

app.delete('/api/cleanup/folders/:jobId', h(async (req) => {
  const id = req.params.jobId;
  if (!JOB_DIR.test(id)) throw new Error('Invalid job ID.');
  if (activeJob(id)) throw new Error('This job is still running.');
  const p = path.join(workRoot(), id);
  fs.rmSync(p, { recursive: true, force: true });
  return { ok: true };
}));

app.post('/api/cleanup/folders/purge', h(async () => {
  const done: string[] = [];
  for (const f of workFolders()) {
    // Successful jobs already remove their folder unless "keep files" was chosen, so those stay.
    if (!f.deletable || f.job?.status === 'done') continue;
    fs.rmSync(f.path, { recursive: true, force: true });
    done.push(f.jobId);
  }
  return { removed: done };
}));

app.delete('/api/cleanup/images/:id', h(async (req) => {
  const id = Number(req.params.id);
  const api = vme(vmeParam(req));
  const img = (await api.listVirtualImages('-mig-')).find((i) => i.id === id);
  if (!img || !/-mig-[0-9a-f]{8}$/.test(img.name)) throw new Error('Only images this tool created (names ending in -mig-<job id>) can be deleted here.');
  const jobId = /-mig-([0-9a-f]{8})$/.exec(img.name)![1];
  if (activeJob(jobId)) throw new Error('The job that owns this image is still running.');
  await api.deleteVirtualImage(id);
  return { ok: true };
}));

app.get('/api/defaults', h(async () => store.getDefaults()));

app.post('/api/jobs/preview', h(async (req) => engine.preview(String(req.body.sourceId), String(req.body.vmId), req.body.target as TargetSpec, {
  namePrefix: String(req.body.namePrefix ?? ''), nameSuffix: String(req.body.nameSuffix ?? ''), instanceName: String(req.body.instanceName ?? ''),
})));

app.post('/api/jobs', h(async (req) => {
  const sourceId = String(req.body.sourceId ?? '');
  const vms = req.body.vms as Array<{ id: string; name: string; instanceName?: string }>;
  const target = req.body.target as TargetSpec;
  const { instanceNames: _names, instanceName: _one, ...options } = req.body.options as JobOptions;
  if (options.warm) {
    // A dry run keeps the flag: its preflight checks what a warm job needs (CBT, HotAdd, HVM host) and stops there.
    if (!SYNC_MINUTES.includes(Number(options.syncMinutes) as typeof SYNC_MINUTES[number])) options.syncMinutes = DEFAULT_SYNC_MINUTES;
    if (sourceId === FILES_SOURCE_ID || isVmeSourceId(sourceId)) throw new Error('A warm migration copies a running VMware VM. Imported files and VME instances move cold.');
  }
  source(sourceId);
  if (!Array.isArray(vms) || !vms.length) throw new Error('Pick at least one VM');
  if (target.vmeId && !store.getVme(target.vmeId)) throw new Error('The VME Manager picked for this migration is not saved any more. Pick another one.');
  if (!target.vmeId) target.vmeId = store.defaultVmeId();
  if (isVmeSourceId(sourceId) && !store.hvmHosts.forVme(vmeIdOfSource(sourceId)).length) throw new Error('Reading a VME instance needs an HVM host of that VME Manager. Add its nodes under Connections, HVM hosts.');
  // Checked here as well as in preflight, so a bad name never queues a job.
  const named = vms.map((v) => ({ v, o: { ...options, instanceName: String(v.instanceName ?? '').trim() || undefined } }));
  for (const { v, o } of named) {
    const err = instanceNameProblem(v.name, o);
    if (err) throw new Error(`${v.name}: ${err}`);
  }
  const finals = named.map(({ v, o }) => instanceNameFor(v.name, o).toLowerCase());
  const dup = finals.find((n, i) => finals.indexOf(n) !== i);
  if (dup) throw new Error(`Two VMs would get the same instance name "${dup}". Change one of them.`);
  store.rememberDefaults(target, options);
  return named.map(({ v, o }) => engine.create(sourceId, v.id, v.name, target, o));
}));

app.get('/api/jobs', h(async () => store.jobs.all()));
app.post('/api/jobs/:id/cancel', h(async (req) => engine.cancel(req.params.id)));
app.post('/api/jobs/:id/retry', h(async (req) => engine.retry(req.params.id)));
app.post('/api/jobs/:id/sync-now', h(async (req) => engine.syncNow(req.params.id)));
app.post('/api/jobs/:id/cutover', h(async (req) => engine.requestCutover(req.params.id)));
app.post('/api/jobs/:id/resume-host', h(async (req) => engine.resume(req.params.id)));
app.post('/api/jobs/:id/resume', h(async (req) => engine.resume(req.params.id)));
app.post('/api/jobs/:id/power-on-source', h(async (req) => engine.powerOnSource(req.params.id, {
  ipConflict: req.body?.ipConflict === true, dcCopyGone: req.body?.dcCopyGone === true,
})));

// End of project: remove every saved password and token (Connections page).
app.post('/api/credentials/forget', h(async (req) => {
  confirmPassword(req.body?.password, 'credentials removal');
  if (store.jobs.all().some(jobActive)) throw new Error('A job is running or syncing. Remove the credentials after it finishes, or cancel it.');
  const n = store.forgetSecrets();
  sourceClients.clear();
  vmeClients.clear();
  console.log(`[credentials] removed: ${n.sources} source password(s), ${n.vmes} VME secret(s), ${n.guest} guest account(s), ${n.hvm} HVM host(s), SMB password ${n.smb ? 'yes' : 'no'}`);
  return n;
}));

// ---- System: version, signed updates, rollback -------------------------------------------------------------

// Risky actions ask for the admin password again. Three wrong answers in 10 minutes lock them for 5 minutes.
const confirmFails: number[] = [];
let confirmLockedUntil = 0;
function confirmPassword(pw: unknown, what: string) {
  if (Date.now() < confirmLockedUntil) throw new Error(`Too many wrong passwords. Try again in ${Math.ceil((confirmLockedUntil - Date.now()) / 60_000)} min.`);
  const ok = typeof pw === 'string' && pw.length > 0 && (!authEnabled || passwordMatches(pw));
  if (ok) { confirmFails.length = 0; return; }
  const now = Date.now();
  confirmFails.push(now);
  while (confirmFails.length && now - confirmFails[0] > 10 * 60_000) confirmFails.shift();
  console.warn(`[confirm] wrong password for ${what}`);
  if (confirmFails.length >= 3) { confirmLockedUntil = now + 5 * 60_000; confirmFails.length = 0; throw new Error('Wrong password, three times. Locked for 5 minutes.'); }
  throw new Error('Wrong password.');
}
const jobsBusy = () => store.jobs.all().some((j) => j.status === 'running' || j.status === 'queued');

let pendingInfo: { mtimeMs: number; info: update.BundleInfo } | null = null;
async function pendingBundle(): Promise<update.BundleInfo | null> {
  let st: fs.Stats;
  try { st = fs.statSync(update.INCOMING); } catch { pendingInfo = null; return null; }
  if (pendingInfo?.mtimeMs === st.mtimeMs) return pendingInfo.info;
  try { pendingInfo = { mtimeMs: st.mtimeMs, info: await update.verifyBundle(update.INCOMING) }; return pendingInfo.info; } catch { fs.rmSync(update.INCOMING, { force: true }); pendingInfo = null; return null; }
}

app.get('/api/system', h(async () => ({
  version: APP_VERSION,
  node: process.versions.node,
  keys: update.releaseKeys().map((k) => k.name),
  pending: update.updateRunning() ? null : await pendingBundle(),
  status: update.readStatus(),
  history: update.readHistory(),
  backups: update.listBackups(),
  jobsRunning: jobsBusy(),
})));

// Overview, Environment panel: the worker's own state in one cheap call (no vCenter or VME request).
app.get('/api/health', h(async () => {
  const seen = new Set<number>();
  const disks: Array<{ label: string; path: string; totalBytes: number; freeBytes: number }> = [];
  for (const [label, dir] of [['System disk', '/'], ['Work folder', workRoot()], ['Import library', importsDir()]] as const) {
    try {
      // Folders on the same file system are shown once, under the first label.
      const dev = fs.statSync(dir).dev;
      if (seen.has(dev)) continue;
      seen.add(dev);
      const st = fs.statfsSync(dir);
      disks.push({ label, path: dir, totalBytes: st.blocks * st.bsize, freeBytes: st.bavail * st.bsize });
    } catch { /* a folder that does not exist yet is left out */ }
  }
  const hv = hypervisor();
  const onVmware = hv === 'vmware';
  return {
    version: APP_VERSION,
    hypervisor: hv,
    // On VMware every vCenter or ESXi source should know the worker VM, or HotAdd and the temp vdisk are off.
    worker: store.listSources().map((c) => {
      const w = store.worker.get(c.id);
      return { sourceId: c.id, endpoint: c.host, name: w?.name ?? null, needsDetect: onVmware && !w };
    }),
    disks,
    changedCerts: changedCerts().length,
    pendingUpdate: update.updateRunning() ? null : (await pendingBundle())?.version ?? null,
    updateRunning: update.updateRunning(),
  };
}));

// The bundle comes as the raw request body, like kit uploads, and is verified before it is kept.
// Self-signed certificates of vCenter, ESXi and VME that changed after they were pinned.
app.get('/api/tls/changed', h(async () => changedCerts()));
app.post('/api/tls/trust', h(async (req) => {
  const host = String(req.body?.host ?? '');
  if (!host) throw new Error('No host given.');
  confirmPassword(req.body?.password, 'certificate trust');
  trustNewCert(host);
  console.log(`[tls] ${host}: the pinned certificate was cleared; the next connection pins the current one`);
  return { ok: true };
}));

// Certificate of the web interface (HTTPS).
let httpsServer: https.Server | null = null;
let listening: { https: boolean; httpsPort: number; httpPort: number; reason?: string } = { https: false, httpsPort: config.httpsPort, httpPort: config.port };
app.get('/api/system/tls', h(async () => ({ enabled: config.tls, listening, cert: config.tls ? certInfo() : null })));
app.post('/api/system/tls', h(async (req) => {
  if (!config.tls) throw new Error('HTTPS is off on this worker (VMM_TLS is not 1).');
  confirmPassword(req.body?.password, 'web certificate');
  const info = setOwnCert(String(req.body?.cert ?? ''), String(req.body?.key ?? ''));
  httpsServer?.setSecureContext(loadCert());
  console.log(`[tls] own certificate installed: ${info.subject} (${info.fingerprint})`);
  return info;
}));
app.post('/api/system/tls/self-signed', h(async (req) => {
  if (!config.tls) throw new Error('HTTPS is off on this worker (VMM_TLS is not 1).');
  confirmPassword(req.body?.password, 'web certificate');
  makeSelfSigned();
  httpsServer?.setSecureContext(loadCert());
  console.log('[tls] new self-signed certificate made');
  return certInfo();
}));

app.post('/api/system/update/upload', (req, res) => {
  const fail = (code: number, error: string) => { if (!res.headersSent) res.status(code).json({ error }); };
  if (update.updateRunning()) return fail(409, 'An update is running.');
  if (Number(req.headers['content-length'] ?? 0) > update.BUNDLE_LIMIT) return fail(413, `The file is larger than ${update.BUNDLE_LIMIT / 1024 / 1024} MB.`);
  fs.mkdirSync(update.UPDATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = path.join(update.UPDATE_DIR, `.recv-${crypto.randomUUID()}`);
  const out = fs.createWriteStream(tmp, { mode: 0o600 });
  let size = 0;
  let tooBig = false;
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size > update.BUNDLE_LIMIT && !tooBig) { tooBig = true; req.unpipe(out); out.destroy(); fs.rmSync(tmp, { force: true }); fail(413, `The file is larger than ${update.BUNDLE_LIMIT / 1024 / 1024} MB.`); }
  });
  req.on('aborted', () => { out.destroy(); fs.rmSync(tmp, { force: true }); });
  out.on('error', (e) => { fs.rmSync(tmp, { force: true }); fail(500, `Could not save the upload: ${e.message}`); });
  out.on('finish', () => {
    if (tooBig) return;
    update.verifyBundle(tmp).then((info) => {
      fs.renameSync(tmp, update.INCOMING);
      pendingInfo = { mtimeMs: fs.statSync(update.INCOMING).mtimeMs, info };
      console.log(`[update] bundle ${info.version} uploaded and verified (key ${info.signedBy})`);
      res.json(info);
    }, (e: Error) => { fs.rmSync(tmp, { force: true }); fail(400, e.message); });
  });
  req.pipe(out);
});

app.delete('/api/system/update/pending', h(async () => { fs.rmSync(update.INCOMING, { force: true }); pendingInfo = null; return { ok: true }; }));

app.post('/api/system/update/install', h(async (req) => {
  confirmPassword(req.body?.password, 'update');
  if (update.updateRunning()) throw new Error('An update is running already.');
  if (jobsBusy()) throw new Error('Jobs are running or queued. Install the update after they finish.');
  const info = await pendingBundle();
  if (!info) throw new Error('No verified bundle is waiting. Upload it again.');
  console.log(`[update] install ${info.current} -> ${info.version} started`);
  await update.startApply([update.INCOMING], 'install', info.version);
  return { ok: true };
}));

app.post('/api/system/rollback', h(async (req) => {
  confirmPassword(req.body?.password, 'rollback');
  if (update.updateRunning()) throw new Error('An update is running already.');
  if (jobsBusy()) throw new Error('Jobs are running or queued. Roll back after they finish.');
  const b = update.listBackups().find((x) => x.id === String(req.body?.backup ?? ''));
  if (!b) throw new Error('Backup not found.');
  console.log(`[update] rollback ${APP_VERSION} -> ${b.version} started`);
  await update.startApply(['--rollback', path.join(update.BACKUP_DIR, b.id)], 'rollback', b.version);
  return { ok: true };
}));

// Settings file: connections, guest accounts, HVM hosts, pins and settings, encrypted with a password the user picks.
app.post('/api/system/settings/export', (req, res) => {
  try {
    confirmPassword(req.body?.password, 'settings export');
    const file: SettingsFile = { format: 'nodelift-settings', version: 1, exported: new Date().toISOString(), from: { version: APP_VERSION, host: os.hostname() }, data: store.exportSettings() };
    const text = sealSettings(file, String(req.body?.filePassword ?? ''));
    console.log('[settings] settings file exported');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="nodelift-settings-${new Date().toISOString().slice(0, 10)}.nlsettings"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(text);
  } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

app.post('/api/system/settings/import', h(async (req) => {
  confirmPassword(req.body?.password, 'settings import');
  if (jobsBusy()) throw new Error('Jobs are running or queued. Import after they finish.');
  if (store.leases.all().length) throw new Error('Disks are still attached to the worker. Detach them on the Worker page first.');
  const f = openSettings(String(req.body?.file ?? ''), String(req.body?.filePassword ?? ''));
  const n = store.importSettings(f.data);
  sourceClients.clear();
  vmeClients.clear();
  mockVmes.clear();
  console.log(`[settings] imported a settings file from ${f.from.host} (${f.from.version}, ${f.exported})`);
  return { ...n, from: f.from, exported: f.exported };
}));

// Limits the engine works with (Worker page, Job limits).
app.get('/api/settings/engine', h(async () => ({ settings: store.engineSettings.get(), defaults: DEFAULT_ENGINE_SETTINGS })));
app.put('/api/settings/engine', h(async (req) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const patch: Partial<EngineSettings> = {};
  const nums: Array<[keyof EngineSettings, number, number]> = [
    ['stallMinutes', 5, 1440], ['provisionBaseMinutes', 5, 1440], ['provisionPer100GBMinutes', 0, 600], ['hostRunningGraceMinutes', 1, 120],
    ['dataCopyHours', 1, 720], ['datastoreFloorPercent', 1, 50], ['datastoreStopPercent', 1, 50],
  ];
  for (const [k, min, max] of nums) {
    if (b[k] === undefined) continue;
    const v = Number(b[k]);
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${k} must be between ${min} and ${max}.`);
    (patch as Record<string, number>)[k] = v;
  }
  if (b.keepTempDiskOnFailure !== undefined) patch.keepTempDiskOnFailure = b.keepTempDiskOnFailure === true;
  const next = { ...store.engineSettings.get(), ...patch };
  if (next.datastoreStopPercent >= next.datastoreFloorPercent) throw new Error('The stop level must be lower than the free-space floor.');
  if (next.hostRunningGraceMinutes >= next.provisionBaseMinutes) throw new Error('The grace period must be shorter than the base wait.');
  store.engineSettings.set(patch);
  return { settings: store.engineSettings.get(), defaults: DEFAULT_ENGINE_SETTINGS };
}));
app.delete('/api/jobs/:id', h(async (req) => {
  const j = store.jobs.get(req.params.id);
  if (!j) throw new Error('Job not found');
  if (jobActive(j)) throw new Error(j.status === 'syncing' ? 'The job is syncing: cancel it first.' : 'The job is still running');
  store.jobs.remove(j.id);
  io.emit('job-removed', j.id);
}));

app.get('/api/report.csv', (_req, res) => {
  const list = store.jobs.all().filter((j) => j.status === 'done' || j.status === 'failed').slice().reverse();
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('content-type', 'text/csv; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="vm-migration-report-${stamp}.csv"`);
  res.send(jobsToCsv(list));
});

// Static web UI.

if (fs.existsSync(config.webDist)) {
  // index.html is asked again on every load, so a browser picks up a new version right after an update; the
  // hashed files in assets/ never change under one name and may be cached.
  const noCache = (res: express.Response) => res.setHeader('cache-control', 'no-cache');
  app.use(express.static(config.webDist, { setHeaders: (res, file) => { if (file.endsWith('.html')) noCache(res); } }));
  app.get(/^(?!\/api|\/socket\.io).*/, (_req, res) => { noCache(res); res.sendFile(path.join(config.webDist, 'index.html')); });
}

// Malformed requests (bad JSON, too large) and anything unexpected: a short reply, the detail only in the server log.
app.use((err: Error & { status?: number; type?: string }, req: Request, res: Response, _next: NextFunction) => {
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
  console.error(`[http] ${req.method} ${req.path}: ${status} ${err.type ?? ''} ${err.message}`);
  if (!res.headersSent) res.status(status).json({ error: status === 413 ? 'The request is too large.' : status < 500 ? 'The request could not be read.' : 'Internal error, see the server log.' });
});

// Keep the server (and other running jobs) alive if one code path throws outside its promise.
process.on('uncaughtException', (e) => { console.error('[uncaughtException]', e); store.saveNow(); });
process.on('unhandledRejection', (e) => { console.error('[unhandledRejection]', e); });

process.on('SIGINT', () => { store.saveNow(); process.exit(0); });
process.on('SIGTERM', () => { store.saveNow(); process.exit(0); });

const isLoopback = (req: http.IncomingMessage) => /^(127\.|::1$|::ffff:127\.)/.test(req.socket.remoteAddress ?? '');
const redirectToHttps = (req: http.IncomingMessage, res: http.ServerResponse) => {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/[^A-Za-z0-9.:[\]-]/g, '') || 'localhost';
  res.writeHead(301, { location: `https://${host}${config.httpsPort === 443 ? '' : `:${config.httpsPort}`}${req.url ?? '/'}` });
  res.end();
};
const announce = (scheme: string, port: number) => {
  console.log(`Nodelift Migration Tools ${APP_VERSION} ${config.mock ? '(DEMO) ' : ''}on ${scheme}://${config.host}:${port}`);
  console.log(`Data: ${config.dataDir}  Work: ${store.getWorkDir()}`);
};

/** Plain HTTP with the whole app: no HTTPS configured, or HTTPS could not start. */
function serveHttp(why?: string) {
  if (why) console.error(`[tls] ${why} Serving the web interface on plain HTTP port ${config.port} instead.`);
  const plain = http.createServer(app);
  io.attach(plain);
  plain.listen(config.port, config.host, () => {
    listening = { https: false, httpsPort: config.httpsPort, httpPort: config.port, ...(why ? { reason: why } : {}) };
    writeListenState(listening);
    announce('http', config.port);
  });
}

function serveHttps() {
  let creds: { cert: string; key: string };
  try { creds = loadCert(); } catch (e) { return serveHttp(`No certificate (${(e as Error).message.split('\n')[0]}).`); }
  const secure = https.createServer({ ...creds, minVersion: 'TLSv1.2' }, app);
  secure.on('error', (e: NodeJS.ErrnoException) => {
    if (!httpsServer) serveHttp(`HTTPS port ${config.httpsPort} is not available (${e.code ?? e.message}).`);
    else console.error(`[tls] ${e.code ?? e.message}`);
  });
  secure.listen(config.httpsPort, config.host, () => {
    httpsServer = secure;
    io.attach(secure);
    // The HTTP port answers 127.0.0.1 with the app (install.sh and the update check use it) and redirects the rest.
    const local = http.createServer((req, res) => (isLoopback(req) ? app(req, res) : redirectToHttps(req, res)));
    local.on('error', (e: NodeJS.ErrnoException) => console.error(`[tls] HTTP port ${config.port}: ${e.code ?? e.message}`));
    local.listen(config.port, config.host);
    if (config.redirectPort && config.redirectPort !== config.port) {
      const r80 = http.createServer(redirectToHttps);
      r80.on('error', (e: NodeJS.ErrnoException) => console.warn(`[tls] redirect port ${config.redirectPort} not used: ${e.code ?? e.message}`));
      r80.listen(config.redirectPort, config.host);
    }
    listening = { https: true, httpsPort: config.httpsPort, httpPort: config.port };
    writeListenState(listening);
    announce('https', config.httpsPort);
  });
}

if (config.tls) serveHttps();
else serveHttp();
