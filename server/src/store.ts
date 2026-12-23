import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import type { SettingsData } from './settingsfile.js';
import type { SmbShare } from './smb.js';
import { DEFAULT_ENGINE_SETTINGS } from './types.js';
import type { DatastoreAccess, DiskLease, EngineSettings, GuestAccount, HvmHost, ImportShare, ImportSpec, JobOptions, KnownHosts, MigrationJob, SourceConnection, TargetSpec, VmeConnection, WorkerRef } from './types.js';

// Credentials are encrypted at rest with AES-256-GCM.

function loadMasterKey(): Buffer {
  if (config.masterKey) {
    const key = Buffer.from(config.masterKey, config.masterKey.length === 64 ? 'hex' : 'base64');
    if (key.length !== 32) throw new Error('VMM_MASTER_KEY must be 32 bytes (64 hex chars or base64)');
    return key;
  }
  const keyFile = path.join(config.dataDir, 'master.key');
  if (fs.existsSync(keyFile)) return Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 });
  return key;
}

let masterKey: Buffer;

function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
}

function decrypt(blob: string): string {
  const [v, iv, tag, data] = blob.split(':');
  if (v !== 'v1') throw new Error('unknown secret format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}


type StoredSource = Omit<SourceConnection, 'password'> & { password: string /* encrypted */ };

interface PersistedState {
  // Before 0.3 there was a single vCenter; it becomes source "vc" on load.
  vcenter?: Omit<SourceConnection, 'id' | 'kind' | 'password'> & { password: string };
  sources?: StoredSource[];
  workers?: Record<string, WorkerRef>;
  tempDiskDatastore?: string | null;
  leases?: DiskLease[];
  guestAccounts?: Array<Omit<GuestAccount, 'password'> & { password: string /* encrypted */ }>;
  hvmHosts?: Array<Omit<HvmHost, 'password'> & { password: string /* encrypted */ }>;
  knownHosts?: KnownHosts;
  tlsPins?: Record<string, string>;  // host:port -> SHA-256 of a self-signed certificate seen on first contact
  vme?: Omit<VmeConnection, 'token' | 'password'> & { token?: string; password?: string /* encrypted */ };
  lastTarget?: TargetSpec;
  lastOptions?: JobOptions;
  datastoreAccess?: Record<string, DatastoreAccess>;
  kitActive?: { kit?: string; virtio?: string }; // version ids from kit.ts; missing means the bundled files
  engine?: Partial<EngineSettings>;
  workDir?: string;           // overrides VMM_WORK_DIR when set from the UI
  workNfs?: { nfsSource: string; mountPath: string; mountOptions?: string } | null;
  workSmb?: { source: string; mountPath: string; username: string; domain?: string; mountOptions?: string; password?: string /* encrypted */ } | null;
  importShares?: ImportShare[];          // password encrypted
  importSpecs?: Record<string, ImportSpec>; // by import item id (VMDK files)
  jobs: MigrationJob[];
}

const MAX_LOG_LINES = 2000;
let state: PersistedState = { jobs: [] };
let stateFile = '';
let saveTimer: NodeJS.Timeout | null = null;

export function initStore() {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  masterKey = loadMasterKey();
  stateFile = path.join(config.dataDir, config.mock ? 'state.mock.json' : 'state.json');
  if (fs.existsSync(stateFile)) {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state.vcenter && !state.sources?.length) {
      state.sources = [{ id: 'vc', kind: 'vcenter', ...state.vcenter }];
      for (const j of state.jobs) j.sourceId ??= 'vc';
    }
    delete state.vcenter;
    // Jobs that were mid-flight when the server stopped cannot be resumed safely.
    for (const job of state.jobs) {
      if (job.status === 'running' || job.status === 'queued') {
        job.status = 'failed';
        job.error = 'The server stopped while the job was running. Check the source VM before retrying.';
        for (const s of job.steps) if (s.status === 'running') s.status = 'failed';
      }
    }
  }
  fs.mkdirSync(getWorkDir(), { recursive: true });
}

export function getWorkDir() { return state.workDir || config.workDir; }

export function setWorkDir(dir: string, nfs?: PersistedState['workNfs'], smb?: SmbShare | null) {
  state.workDir = dir;
  state.workNfs = nfs ?? null;
  state.workSmb = smb ? { ...smb, password: smb.password ? encrypt(smb.password) : undefined } : null;
  saveNow();
}

export function getWorkNfs() { return state.workNfs ?? null; }

/** Saved SMB share with the password decrypted (server-side use only). */
export function getWorkSmb(): SmbShare | null {
  const s = state.workSmb;
  if (!s) return null;
  return { ...s, password: s.password ? decrypt(s.password) : undefined };
}

export const datastoreAccess = {
  all: () => Object.values(state.datastoreAccess ?? {}),
  get: (name: string) => state.datastoreAccess?.[name],
  set: (a: DatastoreAccess) => { state.datastoreAccess = { ...(state.datastoreAccess ?? {}), [a.datastore]: a }; saveNow(); },
  remove: (name: string) => { if (state.datastoreAccess) delete state.datastoreAccess[name]; saveNow(); },
};

export function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveNow, 500);
}

export function saveNow() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  for (const job of state.jobs) if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
  const tmp = stateFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}

export function listSources(): SourceConnection[] {
  return (state.sources ?? []).map((c) => ({ ...c, password: decrypt(c.password) }));
}

export function getSource(id: string): SourceConnection | undefined {
  const c = state.sources?.find((x) => x.id === id);
  return c ? { ...c, password: decrypt(c.password) } : undefined;
}

export function setSource(c: SourceConnection) {
  const stored: StoredSource = { ...c, password: encrypt(c.password) };
  const list = state.sources ?? [];
  const i = list.findIndex((x) => x.id === c.id);
  if (i === -1) list.push(stored); else list[i] = stored;
  state.sources = list;
  saveNow();
}

export function removeSource(id: string) {
  state.sources = (state.sources ?? []).filter((x) => x.id !== id);
  if (state.workers) delete state.workers[id];
  saveNow();
}

export function publicSources() {
  return (state.sources ?? []).map(({ password: _p, ...c }) => ({ ...c, hasPassword: true }));
}

export const worker = {
  all: () => Object.values(state.workers ?? {}),
  get: (sourceId: string) => state.workers?.[sourceId] ?? null,
  setAll: (list: WorkerRef[]) => { state.workers = Object.fromEntries(list.map((w) => [w.sourceId, w])); saveNow(); },
  tempDiskDatastore: () => state.tempDiskDatastore ?? null,
  setTempDiskDatastore: (ds: string | null) => { state.tempDiskDatastore = ds; saveNow(); },
};

export const kitActive = {
  get: (kind: 'kit' | 'virtio') => state.kitActive?.[kind],
  set: (kind: 'kit' | 'virtio', id: string | undefined) => { state.kitActive = { ...(state.kitActive ?? {}), [kind]: id }; saveNow(); },
};

/**
 * End of a project: every saved secret goes. Connections keep their host names (job history refers to them)
 * but lose their passwords; guest accounts and HVM hosts are removed.
 */
export function forgetSecrets() {
  const n = { sources: 0, guest: (state.guestAccounts ?? []).length, hvm: (state.hvmHosts ?? []).length, vme: !!state.vme, smb: !!state.workSmb?.password };
  for (const s of state.sources ?? []) { if (s.password) n.sources++; s.password = encrypt(''); }
  if (state.vme) state.vme = { ...state.vme, token: undefined, password: undefined };
  state.guestAccounts = [];
  state.hvmHosts = [];
  if (state.workSmb) state.workSmb = { ...state.workSmb, password: undefined };
  for (const x of state.importShares ?? []) x.password = undefined;
  saveNow();
  return n;
}

/** Everything the settings file carries, secrets decrypted. Jobs, the work folder and kit versions stay on the worker. */
export function exportSettings(): SettingsData {
  return {
    sources: listSources(),
    vme: getVme() ?? null,
    guestAccounts: guestAccounts.all(),
    hvmHosts: hvmHosts.all(),
    tlsPins: { ...(state.tlsPins ?? {}) },
    knownHosts: { ...(state.knownHosts ?? {}) },
    engine: { ...(state.engine ?? {}) },
    datastoreAccess: Object.values(state.datastoreAccess ?? {}),
    tempDiskDatastore: state.tempDiskDatastore ?? null,
    importShares: imports.shares(),
    lastTarget: state.lastTarget ?? null,
    lastOptions: state.lastOptions ?? null,
  };
}

/** Replaces the connections and settings with those of a settings file (checked by openSettings). */
export function importSettings(d: SettingsData) {
  state.sources = d.sources.map((c) => ({ ...c, password: encrypt(c.password) }));
  state.vme = d.vme ? { ...d.vme, token: d.vme.token ? encrypt(d.vme.token) : undefined, password: d.vme.password ? encrypt(d.vme.password) : undefined } : undefined;
  state.guestAccounts = d.guestAccounts.map((a) => ({ ...a, password: encrypt(a.password) }));
  state.hvmHosts = d.hvmHosts.map((h) => ({ ...h, password: encrypt(h.password) }));
  state.tlsPins = { ...(d.tlsPins ?? {}) };
  state.knownHosts = { ...(d.knownHosts ?? {}) };
  state.engine = { ...(d.engine ?? {}) };
  state.datastoreAccess = Object.fromEntries(d.datastoreAccess.map((a) => [a.datastore, a]));
  state.tempDiskDatastore = d.tempDiskDatastore ?? null;
  state.importShares = (d.importShares ?? []).map((x) => ({ ...x, password: x.password ? encrypt(x.password) : undefined }));
  state.lastTarget = d.lastTarget ?? undefined;
  state.lastOptions = d.lastOptions ?? undefined;
  // The worker VM found per source belongs to the old connections.
  state.workers = {};
  saveNow();
  return { sources: state.sources.length, vme: !!state.vme, guestAccounts: state.guestAccounts.length, hvmHosts: state.hvmHosts.length };
}

export const engineSettings = {
  get: (): EngineSettings => ({ ...DEFAULT_ENGINE_SETTINGS, ...(state.engine ?? {}) }),
  set: (patch: Partial<EngineSettings>) => { state.engine = { ...(state.engine ?? {}), ...patch }; saveNow(); },
};

export const guestAccounts = {
  all: (): GuestAccount[] => (state.guestAccounts ?? []).map((a) => ({ ...a, password: decrypt(a.password) })),
  get: (id: string): GuestAccount | undefined => guestAccounts.all().find((a) => a.id === id),
  public: () => (state.guestAccounts ?? []).map(({ password: _p, ...a }) => a),
  set: (a: GuestAccount) => {
    const list = state.guestAccounts ?? [];
    const stored = { ...a, password: encrypt(a.password) };
    const i = list.findIndex((x) => x.id === a.id);
    if (i === -1) list.push(stored); else list[i] = stored;
    state.guestAccounts = list;
    saveNow();
  },
  remove: (id: string) => { state.guestAccounts = (state.guestAccounts ?? []).filter((a) => a.id !== id); saveNow(); },
};

export const hvmHosts = {
  all: (): HvmHost[] => (state.hvmHosts ?? []).map((h) => ({ ...h, password: decrypt(h.password) })),
  get: (id: string): HvmHost | undefined => hvmHosts.all().find((h) => h.id === id),
  public: () => (state.hvmHosts ?? []).map(({ password: _p, ...h }) => ({ ...h, fingerprint: knownHosts.get(h.host, h.port)?.fingerprint })),
  set: (h: HvmHost) => {
    const list = state.hvmHosts ?? [];
    const stored = { ...h, password: encrypt(h.password) };
    const i = list.findIndex((x) => x.id === h.id);
    if (i === -1) list.push(stored); else list[i] = stored;
    state.hvmHosts = list;
    saveNow();
  },
  remove: (id: string) => { state.hvmHosts = (state.hvmHosts ?? []).filter((h) => h.id !== id); saveNow(); },
};

/** SSH host keys, pinned the first time a host is reached. A changed key is refused until it is forgotten. */
export const tlsPins = {
  get: (key: string) => state.tlsPins?.[key],
  set: (key: string, fingerprint: string) => { state.tlsPins = { ...(state.tlsPins ?? {}), [key]: fingerprint }; saveNow(); },
  removeHost: (host: string) => {
    for (const k of Object.keys(state.tlsPins ?? {})) if (k.startsWith(`${host}:`)) delete state.tlsPins![k];
    saveNow();
  },
};

export const knownHosts = {
  get: (host: string, port: number) => state.knownHosts?.[`${host}:${port}`],
  pin: (host: string, port: number, fingerprint: string) => {
    state.knownHosts = { ...(state.knownHosts ?? {}), [`${host}:${port}`]: { fingerprint, firstSeen: new Date().toISOString() } };
    saveNow();
  },
  forget: (host: string, port: number) => { if (state.knownHosts) delete state.knownHosts[`${host}:${port}`]; saveNow(); },
};

/** Import library: shares mounted read-only for OVA/OVF/VMDK files, and the VM settings given for lone VMDKs. */
export const imports = {
  shares: (): ImportShare[] => (state.importShares ?? []).map((x) => ({ ...x, password: x.password ? decrypt(x.password) : undefined })),
  publicShares: () => (state.importShares ?? []).map(({ password, ...x }) => ({ ...x, hasPassword: !!password })),
  share: (id: string) => imports.shares().find((x) => x.id === id),
  setShare: (x: ImportShare) => {
    const list = state.importShares ?? [];
    const stored = { ...x, password: x.password ? encrypt(x.password) : undefined };
    const i = list.findIndex((y) => y.id === x.id);
    if (i === -1) list.push(stored); else list[i] = stored;
    state.importShares = list;
    saveNow();
  },
  removeShare: (id: string) => { state.importShares = (state.importShares ?? []).filter((x) => x.id !== id); saveNow(); },
  spec: (id: string): ImportSpec | undefined => state.importSpecs?.[id],
  setSpec: (id: string, spec: ImportSpec | null) => {
    const all = { ...(state.importSpecs ?? {}) };
    if (spec) all[id] = spec; else delete all[id];
    state.importSpecs = all;
    saveNow();
  },
};

export const leases = {
  all: () => state.leases ?? [],
  add: (l: DiskLease) => { state.leases = [...(state.leases ?? []), l]; saveNow(); },
  update: (id: string, patch: Partial<DiskLease>) => {
    const l = state.leases?.find((x) => x.id === id);
    if (l) { Object.assign(l, patch); saveNow(); }
  },
  remove: (id: string) => { state.leases = (state.leases ?? []).filter((x) => x.id !== id); saveNow(); },
};

export function getVme(): VmeConnection | undefined {
  if (!state.vme) return undefined;
  const v = state.vme;
  return { ...v, token: v.token ? decrypt(v.token) : undefined, password: v.password ? decrypt(v.password) : undefined };
}

export function setVme(c: VmeConnection) {
  state.vme = {
    ...c,
    token: c.token ? encrypt(c.token) : undefined,
    password: c.password ? encrypt(c.password) : undefined,
  };
  saveNow();
}

/** Connection info safe to send to the browser (no secrets). */
export function publicConnections() {
  const vme = state.vme;
  return {
    sources: publicSources(),
    vme: vme ? { url: vme.url, authMode: vme.authMode, username: vme.username, allowSelfSigned: vme.allowSelfSigned, hasSecret: true } : null,
  };
}

export const jobs = {
  all: () => state.jobs,
  get: (id: string) => state.jobs.find((j) => j.id === id),
  add: (j: MigrationJob) => { state.jobs.unshift(j); saveSoon(); },
  remove: (id: string) => { state.jobs = state.jobs.filter((j) => j.id !== id); saveSoon(); },
};

export function rememberDefaults(target: TargetSpec, options: JobOptions) {
  state.lastTarget = target;
  state.lastOptions = options;
  saveSoon();
}

export function getDefaults() {
  return { target: state.lastTarget ?? null, options: state.lastOptions ?? null };
}

/** How disks on this datastore are read: mounted NFS when configured, else vCenter download. */
export function readModeFor(datastore: string): 'vcenter' | 'mount' {
  return state.datastoreAccess?.[datastore]?.mode === 'mount' ? 'mount' : 'vcenter';
}
