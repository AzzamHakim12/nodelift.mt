/**
 * Worker settings as one file, for moving to a new worker and as a backup. The file holds the saved passwords and
 * tokens in clear inside, so the whole JSON is encrypted with a password the user chooses: scrypt, then AES-256-GCM.
 * Nothing in it depends on this worker's master.key.
 */
import crypto from 'node:crypto';
import { validateAccess } from './datastores.js';
import { importShareProblem } from './imports.js';
import type { DatastoreAccess, EngineSettings, GuestAccount, HvmHost, ImportShare, JobOptions, KnownHosts, SourceConnection, TargetSpec, VmeConnection } from './types.js';

export interface SettingsData {
  sources: SourceConnection[];
  vme: VmeConnection | null;      // the first VME, read by 0.9.14 and earlier
  vmes?: VmeConnection[];         // 0.9.15 and later: every VME Manager, each with id and name
  guestAccounts: GuestAccount[];
  hvmHosts: HvmHost[];
  tlsPins: Record<string, string>;
  knownHosts: KnownHosts;
  engine: Partial<EngineSettings>;
  datastoreAccess: DatastoreAccess[];
  tempDiskDatastore: string | null;
  importShares?: ImportShare[];   // 0.9.13 and later
  lastTarget: TargetSpec | null;
  lastOptions: JobOptions | null;
}

export interface SettingsFile { format: 'nodelift-settings'; version: 1; exported: string; from: { version: string; host: string }; data: SettingsData }

const MAGIC = 'nodelift-settings-encrypted';
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const MIN_FILE_PASSWORD = 10;

export function sealSettings(file: SettingsFile, password: string): string {
  if (password.length < MIN_FILE_PASSWORD) throw new Error(`The file password needs at least ${MIN_FILE_PASSWORD} characters.`);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(password, salt, 32, SCRYPT);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(MAGIC));
  const data = Buffer.concat([c.update(JSON.stringify(file), 'utf8'), c.final()]);
  const b = (x: Buffer) => x.toString('base64');
  return JSON.stringify({ format: MAGIC, version: 1, kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: b(salt) }, iv: b(iv), tag: b(c.getAuthTag()), data: b(data) }, null, 1) + '\n';
}

export function openSettings(text: string, password: string): SettingsFile {
  let env: { format?: string; version?: number; kdf?: { name?: string; N?: number; r?: number; p?: number; salt?: string }; iv?: string; tag?: string; data?: string };
  try { env = JSON.parse(text); } catch { throw new Error('This is not a Nodelift settings file.'); }
  if (env.format !== MAGIC || env.version !== 1 || env.kdf?.name !== 'scrypt') throw new Error('This is not a Nodelift settings file, or it comes from a newer version.');
  const { N, r, p } = env.kdf;
  // Fixed cost limits, so a crafted file cannot make the worker spend minutes or gigabytes deriving the key.
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N! > (1 << 17) || N! < 1024 || r! > 16 || p! > 4 || r! < 1 || p! < 1) {
    throw new Error('The settings file has unexpected key settings.');
  }
  let plain: string;
  try {
    const key = crypto.scryptSync(password, Buffer.from(env.kdf.salt ?? '', 'base64'), 32, { N, r, p, maxmem: 256 * 1024 * 1024 });
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv ?? '', 'base64'));
    d.setAAD(Buffer.from(MAGIC));
    d.setAuthTag(Buffer.from(env.tag ?? '', 'base64'));
    plain = Buffer.concat([d.update(Buffer.from(env.data ?? '', 'base64')), d.final()]).toString('utf8');
  } catch {
    throw new Error('Wrong file password, or the file was changed.');
  }
  const f = JSON.parse(plain) as SettingsFile;
  if (f.format !== 'nodelift-settings' || f.version !== 1 || !f.data) throw new Error('The settings file is not complete.');
  checkData(f.data);
  return f;
}

const str = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length < 4096;
const HOST = /^[A-Za-z0-9.:_-]+$/;

/** Refuses a file whose contents would not pass the same checks as the Connections forms. */
function checkData(d: SettingsData) {
  const bad = (what: string) => { throw new Error(`The settings file has an invalid ${what}.`); };
  if (!Array.isArray(d.sources) || !Array.isArray(d.guestAccounts) || !Array.isArray(d.hvmHosts) || !Array.isArray(d.datastoreAccess)) bad('layout');
  for (const s of d.sources) {
    if (!str(s.id) || !/^[A-Za-z0-9_-]+$/.test(s.id) || !['vcenter', 'esxi'].includes(s.kind) || !str(s.host) || !HOST.test(s.host) || !str(s.username) || typeof s.password !== 'string') bad('vCenter or ESXi connection');
  }
  if (d.vmes !== undefined && !Array.isArray(d.vmes)) bad('VME connection list');
  for (const v of [...(d.vme ? [d.vme] : []), ...(d.vmes ?? [])]) {
    if (!str(v.url) || !/^https:\/\//.test(v.url) || !['token', 'password'].includes(v.authMode)) bad('VME connection');
    if (v.id !== undefined && (!str(v.id) || !/^[A-Za-z0-9_-]+$/.test(v.id))) bad('VME connection id');
    if (v.name !== undefined && typeof v.name !== 'string') bad('VME connection name');
  }
  if (new Set((d.vmes ?? []).map((v) => v.id)).size !== (d.vmes ?? []).length) bad('VME connection list (duplicate id)');
  for (const a of d.guestAccounts) {
    if (!str(a.id) || !/^[A-Za-z0-9_-]+$/.test(a.id) || !str(a.name) || !['windows', 'linux'].includes(a.os) || !str(a.username) || !str(a.password)) bad('guest account');
  }
  for (const h of d.hvmHosts) {
    if (h.vmeId !== undefined && (!str(h.vmeId) || !/^[A-Za-z0-9_-]+$/.test(h.vmeId))) bad('HVM host');
    if (!str(h.id) || !/^[A-Za-z0-9_-]+$/.test(h.id) || !str(h.host) || !HOST.test(h.host) || !Number.isInteger(h.port) || h.port < 1 || h.port > 65535 || !str(h.username) || !str(h.password)) bad('HVM host');
  }
  for (const a of d.datastoreAccess) { const why = validateAccess(a); if (why) bad(`datastore read setting (${a.datastore}: ${why})`); }
  if (d.importShares !== undefined && !Array.isArray(d.importShares)) bad('import share list');
  for (const x of d.importShares ?? []) { if (importShareProblem(x)) bad(`import share (${importShareProblem(x)})`); }
  const pinMap = (m: unknown, ok: (v: unknown) => boolean) => typeof m === 'object' && m !== null && Object.entries(m).every(([k, v]) => /^[A-Za-z0-9.:_-]+:\d+$/.test(k) && ok(v));
  if (!pinMap(d.tlsPins ?? {}, (v) => typeof v === 'string' && /^[0-9A-F:]{95}$/.test(v))) bad('certificate pin');
  if (!pinMap(d.knownHosts ?? {}, (v) => typeof v === 'object' && v !== null && str((v as { fingerprint?: string }).fingerprint))) bad('SSH host key');
}
