import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Agent, fetch, type Dispatcher, type RequestInit, type Response } from 'undici';

const strict = new Agent({ connect: { timeout: 15_000 } });
const lax = new Agent({ connect: { timeout: 15_000, rejectUnauthorized: false } });
// Disk transfers: undici's default 5-minute header/body timeouts are too short.
// After an image upload VME can take a long time to answer while it stores the
// file, and /folder downloads can stall between chunks on a busy vCenter.
const LONG = { headersTimeout: 2 * 3600_000, bodyTimeout: 2 * 3600_000 };
const strictLong = new Agent({ connect: { timeout: 15_000 }, ...LONG });
const laxLong = new Agent({ connect: { timeout: 15_000, rejectUnauthorized: false }, ...LONG });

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
