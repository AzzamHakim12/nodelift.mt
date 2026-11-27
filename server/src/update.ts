/**
 * Signed update bundles (.nlu). A bundle is a tar with nodelift-update/manifest.json, manifest.sig (Ed25519 over the
 * manifest bytes, base64) and payload.tar.gz (the built app). The manifest carries the payload's SHA-256, so one
 * signature covers everything. Only keys in the release-keys folders are trusted.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';

const run = promisify(execFile);

export const APP_ROOT = path.resolve(import.meta.dirname, '../..');
export const UPDATE_DIR = path.resolve(config.dataDir, '..', 'update');
export const INCOMING = path.join(UPDATE_DIR, 'incoming.nlu');
export const BACKUP_DIR = path.join(UPDATE_DIR, 'backups');
export const BUNDLE_LIMIT = 600 * 1024 * 1024;
const PREFIX = 'nodelift-update';

export interface Manifest {
  format: number;
  product: string;
  version: string;
  builtAt: string;
  nodeMajor: number;
  platform: string;
  arch: string;
  payloadSha256: string;
  payloadBytes: number;
  changes: string[];
}

export interface BundleInfo {
  version: string;
  current: string;
  builtAt: string;
  changes: string[];
  signedBy: string;
  sizeBytes: number;
  direction: 'newer' | 'same' | 'older';
}

export interface UpdateStatus {
  state: 'idle' | 'starting' | 'running' | 'done' | 'failed' | 'rolled-back';
  mode?: 'install' | 'rollback';
  step?: string;
  from?: string;
  to?: string;
  startedAt?: string;
  updatedAt?: string;
  message?: string;
}

export interface HistoryEntry { at: string; mode: 'install' | 'rollback'; from: string; to: string; result: string; message?: string }
export interface BackupEntry { id: string; version: string; createdAt: string; sizeBytes: number }

export function currentVersion(): string {
  try { return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'server', 'package.json'), 'utf8')).version as string; } catch { return ''; }
}

function keyDirs() {
  return [process.env.VMM_RELEASE_KEYS_DIR, path.join(APP_ROOT, 'release-keys'), '/etc/vme-migrator/release-keys'].filter((d): d is string => !!d);
}

/** Public keys allowed to sign bundles: PEM files ending in .pub. */
export function releaseKeys(): Array<{ name: string; key: crypto.KeyObject }> {
  const out: Array<{ name: string; key: crypto.KeyObject }> = [];
  for (const dir of keyDirs()) {
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.pub')).sort(); } catch { continue; }
    for (const f of names) {
      try {
        const key = crypto.createPublicKey(fs.readFileSync(path.join(dir, f)));
        // The same key under two names (renamed in the app, old copy in /etc) is listed once, by its first name.
        const der = key.export({ type: 'spki', format: 'der' });
        if (key.asymmetricKeyType === 'ed25519' && !out.some((k) => k.name === f || k.key.export({ type: 'spki', format: 'der' }).equals(der))) out.push({ name: f, key });
      } catch { /* not a usable key: ignored */ }
    }
  }
  return out;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

async function sha256OfMember(file: string, member: string): Promise<{ hash: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const p = spawn('tar', ['-xOf', file, member], { stdio: ['ignore', 'pipe', 'pipe'] });
    const h = crypto.createHash('sha256');
    let bytes = 0;
    let err = '';
    p.stdout.on('data', (c: Buffer) => { h.update(c); bytes += c.length; });
    p.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ hash: h.digest('hex'), bytes }) : reject(new Error(err.trim() || `tar exited with ${code}`))));
  });
}

/** Checks a bundle without unpacking the app. Throws an Error with a message meant for the user. */
export async function verifyBundle(file: string): Promise<BundleInfo> {
  const keys = releaseKeys();
  if (!keys.length) throw new Error('No release key is installed, so no update can be trusted. Put the public key (.pub) in /etc/vme-migrator/release-keys/.');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nlu-'));
  try {
    try {
      await run('tar', ['-xf', file, '-C', tmp, `${PREFIX}/manifest.json`], { timeout: 60_000 });
    } catch {
      throw new Error('This is not a Nodelift update bundle (.nlu), or it is damaged.');
    }
    try {
      await run('tar', ['-xf', file, '-C', tmp, `${PREFIX}/manifest.sig`], { timeout: 60_000 });
    } catch {
      throw new Error('The bundle is not signed. Sign it with: node scripts/sign-update.mjs <file.nlu> <private.key>');
    }
    const raw = fs.readFileSync(path.join(tmp, PREFIX, 'manifest.json'));
    const sig = Buffer.from(fs.readFileSync(path.join(tmp, PREFIX, 'manifest.sig'), 'utf8').trim(), 'base64');
    const signer = keys.find((k) => crypto.verify(null, raw, k.key, sig));
    if (!signer) throw new Error('The signature does not match any installed release key. The bundle was changed after signing, or it was signed with another key.');
    const m = JSON.parse(raw.toString('utf8')) as Manifest;
    if (m.format !== 1 || m.product !== 'vme-migrator') throw new Error('The bundle is not for Nodelift Migration Tools.');
    if (m.platform !== process.platform || m.arch !== process.arch) throw new Error(`The bundle is built for ${m.platform}-${m.arch}; this machine is ${process.platform}-${process.arch}.`);
    const major = Number(process.versions.node.split('.')[0]);
    if (m.nodeMajor !== major) throw new Error(`The bundle needs Node.js ${m.nodeMajor}; this machine runs Node.js ${process.versions.node}.`);
    const p = await sha256OfMember(file, `${PREFIX}/payload.tar.gz`);
    if (p.hash !== m.payloadSha256 || p.bytes !== m.payloadBytes) throw new Error('The app inside the bundle does not match its signed checksum. Download the bundle again.');
    const current = currentVersion();
    const c = compareVersions(m.version, current);
    return {
      version: m.version, current, builtAt: m.builtAt, changes: m.changes ?? [], signedBy: signer.name,
      sizeBytes: fs.statSync(file).size, direction: c > 0 ? 'newer' : c === 0 ? 'same' : 'older',
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function readStatus(): UpdateStatus {
  try { return JSON.parse(fs.readFileSync(path.join(UPDATE_DIR, 'status.json'), 'utf8')) as UpdateStatus; } catch { return { state: 'idle' }; }
}

/** An update counts as running while its status was written in the last 15 minutes. */
export function updateRunning(): boolean {
  const s = readStatus();
  if (s.state !== 'running' && s.state !== 'starting') return false;
  return Date.now() - Date.parse(s.updatedAt ?? s.startedAt ?? '') < 15 * 60_000;
}

export function readHistory(): HistoryEntry[] {
  try {
    return fs.readFileSync(path.join(UPDATE_DIR, 'history.jsonl'), 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) as HistoryEntry; } catch { return null; } })
      .filter((x): x is HistoryEntry => !!x).reverse().slice(0, 20);
  } catch { return []; }
}

export function listBackups(): BackupEntry[] {
  let names: string[] = [];
  try { names = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.tar.gz')); } catch { return []; }
  return names.map((f) => {
    const p = path.join(BACKUP_DIR, f);
    let meta: { version?: string; createdAt?: string } = {};
    try { meta = JSON.parse(fs.readFileSync(p.replace(/\.tar\.gz$/, '.json'), 'utf8')); } catch { /* name only */ }
    const st = fs.statSync(p);
    return { id: f, version: meta.version ?? '?', createdAt: meta.createdAt ?? st.mtime.toISOString(), sizeBytes: st.size };
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function writeStatus(s: UpdateStatus) {
  fs.mkdirSync(UPDATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(UPDATE_DIR, 'status.json'), JSON.stringify(s));
}

/**
 * Starts apply-update.sh in its own transient systemd unit, so it keeps running while it stops and restarts this
 * service. The script is copied out of the app folder first because the update replaces that folder.
 */
export async function startApply(args: string[], mode: 'install' | 'rollback', to: string) {
  const now = new Date().toISOString();
  writeStatus({ state: 'starting', mode, step: 'verify', from: currentVersion(), to, startedAt: now, updatedAt: now });
  if (config.mock) { simulate(mode, to); return; }
  const script = path.join(UPDATE_DIR, 'apply-update.sh');
  fs.copyFileSync(path.join(APP_ROOT, 'scripts', 'apply-update.sh'), script);
  fs.chmodSync(script, 0o700);
  await run('systemd-run', [
    `--unit=nodelift-update-${Date.now()}`, '--collect', '--quiet',
    `--setenv=NODELIFT_APP_DIR=${APP_ROOT}`, `--setenv=NODELIFT_STATE_DIR=${path.dirname(UPDATE_DIR)}`, `--setenv=NODELIFT_PORT=${config.port}`,
    '/bin/bash', script, ...args,
  ], { timeout: 30_000 });
}

/** Demo mode: the same status sequence without touching the app. */
function simulate(mode: 'install' | 'rollback', to: string) {
  const steps = mode === 'install' ? ['verify', 'backup', 'stop', 'install', 'start', 'check'] : ['backup', 'stop', 'restore', 'start', 'check'];
  const from = currentVersion();
  const startedAt = new Date().toISOString();
  steps.forEach((step, i) => setTimeout(() => writeStatus({ state: 'running', mode, step, from, to, startedAt, updatedAt: new Date().toISOString() }), 400 + i * 1200));
  setTimeout(() => {
    writeStatus({ state: 'done', mode, step: 'check', from, to, startedAt, updatedAt: new Date().toISOString(), message: 'Demo mode: nothing was installed.' });
    fs.appendFileSync(path.join(UPDATE_DIR, 'history.jsonl'), JSON.stringify({ at: new Date().toISOString(), mode, from, to, result: 'done', message: 'demo' }) + '\n');
    if (mode === 'install') fs.rmSync(INCOMING, { force: true });
  }, 400 + steps.length * 1200);
}
