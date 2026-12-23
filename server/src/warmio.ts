import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { NbdClient } from './nbd.js';

const run = promisify(execFile);
const CHUNK = 4 * 1024 * 1024;
/**
 * qcow2 cluster of the delta. A write that covers only part of a cluster fills the rest with zeros (the delta has no
 * backing file), and the commit would then put those zeros over real data. So areas are widened to whole clusters.
 */
export const CLUSTER = 64 * 1024;

export interface Area { start: number; length: number }

/** Local file work of a warm migration. The demo mode has its own (mock.ts). */
export interface WarmIo {
  /** Empty qcow2 of `bytes`: the image the instance is created from, so its first boot writes nothing. */
  blank(file: string, bytes: number): Promise<void>;
  /** A qcow2 holding only `areas` of `dev`; every other cluster stays unallocated. Returns the bytes copied. */
  buildDelta(dev: string, sizeBytes: number, areas: Area[], out: string, onBytes: (done: number, total: number) => void, signal: AbortSignal): Promise<number>;
  /** Writes a delta into the local copy of the system disk. */
  applyLocal(delta: string, base: string): Promise<void>;
  /** An empty overlay on `base`, so the cutover fixes land in a small file that can go to the HVM node. */
  overlay(base: string, out: string): Promise<void>;
}

/** Each area widened to whole clusters, then merged and clamped to the disk. */
export function clusterAreas(areas: Area[], sizeBytes: number, cluster = CLUSTER): Area[] {
  return mergeAreas(areas.map((a) => {
    const start = Math.floor(a.start / cluster) * cluster;
    return { start, length: Math.ceil((a.start + a.length) / cluster) * cluster - start };
  }), sizeBytes);
}

/** Sorted, clamped to the disk, touching areas joined. */
export function mergeAreas(areas: Area[], sizeBytes: number): Area[] {
  const out: Area[] = [];
  for (const a of [...areas].sort((x, y) => x.start - y.start)) {
    const start = Math.max(0, a.start);
    const end = Math.min(sizeBytes, a.start + a.length);
    if (end <= start) continue;
    const last = out[out.length - 1];
    if (last && start <= last.start + last.length) last.length = Math.max(last.length, end - last.start);
    else out.push({ start, length: end - start });
  }
  return out;
}

const qemuImg = (args: string[]) => run('qemu-img', args, { timeout: 6 * 3600_000, maxBuffer: 8 * 1024 * 1024 });

async function waitSocket(path: string, exited: () => string | null) {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const gone = exited();
    if (gone !== null) throw new Error(`qemu-nbd exited: ${gone || 'no message'}`);
    const ok = await new Promise<boolean>((res) => {
      const s = net.connect(path);
      s.once('connect', () => { s.destroy(); res(true); });
      s.once('error', () => res(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('qemu-nbd did not open its socket within 15 s');
}

export const realWarmIo: WarmIo = {
  async blank(file, bytes) {
    await qemuImg(['create', '-q', '-f', 'qcow2', file, String(bytes)]);
  },

  async buildDelta(dev, sizeBytes, areas, outFile, onBytes, signal) {
    // qemu-nbd wants an absolute socket path, and the backing paths written later must not depend on the cwd.
    const out = path.resolve(outFile);
    const list = clusterAreas(areas, sizeBytes);
    const total = list.reduce((t, a) => t + a.length, 0);
    await qemuImg(['create', '-q', '-f', 'qcow2', '-o', `cluster_size=${CLUSTER}`, out, String(sizeBytes)]);
    const sock = `${out}.sock`;
    fs.rmSync(sock, { force: true });
    // Writable export of the new qcow2. qemu-nbd ends by itself when the one client disconnects.
    const nbd = spawn('qemu-nbd', ['--format=qcow2', `--socket=${sock}`, '--cache=writeback', out], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    let exitedWith: string | null = null;
    nbd.stderr.on('data', (d) => (err += d));
    const exited = new Promise<void>((res) => nbd.once('exit', () => { exitedWith = err.trim(); res(); }));
    let client: NbdClient | null = null;
    let fh: fs.promises.FileHandle | null = null;
    try {
      await waitSocket(sock, () => exitedWith);
      client = await NbdClient.connect({ path: sock });
      fh = await fs.promises.open(dev, 'r');
      const buf = Buffer.alloc(CHUNK);
      let done = 0;
      let lastReport = 0;
      for (const a of list) {
        for (let off = a.start; off < a.start + a.length; off += CHUNK) {
          if (signal.aborted) throw new Error('cancelled');
          const len = Math.min(CHUNK, a.start + a.length - off);
          let got = 0;
          while (got < len) {
            const r = await fh.read(buf, got, len - got, off + got);
            if (!r.bytesRead) throw new Error(`Short read on ${dev} at ${off + got}`);
            got += r.bytesRead;
          }
          await client.write(off, Buffer.from(buf.subarray(0, len)));
          done += len;
          if (Date.now() - lastReport > 1000) { lastReport = Date.now(); onBytes(done, total); }
        }
      }
      await client.flush();
      onBytes(done, total);
      return done;
    } finally {
      await fh?.close().catch(() => {});
      await client?.close().catch(() => {});
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
      if (exitedWith === null) nbd.kill('SIGTERM');
      fs.rmSync(sock, { force: true });
    }
  },

  async applyLocal(delta, base) {
    await qemuImg(['rebase', '-u', '-F', 'qcow2', '-b', path.resolve(base), delta]);
    await qemuImg(['commit', '-q', delta]);
  },

  async overlay(base, out) {
    await qemuImg(['create', '-q', '-f', 'qcow2', '-F', 'qcow2', '-b', path.resolve(base), out]);
  },
};
