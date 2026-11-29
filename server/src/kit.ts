import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { DRIVER_FILE, KIT_FILE_INFO, kitFileInfo, SCRIPT_FILES, type KitKind, type KitVersion, type KitVersionFile } from './kitinfo.js';
import { kitActive } from './store.js';
import { pythonBin } from './winfix.js';

export type { KitKind, KitVersion } from './kitinfo.js';

// Versions of the precheck kit (scripts) and of the virtio-win guest tools, kept side by side so a newer
// upload never overwrites the one that works. One version of each is active; the files bundled with the app
// are version "bundled" and stay available as the fallback. A kit version may hold only some scripts: the
// rest come from the bundled kit.

const BUNDLED = 'bundled';
const MAX_UPLOAD = 300 * 1024 * 1024;
export const kitUploadLimit = MAX_UPLOAD;

const root = () => path.resolve(config.dataDir, '..', 'kit-versions');
const dirOf = (kind: KitKind, id: string) => {
  // Ids are made by newId(): letters and digits only, so a request cannot point outside the kit folder.
  if (!/^[a-z0-9]+$/.test(id)) throw new Error('That version no longer exists.');
  return path.join(root(), kind, id);
};
const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The bundled file, or the copy an admin placed in the override folder (kept from 0.5 for compatibility). */
function bundledPath(file: string) {
  const own = path.join(config.precheckKitOverride, file);
  if (fs.existsSync(own)) return own;
  const bundled = path.join(config.precheckKit, file);
  return fs.existsSync(bundled) ? bundled : null;
}

function fileEntry(p: string, name: string): KitVersionFile {
  return { name, bytes: fs.statSync(p).size, sha256: sha256(p) };
}

// Hashing the 30 MB driver package on every status call would be wasteful; cache by path and mtime.
const hashCache = new Map<string, { mtime: number; entry: KitVersionFile; version?: string }>();
function cachedEntry(p: string, name: string) {
  const mtime = fs.statSync(p).mtimeMs;
  const c = hashCache.get(p);
  if (c && c.mtime === mtime) return c;
  const entry = fileEntry(p, name);
  const next = { mtime, entry, version: name === DRIVER_FILE ? exeVersion(fs.readFileSync(p)) : undefined };
  hashCache.set(p, next);
  return next;
}

function bundledVersion(kind: KitKind): KitVersion {
  if (kind === 'virtio') {
    const p = bundledPath(DRIVER_FILE);
    const c = p ? cachedEntry(p, DRIVER_FILE) : null;
    return { id: BUNDLED, kind, label: c?.version ? `virtio-win ${c.version} (bundled)` : 'Bundled with the app', source: 'bundled', files: c ? [c.entry] : [] };
  }
  const files = SCRIPT_FILES.map((n) => ({ n, p: bundledPath(n) })).filter((x) => x.p).map((x) => cachedEntry(x.p!, x.n).entry);
  return { id: BUNDLED, kind, label: 'Bundled with the app', source: 'bundled', files };
}

function readMeta(kind: KitKind, id: string): KitVersion | null {
  try { return JSON.parse(fs.readFileSync(path.join(dirOf(kind, id), 'meta.json'), 'utf8')) as KitVersion; } catch { return null; }
}

export function listVersions(kind: KitKind): KitVersion[] {
  let ids: string[] = [];
  try { ids = fs.readdirSync(path.join(root(), kind)); } catch { /* nothing uploaded yet */ }
  const uploaded = ids.map((id) => readMeta(kind, id)).filter((v): v is KitVersion => !!v)
    .sort((a, b) => (b.addedAt ?? '').localeCompare(a.addedAt ?? ''));
  return [...uploaded, bundledVersion(kind)];
}

export function activeVersion(kind: KitKind): KitVersion {
  const id = kitActive.get(kind);
  return (id && id !== BUNDLED ? readMeta(kind, id) : null) ?? bundledVersion(kind);
}

/** The path the tool uses for a kit file: the active version's copy, else the bundled one. */
export function resolveKitFile(file: string): { path: string; from: KitVersion } | null {
  const kind: KitKind = file === DRIVER_FILE ? 'virtio' : 'kit';
  const v = activeVersion(kind);
  if (v.source === 'upload' && v.files.some((f) => f.name === file)) {
    const p = path.join(dirOf(kind, v.id), file);
    if (fs.existsSync(p)) return { path: p, from: v };
  }
  const p = bundledPath(file);
  return p ? { path: p, from: bundledVersion(kind) } : null;
}

/** Labels of the active versions, written to each job so a report shows what a VM was prepared with. */
export function activeLabels() {
  return { kit: activeVersion('kit').label, virtio: activeVersion('virtio').label };
}

export function activate(kind: KitKind, id: string) {
  if (id !== BUNDLED && !readMeta(kind, id)) throw new Error('That version no longer exists.');
  if (id === BUNDLED && !bundledVersion(kind).files.length) throw new Error('The app has no bundled files of this kind.');
  kitActive.set(kind, id === BUNDLED ? undefined : id);
  return activeVersion(kind);
}

export function removeVersion(kind: KitKind, id: string) {
  if (id === BUNDLED) throw new Error('The bundled version comes with the app and cannot be removed.');
  if (activeVersion(kind).id === id) throw new Error('This version is in use. Make another version active first.');
  if (!readMeta(kind, id)) throw new Error('That version no longer exists.');
  fs.rmSync(dirOf(kind, id), { recursive: true, force: true });
}

/** ProductVersion from the version resource (UTF-16) of a Windows installer, e.g. 0.1.285. */
export function exeVersion(buf: Buffer): string | undefined {
  for (const off of [0, 1]) {
    const m = /ProductVersion\0+([0-9]+(?:\.[0-9]+){1,3})/.exec(buf.subarray(off).toString('utf16le'));
    if (m) return m[1];
  }
  return undefined;
}

/** "vme-migration-kit_1_2.zip" -> "Kit 1.2". */
function labelFromName(name: string) {
  const m = /(\d+)[._-](\d+)(?:[._-](\d+))?/.exec(name);
  return m ? `Kit ${[m[1], m[2], m[3]].filter(Boolean).join('.')}` : '';
}

function newId() { return `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`; }

function sameFiles(a: KitVersionFile[], b: KitVersionFile[]) {
  const key = (l: KitVersionFile[]) => l.map((f) => `${f.name}:${f.sha256}`).sort().join('|');
  return key(a) === key(b);
}

/** Save files (already in `staging`, named as in the kit) as a new version, unless an identical one exists. */
function saveVersion(kind: KitKind, staging: string, names: string[], label: string, note?: string): { version: KitVersion; existed: boolean } {
  const files = names.map((n) => fileEntry(path.join(staging, n), n));
  const same = listVersions(kind).find((v) => sameFiles(v.files, files));
  if (same) return { version: same, existed: true };
  const id = newId();
  const dir = dirOf(kind, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const n of names) fs.copyFileSync(path.join(staging, n), path.join(dir, n));
  const version: KitVersion = { id, kind, label, source: 'upload', addedAt: new Date().toISOString(), note, files };
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(version, null, 2));
  return { version, existed: false };
}

// Only known file names leave the zip, flattened (any folder inside the zip is ignored), with a size cap.
const UNZIP = `
import json, os, sys, zipfile
src, out, allowed, cap = sys.argv[1], sys.argv[2], set(json.loads(sys.argv[3])), int(sys.argv[4])
got, total = [], 0
with zipfile.ZipFile(src) as z:
    for i in z.infolist():
        base = i.filename.replace('\\\\', '/').rsplit('/', 1)[-1]
        if i.is_dir() or base not in allowed or base in got:
            continue
        total += i.file_size
        if total > cap:
            print(json.dumps({"ok": False, "error": "the zip unpacks to more than the size limit"})); sys.exit(0)
        with z.open(i) as f, open(os.path.join(out, base), "wb") as w:
            w.write(f.read())
        got.append(base)
print(json.dumps({"ok": True, "files": got}))
`;

function unzipKnown(zip: string, out: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const p = spawn(pythonBin, ['-I', '-c', UNZIP, zip, out, JSON.stringify(KIT_FILE_INFO.map((f) => f.name)), String(MAX_UPLOAD)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let o = ''; let e = '';
    p.stdout.on('data', (d) => (o += d));
    p.stderr.on('data', (d) => (e += d));
    p.on('error', reject);
    p.on('close', () => {
      try {
        const r = JSON.parse(o.trim().split('\n').pop() ?? '') as { ok: boolean; files?: string[]; error?: string };
        return r.ok ? resolve(r.files ?? []) : reject(new Error(`Could not read the zip: ${r.error}`));
      } catch { reject(new Error(`Could not read the zip: ${(e.trim().split('\n').pop() ?? 'not a zip file')}`)); }
    });
  });
}

export interface UploadResult { added: Array<{ kind: KitKind; version: KitVersion; existed: boolean }> }

/**
 * Turn an uploaded file into versions:
 *  - a kit zip: its scripts become a kit version; a virtio-win guest tools exe inside becomes a driver version
 *  - one script with a kit file name: a kit version made of the active one plus that script
 *  - a virtio-win guest tools .exe: a driver version
 * Nothing becomes active by itself.
 */
export async function addUpload(tmp: string, originalName: string, label?: string): Promise<UploadResult> {
  const name = path.basename(originalName);
  const ext = path.extname(name).toLowerCase();
  const staging = fs.mkdtempSync(path.join(uploadDir(), '.upload-'));
  const added: UploadResult['added'] = [];
  const typed = (label ?? '').trim().slice(0, 60);
  try {
    if (ext === '.zip') {
      const got = await unzipKnown(tmp, staging);
      const scripts = got.filter((n) => n !== DRIVER_FILE);
      if (!got.length) throw new Error(`No kit files in ${name}. The zip must contain the kit scripts under their usual names.`);
      if (scripts.length) added.push({ kind: 'kit', ...saveVersion('kit', staging, scripts, typed || labelFromName(name) || `Kit uploaded ${new Date().toISOString().slice(0, 10)}`, `From ${name}`) });
      if (got.includes(DRIVER_FILE)) {
        const ver = exeVersion(fs.readFileSync(path.join(staging, DRIVER_FILE)));
        added.push({ kind: 'virtio', ...saveVersion('virtio', staging, [DRIVER_FILE], ver ? `virtio-win ${ver}` : `virtio-win from ${name}`, `From ${name}`) });
      }
    } else if (ext === '.exe') {
      const buf = fs.readFileSync(tmp);
      const ver = exeVersion(buf);
      if (!buf.includes(Buffer.from('virtio', 'utf16le')) && !buf.includes('virtio')) {
        throw new Error(`${name} does not look like the virtio-win guest tools installer (virtio-win-guest-tools.exe).`);
      }
      fs.copyFileSync(tmp, path.join(staging, DRIVER_FILE));
      added.push({ kind: 'virtio', ...saveVersion('virtio', staging, [DRIVER_FILE], typed || (ver ? `virtio-win ${ver}` : `virtio-win uploaded ${new Date().toISOString().slice(0, 10)}`), `From ${name}`) });
    } else if (ext === '.sh' || ext === '.ps1') {
      const info = kitFileInfo(name);
      if (!info || name === DRIVER_FILE) throw new Error(`${name} is not a kit file name. Upload the script under its kit name, or the whole kit as a zip.`);
      const base = activeVersion('kit');
      const names = new Set<string>([name]);
      if (base.source === 'upload') {
        for (const f of base.files) if (f.name !== name) { fs.copyFileSync(path.join(dirOf('kit', base.id), f.name), path.join(staging, f.name)); names.add(f.name); }
      }
      fs.copyFileSync(tmp, path.join(staging, name));
      added.push({ kind: 'kit', ...saveVersion('kit', staging, [...names], typed || `${base.label}, newer ${info.purpose.split(':')[0]} script`, `${name} replaced on top of ${base.label}`) });
    } else {
      throw new Error('Upload a kit .zip, one kit script (.sh or .ps1), or virtio-win-guest-tools.exe.');
    }
    return { added };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function uploadDir() {
  fs.mkdirSync(root(), { recursive: true });
  return root();
}
