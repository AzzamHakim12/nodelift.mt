export type {
  Compression, DatastoreAccess, DiskLease, EngineSettings, GuestNic, GuestPrecheckResult, ImportItem, ImportSpec, SpaceCheck, JobOptions, PrecheckMode, MigrationJob, ResolvedTransfer, SourceKind, StepId, TargetSpec, TransferMode,
  TransferPlan, VcDatastore, VmDetail, VmSummary, VmeCloudOptions, VmeOption, VmeTargetOptions, WorkTarget, WorkerRef,
} from '../../server/src/types';
import type { ConnTest, DiskLease, GuestPrecheckResult, ImportItem, ImportShare, ResolvedTransfer, SourceKind, WorkerRef } from '../../server/src/types';
export type { ConnTest, WarmRound, WarmState } from '../../server/src/types';
// Shared constants of the warm migration (types.ts has no imports, so it is safe in the browser bundle).
export { DEFAULT_SYNC_MINUTES, SYNC_MINUTES } from '../../server/src/types';
/** "15 min", "1 hour", "4 hours": the time between two warm syncs. */
export const syncEvery = (m: number) => (m < 60 ? `${m} min` : m === 60 ? '1 hour' : `${m / 60} hours`);

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check the vme-migrator service on the worker.');
  }
  const text = await res.text();
  let data: { error?: string } | undefined;
  try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event('vmm-unauthorized'));
    throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`);
  }
  return data as T;
}

/** Sends a file as the raw request body; the server streams it to disk. */
async function upload<T>(url: string, file: File): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file, credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, 'The upload did not reach the server. Check the connection and try again.');
  }
  const text = await res.text();
  let data: { error?: string } | undefined;
  try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event('vmm-unauthorized'));
    throw new ApiError(res.status, data?.error ?? (res.status === 413 ? 'The file is too large.' : `HTTP ${res.status}`));
  }
  return data as T;
}

/** POSTs JSON and returns the reply as a file to save (settings export). */
async function download(url: string, body: unknown): Promise<{ blob: Blob; name: string }> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check the vme-migrator service on the worker.');
  }
  if (!res.ok) {
    let data: { error?: string } | undefined;
    try { data = await res.json(); } catch { data = undefined; }
    if (res.status === 401) window.dispatchEvent(new Event('vmm-unauthorized'));
    throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'nodelift-settings.nlsettings';
  return { blob: await res.blob(), name };
}

export const api = {
  get: <T>(url: string) => call<T>('GET', url),
  post: <T>(url: string, body?: unknown) => call<T>('POST', url, body ?? {}),
  put: <T>(url: string, body: unknown) => call<T>('PUT', url, body),
  del: <T>(url: string) => call<T>('DELETE', url),
  upload,
  download,
};

export type PublicImportShare = Omit<ImportShare, 'password'> & { hasPassword: boolean; mounted: boolean };

export interface ImportsInfo {
  dir: string;
  freeBytes: number | null;
  chunkMax: number;
  items: ImportItem[];
  uploads: Array<{ id: string; name: string; size: number; received: number; started: string }>;
  shares: PublicImportShare[];
}

export interface PublicSource {
  id: string;
  kind: SourceKind;
  host: string;
  username: string;
  allowSelfSigned: boolean;
  hostAlias?: string;
  hasPassword: boolean;
  lastTest?: ConnTest;
}

/** A saved VME Manager as the browser sees it (no token or password). */
export interface PublicVme {
  id: string;
  name: string;
  url: string;
  authMode: 'token' | 'password';
  username?: string;
  allowSelfSigned: boolean;
  hasSecret: boolean;
  lastTest?: ConnTest;
}

/** Prefix of the source id that reads a saved VME Manager as a source (VME to VME). */
export const VME_SOURCE_PREFIX = 'vme:';
export const vmeSourceOf = (v: PublicVme): PublicSource => ({ id: `${VME_SOURCE_PREFIX}${v.id}`, kind: 'vme', host: v.name, username: '', allowSelfSigned: v.allowSelfSigned, hasPassword: v.hasSecret });

export interface ToolStatus {
  qemuImg: string | null;
  nbdkit: string | null;
  nbdkitCurl: boolean;
  nbdkitConnections: boolean;
  nbdkitRetry: boolean;
  mkfs: boolean;
  qemuZstd: boolean;
  root: boolean;
  winfix: boolean;
  winfixReason?: string;
  qemuNbd?: boolean;
  winrm?: boolean;
  v2v: boolean;
  v2vReason?: string;
  v2vSource?: string;
}

export interface PublicGuestAccount { id: string; name: string; os: 'windows' | 'linux'; username: string }

export interface KitFile { file: string; purpose: string; where: string; present: boolean; from: string; bytes: number; modified?: string }
export type { KitVersion, KitKind } from '../../server/src/kitinfo';
export type { VmeServer } from '../../server/src/vme';
import type { KitVersion } from '../../server/src/kitinfo';
export interface KitState {
  kit: KitVersion[];
  virtio: KitVersion[];
  active: { kit: string; virtio: string };
  activeIds: { kit: string; virtio: string };
  files: KitFile[];
}

export interface StatusInfo {
  mock: boolean;
  version: string;
  qemuImg: string;
  tools: ToolStatus;
  precheck: 'command' | 'not-integrated';
  workDir: string;
  maxParallel: number;
  workers: WorkerRef[];
  tempDiskDatastore: string | null;
  leases: DiskLease[];
  guestAccounts: PublicGuestAccount[];
  hvmHosts: PublicHvmHost[];
  precheckKit: { files: KitFile[] };
  importLibrary?: { items: number };
  connections: {
    sources: PublicSource[];
    vmes: PublicVme[];
    vme: PublicVme | null;   // the first VME Manager
  };
}

export interface PublicHvmHost { id: string; host: string; port: number; username: string; vmeId: string; fingerprint?: string; lastTest?: ConnTest }

export interface HvmTest {
  hostname: string; user: string; root: boolean; fingerprint: string;
  virsh: boolean; qemuImg: string | null; forwarding: boolean; domains: number; problems: string[];
}

export interface ToolkitRun {
  id: string;
  kind: 'precheck-before' | 'disks-before' | 'disks-after' | 'legacy-before' | 'legacy-after' | 'sles' | 'agent';
  mode: 'check' | 'fix' | 'preview' | 'apply' | 'rollback' | 'install';
  target: string;
  where: string;
  fixKeys?: string[];
  status: 'running' | 'done' | 'failed';
  startedAt: string;
  endedAt?: string;
  output: string;
  result?: GuestPrecheckResult;
  error?: string;
  hint?: string;
  hostKey?: { host: string; port: number };
  request?: Record<string, unknown>;
}

export const GiB = 1024 ** 3;
export const fmtGiB = (b: number) => `${(b / GiB).toFixed(b >= 100 * GiB ? 0 : 1)} GB`;

export function timeShort(iso?: string) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function duration(a?: string, b?: string) {
  if (!a) return '';
  const ms = (b ? Date.parse(b) : Date.now()) - Date.parse(a);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  if (h) return `${h} h ${m} min`;
  if (!m && !s) return '<1 s';
  return m ? `${m} min ${s} s` : `${s} s`;
}

export const SOURCE_KIND_LABEL: Record<SourceKind, string> = { vcenter: 'vCenter', esxi: 'ESXi', vme: 'VME Manager' };
export const sourceLabel = (s: Pick<PublicSource, 'id' | 'kind' | 'host'>) => (s.id === 'files' ? 'Import library (OVA, OVF, VMDK)' : `${s.host} (${SOURCE_KIND_LABEL[s.kind]})`);

export const TRANSFER_LABEL: Record<ResolvedTransfer, string> = {
  hotadd: 'HotAdd', stream: 'Stream', export: 'Export', mount: 'Mount NFS', file: 'Import library', ssh: 'Copy over SSH',
};

/** Read a per-browser preference; storage can be unavailable (private mode, blocked site data). */
export function loadPref(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

export function savePref(key: string, value: string) {
  try { window.localStorage.setItem(key, value); } catch { /* preference is not kept */ }
}
