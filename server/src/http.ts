import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import net from 'node:net';
import tls from 'node:tls';
import { Agent, buildConnector, fetch, type Dispatcher, type RequestInit, type Response } from 'undici';

/**
 * Certificates accepted with "Allow self-signed certificates" are pinned per host and port on first contact, the way
 * SSH pins host keys: a later connection with another certificate is refused until someone trusts it in Connections.
 */
export interface PinStore { get(key: string): string | undefined; set(key: string, fingerprint: string): void; removeHost(host: string): void }
const memoryPins = new Map<string, string>();
let pins: PinStore = { get: (k) => memoryPins.get(k), set: (k, f) => void memoryPins.set(k, f), removeHost: (h) => { for (const k of memoryPins.keys()) if (k.startsWith(`${h}:`)) memoryPins.delete(k); } };
export const setPinStore = (p: PinStore) => { pins = p; };

export interface ChangedCert { host: string; port: number; was: string; now: string; at: string }
const changed = new Map<string, ChangedCert>();
export const changedCerts = () => [...changed.values()];
/** Forget the pinned certificate of a host (every port): the next connection pins what it then sees. */
export function trustNewCert(host: string) {
  pins.removeHost(host);
  for (const [k, c] of changed) if (c.host === host) changed.delete(k);
}

export class CertChanged extends Error {}

function checkPin(host: string, port: number, socket: tls.TLSSocket): Error | null {
  const fp = socket.getPeerCertificate()?.fingerprint256;
  if (!fp) return new Error(`${host} sent no certificate.`);
  const key = `${host}:${port}`;
  const was = pins.get(key);
  if (!was) {
    pins.set(key, fp);
    console.log(`[tls] first connection to ${key}: certificate ${fp} is trusted from now on`);
    return null;
  }
  if (was === fp) return null;
  changed.set(key, { host, port, was, now: fp, at: new Date().toISOString() });
  const short = (f: string) => f.slice(0, 23);
  return new CertChanged(`the certificate of ${host} changed since Nodelift first connected (SHA-256 was ${short(was)}..., now ${short(fp)}...). If it was replaced on purpose, trust the new certificate in Connections; otherwise check the network path to ${host}.`);
}

// No TLS session reuse: a resumed session carries no certificate, so the pin could not be checked.
const insecureConnect = buildConnector({ rejectUnauthorized: false, timeout: 15_000, maxCachedSessions: 0 });
const pinnedConnect: buildConnector.connector = (opts, cb) => insecureConnect(opts, (err, socket) => {
  if (err || !socket) return cb(err ?? new Error('no socket'), null);
  if (opts.protocol === 'https:') {
    const bad = checkPin(opts.hostname, Number(opts.port) || 443, socket as tls.TLSSocket);
    if (bad) { socket.destroy(); return cb(bad, null); }
  }
  cb(null, socket);
});

/** Checks the pin of an https URL without sending anything, for tools that connect on their own (nbdkit). */
export function verifyPin(url: string): Promise<void> {
  const u = new URL(url);
  if (u.protocol !== 'https:') return Promise.resolve();
  const port = Number(u.port) || 443;
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: u.hostname, port, servername: net.isIP(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false });
    const t = setTimeout(() => { sock.destroy(); reject(new Error(`Could not connect to ${u.host}: timeout`)); }, 15_000);
    sock.once('secureConnect', () => { clearTimeout(t); const bad = checkPin(u.hostname, port, sock); sock.end(); bad ? reject(new Error(`Could not connect to ${u.host}: ${bad.message}`)) : resolve(); });
    sock.once('error', (e) => { clearTimeout(t); reject(new Error(`Could not connect to ${u.host}: ${e.message}`)); });
  });
}

type SocketCallback = (err: Error | null, socket?: net.Socket) => void;
function pinnedSocket(u: URL) {
  const port = Number(u.port) || 443;
  return (_opts: unknown, cb: SocketCallback) => {
    const sock = tls.connect({ host: u.hostname, port, servername: net.isIP(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false });
    sock.once('error', (e) => cb(e));
    sock.once('secureConnect', () => {
      const bad = checkPin(u.hostname, port, sock);
      if (bad) { sock.destroy(); cb(bad); } else cb(null, sock);
    });
    return undefined;
  };
}

const strict = new Agent({ connect: { timeout: 15_000 } });
const lax = new Agent({ connect: pinnedConnect });
// Disk transfers: undici's default 5-minute header/body timeouts are too short.
// After an image upload VME can take a long time to answer while it stores the
// file, and /folder downloads can stall between chunks on a busy vCenter.
const LONG = { headersTimeout: 2 * 3600_000, bodyTimeout: 2 * 3600_000 };
const strictLong = new Agent({ connect: { timeout: 15_000 }, ...LONG });
const laxLong = new Agent({ connect: pinnedConnect, ...LONG });

export function dispatcher(allowSelfSigned: boolean, long = false): Dispatcher {
  if (long) return allowSelfSigned ? laxLong : strictLong;
  return allowSelfSigned ? lax : strict;
}

export class HttpError extends Error {
  constructor(public status: number, public url: string, public body: string) {
    super(`HTTP ${status} from ${new URL(url).pathname}: ${body.slice(0, 300)}`);
  }
}

export async function request(url: string, init: RequestInit & { allowSelfSigned: boolean; long?: boolean }): Promise<Response> {
  const { allowSelfSigned, long, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(url, { ...rest, dispatcher: dispatcher(allowSelfSigned, long) });
  } catch (e) {
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    const hint = cause?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || cause?.code === 'SELF_SIGNED_CERT_IN_CHAIN'
      ? ' (self-signed certificate: tick "Allow self-signed certificates" on the connection)'
      : '';
    throw new Error(`Could not connect to ${new URL(url).host}: ${cause?.message ?? (e as Error).message}${hint}`);
  }
  if (!res.ok) throw new HttpError(res.status, url, await res.text().catch(() => ''));
  return res;
}

export async function json<T>(url: string, init: RequestInit & { allowSelfSigned: boolean }): Promise<T> {
  const res = await request(url, init);
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * Stream a local file as the request body with real backpressure: the file is
 * read only as fast as the socket drains, so memory stays flat whatever the
 * file size. (fetch() with a stream body can read ahead and buffer the whole
 * file in RAM on slow links.)
 */
export async function uploadFile(url: string, file: string, opts: {
  method?: string;
  headers: Record<string, string>;
  allowSelfSigned: boolean;
  signal: AbortSignal;
  onProgress: (done: number, total: number) => void;
}): Promise<{ status: number; body: string }> {
  const total = fs.statSync(file).size;
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  let done = 0;
  let last = 0;
  const counter = new Transform({
    highWaterMark: 1024 * 1024,
    transform(chunk: Buffer, _e, cb) {
      done += chunk.length;
      const now = Date.now();
      if (now - last > 1000) { last = now; opts.onProgress(done, total); }
      cb(null, chunk);
    },
  });

  return new Promise((resolve, reject) => {
    const req = lib.request(u, {
      method: opts.method ?? 'POST',
      headers: { ...opts.headers, 'content-length': String(total) },
      rejectUnauthorized: !opts.allowSelfSigned,
      signal: opts.signal,
      // With a pinned certificate the request gets its socket only after the pin matched, so neither the token in the
      // headers nor the body is written to a host whose certificate changed.
      ...(opts.allowSelfSigned && u.protocol === 'https:' ? { createConnection: pinnedSocket(u) as unknown as http.RequestOptions['createConnection'] } : {}),
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) resolve({ status, body });
        else reject(new HttpError(status, url, body));
      });
      res.on('error', reject);
    });
    req.on('error', (e) => reject(new Error(`Upload to ${u.host} was cut off: ${e.message}`)));
    pipeline(fs.createReadStream(file, { highWaterMark: 1024 * 1024 }), counter, req)
      .then(() => opts.onProgress(total, total))
      .catch((e) => { req.destroy(); reject(new Error(`Upload to ${u.host} failed: ${(e as Error).message}`)); });
  });
}
