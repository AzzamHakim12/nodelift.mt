import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { pinnedProxy, verifyPin } from './http.js';
import type { FileAccess } from './source.js';
import type { Compression } from './types.js';
import { detectTools, spawnGroup } from './worker.js';

export interface Converter {
  check(): Promise<string>;
  /** VMDK descriptor (or a raw block device) -> qcow2 (compat 1.1, sparse). */
  /** format 'json': src is a qemu json: spec (a disk inside an OVA), opened by the drivers it names. */
  toQcow2(src: string, dst: string, onProgress: (pct: number) => void, signal: AbortSignal, format?: 'vmdk' | 'raw' | 'json' | 'qcow2', compress?: Compression): Promise<void>;
  /** Read a flat extent over HTTPS with nbdkit and write qcow2 as the bytes arrive. */
  fromHttp(fa: FileAccess, dst: string, onProgress: (pct: number) => void, signal: AbortSignal, compress?: Compression): Promise<void>;
  info(file: string): Promise<{ virtualSize: number; actualSize: number; format: string }>;
}

export interface VmdkExtent { access: string; sectors: number; type: string; file: string }

/** Parse the text descriptor of a VMDK. Returns null when the file is not a text descriptor. */
export function parseVmdkDescriptor(text: string): { extents: VmdkExtent[]; createType?: string } | null {
  if (!/#\s*Disk DescriptorFile/i.test(text.slice(0, 2048))) return null;
  const extents: VmdkExtent[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(RW|RDONLY|NOACCESS)\s+(\d+)\s+(\w+)\s+"([^"]+)"/.exec(line.trim());
    if (m) extents.push({ access: m[1], sectors: Number(m[2]), type: m[3].toUpperCase(), file: m[4] });
  }
  const ct = /createType\s*=\s*"([^"]+)"/.exec(text);
  return { extents, createType: ct?.[1] };
}

/** Extent types that the /folder download + qemu-img path handles. */
export const SUPPORTED_EXTENT_TYPES = new Set(['VMFS', 'FLAT']);

/** Output options for qemu-img convert. Compressed output is written in order (no -W). */
export function qcow2OutArgs(compress: Compression = 'off') {
  const opts = compress === 'zstd' ? 'compat=1.1,compression_type=zstd' : 'compat=1.1';
  return ['-O', 'qcow2', '-o', opts, ...(compress === 'off' ? ['-m', '8', '-W'] : ['-c', '-m', '8'])];
}

function watchConvert(p: ReturnType<typeof spawn>, onProgress: (pct: number) => void, label: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    // -p prints "(12.34/100%)" progress; compat=1.1 matches disks VME creates itself.
    let err = '';
    p.stdout?.on('data', (d: Buffer) => {
      const matches = [...d.toString().matchAll(/\((\d+(?:\.\d+)?)\/100%\)/g)];
      if (matches.length) onProgress(Number(matches[matches.length - 1][1]));
    });
    p.stderr?.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code, sig) => {
      if (code === 0) { onProgress(100); resolve(); }
      else if (sig || signal.aborted) reject(new Error('cancelled'));
      else reject(new Error(`${label} failed (exit code ${code}): ${err.trim().slice(-500)}`));
    });
  });
}

export class QemuImgConverter implements Converter {
  constructor(private bin: string) {}

  check() {
    return new Promise<string>((resolve, reject) => {
      const p = spawn(this.bin, ['--version']);
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('error', () => reject(new Error(`${this.bin} not found. Install the qemu-utils package.`)));
      p.on('close', (code) => (code === 0 ? resolve(out.split('\n')[0]) : reject(new Error(`${this.bin} exited with code ${code}`))));
    });
  }

  toQcow2(src: string, dst: string, onProgress: (pct: number) => void, signal: AbortSignal, format: 'vmdk' | 'raw' | 'json' | 'qcow2' = 'vmdk', compress: Compression = 'off') {
    if (format === 'json' && !src.startsWith('json:')) return Promise.reject(new Error('A json: source is expected.'));
    if (format !== 'json' && src.startsWith('json:')) return Promise.reject(new Error('A json: source needs the json format.'));
    const p = spawn(this.bin, ['convert', '-p', ...(format === 'json' ? [] : ['-f', format]), ...qcow2OutArgs(compress), src, dst], { signal });
    return watchConvert(p, onProgress, 'qemu-img convert', signal);
  }

  async fromHttp(fa: FileAccess, dst: string, onProgress: (pct: number) => void, signal: AbortSignal, compress: Compression = 'off') {
    const tools = await detectTools();
    if (!tools.nbdkit || !tools.nbdkitCurl) throw new Error('nbdkit with the curl plugin is not installed. Run: sudo apt install nbdkit');
    // nbdkit cannot pin a self-signed certificate. It reads through a loopback proxy whose connections to the host are
    // pinned; the separate check first only gives a clear error before nbdkit starts.
    let proxy: Awaited<ReturnType<typeof pinnedProxy>> | null = null;
    if (fa.allowSelfSigned && fa.url.startsWith('https:')) {
      await verifyPin(fa.url);
      proxy = await pinnedProxy(fa.url);
    }
    // The password goes through a 0600 file so it never shows in the process list.
    const pwFile = path.join(config.dataDir, `nbd-${crypto.randomBytes(6).toString('hex')}.pw`);
    fs.writeFileSync(pwFile, fa.password, { mode: 0o600 });
    const args = ['--exit-with-parent', '-r', '-f', '-U', '-'];
    // Retries single failed HTTP reads, e.g. a keep-alive connection the host closed.
    if (tools.nbdkitRetry) args.push('--filter=retry-request');
    args.push('curl', `url=${proxy ? proxy.url(fa.url) : fa.url}`, `user=${fa.username}`, `password=+${pwFile}`);
    if (tools.nbdkitConnections) args.push('connections=4');
    if (tools.nbdkitRetry) args.push('retry-request-retries=10', 'retry-request-delay=2');
    args.push('--run', `exec "$VMM_QEMU" convert -p -f raw ${qcow2OutArgs(compress).join(' ')} "$uri" "$VMM_DST"`);
    try {
      const p = spawnGroup('nbdkit', args, { VMM_QEMU: this.bin, VMM_DST: dst }, signal);
      await watchConvert(p, onProgress, 'nbdkit/qemu-img', signal);
    } finally {
      fs.rmSync(pwFile, { force: true });
      await proxy?.close();
    }
  }

  info(file: string) {
    return new Promise<{ virtualSize: number; actualSize: number; format: string }>((resolve, reject) => {
      const p = spawn(this.bin, ['info', '--output=json', file]);
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('error', reject);
      p.on('close', (code) => {
        if (code !== 0) return reject(new Error(`qemu-img info failed for ${file}`));
        const j = JSON.parse(out);
        resolve({ virtualSize: j['virtual-size'], actualSize: j['actual-size'] ?? fs.statSync(file).size, format: j.format });
      });
    });
  }
}
