import fs from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { fetch } from 'undici';
import { dispatcher, request } from './http.js';
import { txt, VimClient, type GuestOps, type WarmOps, type WorkerOps } from './vim.js';
import type { SourceConnection, VcDatastore, VmDetail, VmSummary } from './types.js';

export type ProgressFn = (doneBytes: number, totalBytes: number) => void;

/** HTTPS access to one datastore file through the /folder endpoint (Basic auth). */
export interface FileAccess {
  url: string;
  username: string;
  password: string;
  allowSelfSigned: boolean;
  host: string;
}

export interface SourceApi {
  readonly conn: SourceConnection;
  test(): Promise<string>;
  listVms(): Promise<VmSummary[]>;
  listDatastores(): Promise<VcDatastore[]>;
  getVm(id: string): Promise<VmDetail>;
  getPowerState(id: string): Promise<VmSummary['powerState']>;
  shutdownGuest(id: string): Promise<void>;
  powerOff(id: string): Promise<void>;
  powerOn(id: string): Promise<void>;
  fileAccess(datacenter: string, datastore: string, path: string): FileAccess;
  downloadFile(datacenter: string, datastore: string, path: string, dest: string, onProgress: ProgressFn, signal: AbortSignal): Promise<number>;
  /** Whether /folder answers byte-range requests for this file (needed for streaming). */
  probeRange(datacenter: string, datastore: string, path: string): Promise<{ ok: boolean; size?: number; reason?: string }>;
  workerOps(): WorkerOps;
  guest(): GuestOps;
  /** Snapshots and CBT for warm migration; missing for sources that cannot do it. */
  warm?(): WarmOps;
}

export function folderUrl(host: string, datacenter: string, datastore: string, path: string) {
  const encodedPath = path.split('/').map(encodeURIComponent).join('/');
  return `https://${host}/folder/${encodedPath}?dcPath=${encodeURIComponent(datacenter)}&dsName=${encodeURIComponent(datastore)}`;
}

const basic = (fa: FileAccess) => 'Basic ' + Buffer.from(`${fa.username}:${fa.password}`).toString('base64');

export async function downloadVia(fa: FileAccess, dest: string, onProgress: ProgressFn, signal: AbortSignal) {
  const res = await request(fa.url, { headers: { authorization: basic(fa) }, signal, long: true, allowSelfSigned: fa.allowSelfSigned });
  const total = Number(res.headers.get('content-length') ?? 0);
  let done = 0;
  let lastReport = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      done += chunk.length;
      const now = Date.now();
      if (now - lastReport > 1000) { lastReport = now; onProgress(done, total); }
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream), counter, fs.createWriteStream(dest), { signal });
  onProgress(done, total || done);
  return done;
}

export async function probeRangeVia(fa: FileAccess): Promise<{ ok: boolean; size?: number; reason?: string }> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 20_000);
  try {
    const res = await fetch(fa.url, {
      headers: { authorization: basic(fa), range: 'bytes=0-0' },
      dispatcher: dispatcher(fa.allowSelfSigned),
      signal: ac.signal,
    });
    await res.body?.cancel().catch(() => {});
    if (res.status === 206) {
      const size = Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? 0);
      return { ok: true, size };
    }
    if (res.status === 200) return { ok: false, reason: `${fa.host} does not serve byte ranges (HTTP 200 without Range).` };
    return { ok: false, reason: `${fa.host} answered HTTP ${res.status} to the Range check.` };
  } catch (e) {
    return { ok: false, reason: `Range check against ${fa.host} failed: ${(e as Error).message}` };
  } finally {
    clearTimeout(t);
  }
}

/**
 * ESXi host connected directly (root or a local account). Uses SOAP for
 * everything because ESXi has no vCenter REST API. /folder on ESXi always uses
 * the datacenter name "ha-datacenter".
 */
export class EsxiSource implements SourceApi {
  private vim: VimClient;
  private hostName = '';

  constructor(public readonly conn: SourceConnection) {
    this.vim = new VimClient(conn);
  }

  private async name() {
    if (!this.hostName) {
      const [h] = await this.vim.retrieve('HostSystem', ['name'], 'all');
      this.hostName = (h && txt(h.name)) || this.conn.host;
    }
    return this.hostName;
  }

  async test() {
    const a = await this.vim.about();
    if (a.apiType !== 'HostAgent') {
      throw new Error(`${this.conn.host} is ${a.fullName}, not ESXi. Add it as a vCenter.`);
    }
    return `Login OK. ${a.fullName}`;
  }

  async listVms() { return this.vim.listVms(this.conn.id, 'ha-datacenter', await this.name()); }
  async listDatastores() { return this.vim.listDatastores(); }
  async getVm(id: string) { return this.vim.getVm(this.conn.id, id, 'ha-datacenter', await this.name()); }
  getPowerState(id: string) { return this.vim.powerState(id); }
  shutdownGuest(id: string) { return this.vim.shutdownGuest(id); }
  powerOff(id: string) { return this.vim.powerOff(id); }
  powerOn(id: string) { return this.vim.powerOn(id); }

  fileAccess(_dc: string, datastore: string, path: string): FileAccess {
    const c = this.conn;
    return { url: folderUrl(c.host, 'ha-datacenter', datastore, path), username: c.username, password: c.password, allowSelfSigned: c.allowSelfSigned, host: c.host };
  }

  downloadFile(dc: string, ds: string, path: string, dest: string, onProgress: ProgressFn, signal: AbortSignal) {
    return downloadVia(this.fileAccess(dc, ds, path), dest, onProgress, signal);
  }

  probeRange(dc: string, ds: string, path: string) { return probeRangeVia(this.fileAccess(dc, ds, path)); }

  workerOps() { return this.vim; }
  guest() { return this.vim; }
  warm() { return this.vim; }
}
