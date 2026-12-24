import { spawn } from 'node:child_process';
import net from 'node:net';
import type { HvmHost } from './types.js';
import { shq, SshError, SshSession } from './ssh.js';

// Work on a VME (HVM) node over SSH. VME names the libvirt domain after the instance and keeps each
// volume as a file, e.g. /mnt/<datastore-uuid>/<instance>/hvm_187-disk-0-3d31943 (qcow2, bus virtio).

const GiB = 1024 ** 3;

export interface HvmDomain { name: string; state: string }

export interface HvmDisk {
  target: string;   // vda, vdb, sda ...
  bus: string;      // virtio, scsi, sata
  device: string;   // disk, cdrom
  format: string;   // qcow2, raw (driver type)
  source: string;   // file or block device path
}

export interface HvmTest {
  hostname: string;
  user: string;
  root: boolean;
  fingerprint: string;
  virsh: boolean;
  qemuImg: string | null;
  forwarding: boolean;
  domains: number;
  problems: string[];
}

export interface HvmHostApi {
  readonly conn: HvmHost;
  test(): Promise<HvmTest>;
  listDomains(): Promise<HvmDomain[]>;
  domState(name: string): Promise<string>;
  domainDisks(name: string): Promise<HvmDisk[]>;
  imageInfo(file: string): Promise<{ format: string; virtualSize: number; backingFile?: string }>;
  /** BIOS or EFI, from the domain definition (an OVMF loader means EFI). */
  domainFirmware(name: string): Promise<'BIOS' | 'EFI'>;
  /** Copy one volume (file or block device) of a shut-off domain to a local file, byte for byte. */
  readDisk(remoteFile: string, localFile: string, onBytes: (done: number, total: number) => void, signal: AbortSignal): Promise<number>;
  destroy(name: string): Promise<void>;
  start(name: string): Promise<void>;
  /** SATA disks and an e1000 NIC; original XML kept in ~/vm-xml/<name>.xml.bak (same place as the kit script). */
  convertSataE1000(name: string): Promise<{ changes: string[]; backup: string }>;
  writeDisk(localQcow2: string, remoteFile: string, format: string, onProgress: (pct: number) => void, signal: AbortSignal, timeoutMs?: number): Promise<void>;
  /**
   * Warm migration: copies a local qcow2 that holds only changed clusters next to the volume, then merges it into the
   * volume with qemu-img commit. Only qemu-img is needed on the node. The domain must be shut off.
   */
  applyDelta(localDelta: string, volume: string, volumeFormat: string, onProgress: (pct: number) => void, signal: AbortSignal): Promise<void>;
  /** Warm migration: can a file be created and removed next to the volume, and is qemu-img there? Throws the reason. */
  probeDelta(volume: string): Promise<void>;
  runKitScript(name: string, content: Buffer, args: string, onOutput: (chunk: string) => void, signal: AbortSignal): Promise<{ code: number | null; output: string }>;
}

/** libvirt domain names VME produces; anything else is refused before it reaches a shell. */
// Spaces are allowed inside a name (VME keeps the instance name as typed); every use goes through shq.
export const DOMAIN_NAME = /^[A-Za-z0-9._+:@-](?:[A-Za-z0-9 ._+:@-]*[A-Za-z0-9._+:@-])?$/;

/** Name comparison that ignores case, spaces and punctuation, for a domain whose name VME changed slightly. */
export const looseName = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

export function parseDomainList(table: string, names: string[]): HvmDomain[] {
  const byLength = [...names].sort((a, b) => b.length - a.length);
  const states = new Map<string, string>();
  for (const line of table.split('\n')) {
    const m = /^\s*(?:\d+|-)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = byLength.find((n) => m[1].startsWith(`${n} `) || m[1] === n);
    if (name && !states.has(name)) states.set(name, m[1].slice(name.length).trim() || 'unknown');
  }
  return names.map((name) => ({ name, state: states.get(name) ?? 'unknown' }));
}

export function checkDomainName(name: string) {
  if (!DOMAIN_NAME.test(name)) throw new SshError(`"${name}" is not a domain name this tool will pass to virsh (letters, digits, spaces and . _ + : @ - only).`);
}

/** Parse the <disk> blocks of `virsh dumpxml`. */
export function parseDomainDisks(xml: string): HvmDisk[] {
  const out: HvmDisk[] = [];
  for (const m of xml.matchAll(/<disk\b([^>]*)>([\s\S]*?)<\/disk>/g)) {
    const attrs = m[1];
    const body = m[2];
    const attr = (src: string, name: string) => new RegExp(`\\b${name}=['"]([^'"]*)['"]`).exec(src)?.[1] ?? '';
    const target = /<target\b([^>]*)\/?>/.exec(body)?.[1] ?? '';
    const driver = /<driver\b([^>]*)\/?>/.exec(body)?.[1] ?? '';
    const source = /<source\b([^>]*)\/?>/.exec(body)?.[1] ?? '';
    out.push({
      device: attr(attrs, 'device') || 'disk',
      target: attr(target, 'dev'),
      bus: attr(target, 'bus'),
      format: attr(driver, 'type'),
      source: attr(source, 'file') || attr(source, 'dev'),
    });
  }
  return out;
}

/** EFI when the domain boots through a firmware loader (OVMF), BIOS otherwise. */
export function firmwareOf(xml: string): 'BIOS' | 'EFI' {
  return /<os\b[^>]*\bfirmware=['"]efi['"]/.test(xml) || /<loader\b[^>]*>[^<]*(OVMF|edk2|\.fd)/i.test(xml) ? 'EFI' : 'BIOS';
}

/**
 * Switch disks to SATA and NICs to e1000 for guests whose kernel has no VirtIO SCSI (SLES 11 and similar).
 * Covers both what VME creates (virtio-blk, vdX) and what a Veeam restore creates (scsi, sdX).
 */
export function toSataE1000(xml: string): { xml: string; changes: string[] } {
  const changes: string[] = [];
  // Target names must stay unique across the domain (a SATA CD-ROM often holds sda already). In the guest they
  // do not matter: Linux names SATA disks by port order and the CD-ROM becomes sr0.
  const blocks = [...xml.matchAll(/<disk\b([^>]*)>([\s\S]*?)<\/disk>/g)].map((m) => {
    const t = /<target\b[^>]*\/?>/.exec(m[2])?.[0] ?? '';
    return { disk: /device=['"]disk['"]/.test(m[1]), bus: /\bbus=['"]([^'"]*)['"]/.exec(t)?.[1], dev: /\bdev=['"]([^'"]*)['"]/.exec(t)?.[1] ?? '' };
  });
  const used = new Set(blocks.filter((b) => !(b.disk && b.bus === 'virtio')).map((b) => b.dev));
  const rename = new Map<string, string>();
  for (const b of blocks.filter((x) => x.disk && x.bus === 'virtio')) {
    let i = 0;
    const name = (n: number) => `sd${n < 26 ? String.fromCharCode(97 + n) : String.fromCharCode(96 + Math.floor(n / 26)) + String.fromCharCode(97 + (n % 26))}`;
    while (used.has(name(i))) i++;
    used.add(name(i));
    rename.set(b.dev, name(i));
  }
  let next = xml.replace(/<disk\b([^>]*)>([\s\S]*?)<\/disk>/g, (whole, attrs: string, body: string) => {
    if (!/device=['"]disk['"]/.test(attrs)) return whole;
    const t = /<target\b[^>]*\/?>/.exec(body)?.[0];
    if (!t) return whole;
    const bus = /\bbus=['"]([^'"]*)['"]/.exec(t)?.[1];
    const dev = /\bdev=['"]([^'"]*)['"]/.exec(t)?.[1] ?? '';
    if (bus === 'sata') return whole;
    if (bus !== 'virtio' && bus !== 'scsi') return whole;
    const newDev = rename.get(dev) ?? dev;
    const newTarget = t.replace(/\bbus=['"][^'"]*['"]/, "bus='sata'").replace(/\bdev=['"][^'"]*['"]/, `dev='${newDev}'`);
    changes.push(`disk ${dev} (${bus}) -> ${newDev} (sata)`);
    return whole
      .replace(t, newTarget)
      // The old PCI (virtio-blk) or drive (scsi) address no longer fits; libvirt assigns a SATA one.
      .replace(/\n?[ \t]*<address type=['"](pci|drive)['"][^>]*\/>/g, '');
  });
  next = next.replace(/<interface\b([^>]*)>([\s\S]*?)<\/interface>/g, (whole) => {
    if (!/<model type=['"]virtio['"]\s*\/>/.test(whole)) return whole;
    const mac = /<mac address=['"]([^'"]+)['"]/.exec(whole)?.[1] ?? '';
    changes.push(`NIC ${mac || ''} virtio -> e1000`.replace(/\s+/g, ' '));
    return whole
      .replace(/<model type=['"]virtio['"]\s*\/>/, "<model type='e1000'/>")
      .replace(/\n?[ \t]*<driver\b[^>]*\/>/g, '')
      .replace(/\n?[ \t]*<driver\b[^>]*>[\s\S]*?<\/driver>/g, '')
      .replace(/\n?[ \t]*<address type=['"]pci['"][^>]*\/>/g, '');
  });
  return { xml: next, changes };
}

export interface DataDiskWant { index: number; capacityBytes: number }
export interface DataDiskMatch { index: number; target: string; file: string; format: string; virtualSize: number }

/**
 * Pair the volumes VME created with the source data disks. Root is the first disk; data volumes follow in
 * the "disk-<n>" order of their file names (target order when the names carry no index). Every pair must be
 * large enough for the source disk and no more than 2 GiB larger, or nothing is written.
 */
export function matchDataVolumes(disks: Array<HvmDisk & { virtualSize: number }>, rootBytes: number, want: DataDiskWant[]):
  { ok: true; root: HvmDisk; pairs: DataDiskMatch[] } | { ok: false; reason: string } {
  const vols = disks.filter((d) => d.device === 'disk');
  if (vols.length !== want.length + 1) {
    return { ok: false, reason: `The instance has ${vols.length} disk(s) on the HVM node; ${want.length + 1} were expected (root + ${want.length} data).` };
  }
  const idxOf = (d: HvmDisk) => { const m = /disk-(\d+)/.exec(d.source.split('/').pop() ?? ''); return m ? Number(m[1]) : null; };
  const byName = vols.every((d) => idxOf(d) !== null) && new Set(vols.map(idxOf)).size === vols.length;
  const devKey = (t: string) => t.replace(/^[a-z]*?d/, '').padStart(4, ' ');
  const sorted = [...vols].sort((a, b) => (byName ? idxOf(a)! - idxOf(b)! : devKey(a.target).localeCompare(devKey(b.target))));
  const [root, ...data] = sorted;
  if (root.virtualSize < rootBytes) return { ok: false, reason: `The first disk (${root.target}) is ${(root.virtualSize / GiB).toFixed(1)} GiB, smaller than the source root disk.` };
  const pairs: DataDiskMatch[] = [];
  for (let i = 0; i < want.length; i++) {
    const w = want[i];
    const d = data[i];
    if (d.virtualSize < w.capacityBytes) {
      return { ok: false, reason: `Volume ${d.target} is ${(d.virtualSize / GiB).toFixed(1)} GiB, smaller than source disk ${w.index + 1} (${(w.capacityBytes / GiB).toFixed(1)} GiB).` };
    }
    if (d.virtualSize > w.capacityBytes + 2 * GiB) {
      return { ok: false, reason: `Volume ${d.target} is ${(d.virtualSize / GiB).toFixed(1)} GiB, much larger than source disk ${w.index + 1} (${(w.capacityBytes / GiB).toFixed(1)} GiB). The order may not match; nothing was written.` };
    }
    if (!d.source.startsWith('/')) return { ok: false, reason: `Volume ${d.target} is not a file path (${d.source || 'no source'}).` };
    pairs.push({ index: w.index, target: d.target, file: d.source, format: d.format || 'qcow2', virtualSize: d.virtualSize });
  }
  return { ok: true, root, pairs };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

async function waitListening(port: number, ms: number) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((res) => {
      const c = net.connect(port, '127.0.0.1');
      c.once('connect', () => { c.destroy(); res(true); });
      c.once('error', () => res(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`qemu-nbd did not start listening on port ${port}.`);
}

export class RealHvmHost implements HvmHostApi {
  constructor(readonly conn: HvmHost) {}

  private async session<T>(fn: (s: SshSession) => Promise<T>): Promise<T> {
    const s = await SshSession.open(this.conn);
    try { return await fn(s); } finally { s.close(); }
  }

  private async virsh(s: SshSession, args: string, timeoutMs = 60_000) {
    await s.checkSudo();
    const r = await s.exec(`virsh ${args}`, { sudo: true, timeoutMs });
    if (r.code !== 0) throw new SshError(`virsh ${args.split(' ')[0]} failed on ${this.conn.host}: ${(r.err || r.out).trim()}`);
    return r.out;
  }

  async test(): Promise<HvmTest> {
    return this.session(async (s) => {
      const problems: string[] = [];
      const id = await s.exec('hostname; id -un; command -v virsh >/dev/null && echo VIRSH; qemu-img --version 2>/dev/null | head -1');
      const [hostname = '', user = '', ...rest] = id.out.split('\n').map((l) => l.trim());
      const virsh = rest.includes('VIRSH');
      const qemuImg = rest.find((l) => /qemu-img/i.test(l)) ?? null;
      if (!virsh) problems.push('virsh not found. Make sure this is an HVM node of the VME cluster, not a VM.');
      if (!qemuImg) problems.push('qemu-img not found on the node.');
      try { await s.checkSudo(); } catch (e) { problems.push((e as Error).message); }
      let domains = 0;
      if (virsh && !problems.length) {
        try { domains = (await this.virsh(s, 'list --all --name')).split('\n').filter((l) => l.trim()).length; } catch (e) { problems.push((e as Error).message); }
      }
      let forwarding = false;
      try { const f = await s.forwardIn(1); f.close(); forwarding = true; } catch (e) { problems.push(`${(e as Error).message} Needed to write data disks.`); }
      return { hostname, user, root: s.root, fingerprint: s.fingerprint, virsh, qemuImg, forwarding, domains, problems };
    });
  }

  async listDomains(): Promise<HvmDomain[]> {
    return this.session(async (s) => {
      // Names come from --name (one per line, spaces kept); the state column of the table is matched to them.
      const names = (await this.virsh(s, 'list --all --name')).split('\n').map((l) => l.trim()).filter(Boolean);
      return parseDomainList(await this.virsh(s, 'list --all'), names);
    });
  }

  async domState(name: string) {
    checkDomainName(name);
    return this.session(async (s) => (await this.virsh(s, `domstate ${shq(name)}`)).trim());
  }

  async domainDisks(name: string) {
    checkDomainName(name);
    return this.session(async (s) => parseDomainDisks(await this.virsh(s, `dumpxml ${shq(name)}`)));
  }

  async imageInfo(file: string) {
    return this.session(async (s) => {
      await s.checkSudo();
      // -U: read the header even while the image is open; a running domain is refused separately.
      const r = await s.exec(`qemu-img info -U --output=json ${shq(file)}`, { sudo: true });
      if (r.code !== 0) throw new SshError(`qemu-img info ${file} failed: ${(r.err || r.out).trim()}`);
      const j = JSON.parse(r.out) as { format: string; 'virtual-size': number; 'backing-filename'?: string };
      return { format: j.format, virtualSize: j['virtual-size'], backingFile: j['backing-filename'] || undefined };
    });
  }

  async domainFirmware(name: string) {
    checkDomainName(name);
    return this.session(async (s) => firmwareOf(await this.virsh(s, `dumpxml ${shq(name)}`)));
  }

  async readDisk(remoteFile: string, localFile: string, onBytes: (done: number, total: number) => void, signal: AbortSignal) {
    if (!/^\/[A-Za-z0-9._+:@/ -]+$/.test(remoteFile) || remoteFile.includes('..')) throw new SshError(`"${remoteFile}" is not a volume path this tool will read.`);
    return this.session(async (s) => {
      await s.checkSudo();
      const q = shq(remoteFile);
      const sz = await s.exec(`sh -c ${shq(`if [ -b ${q} ]; then blockdev --getsize64 ${q}; else stat -Lc %s ${q}; fi`)}`, { sudo: true });
      const total = Number(sz.out.trim());
      if (sz.code !== 0 || !Number.isFinite(total) || total <= 0) throw new SshError(`Cannot read the size of ${remoteFile} on ${this.conn.host}: ${(sz.err || sz.out).trim()}`);
      const r = await s.execToFile(`cat ${q}`, localFile, { sudo: true, signal, onBytes: (n) => onBytes(n, total) });
      if (r.code !== 0) throw new SshError(`Copying ${remoteFile} from ${this.conn.host} failed: ${r.err.trim() || `exit ${r.code}`}`);
      if (r.bytes !== total) throw new SshError(`Copying ${remoteFile} from ${this.conn.host} stopped at ${r.bytes} of ${total} bytes.`);
      return r.bytes;
    });
  }

  async destroy(name: string) {
    checkDomainName(name);
    await this.session(async (s) => { await this.virsh(s, `destroy ${shq(name)}`); });
  }

  async start(name: string) {
    checkDomainName(name);
    await this.session(async (s) => { await this.virsh(s, `start ${shq(name)}`); });
  }

  async convertSataE1000(name: string) {
    checkDomainName(name);
    return this.session(async (s) => {
      const state = (await this.virsh(s, `domstate ${shq(name)}`)).trim();
      if (state !== 'shut off') throw new SshError(`${name} is "${state}" on ${this.conn.host}; it must be shut off before its definition changes.`);
      const xml = await this.virsh(s, `dumpxml ${shq(name)}`);
      const { xml: next, changes } = toSataE1000(xml);
      const home = (await s.exec('printf %s "$HOME"')).out.trim() || `/home/${this.conn.username}`;
      const dir = `${home}/vm-xml`;
      const bak = `${dir}/${name}.xml.bak`;
      if (!changes.length) return { changes, backup: bak };
      // The kit (run with sudo) may already have written files here as root, so the copies go in with sudo too.
      const tmp = await s.mktemp('nodelift');
      try {
        await s.upload(`${tmp}/new.xml`, next);
        await s.upload(`${tmp}/orig.xml`, xml);
        const hasBak = (await s.exec(`test -s ${shq(bak)} && echo yes`, { sudo: true })).out.trim() === 'yes';
        // The first backup is the original definition; later runs must not overwrite it.
        const place = `mkdir -p ${shq(dir)} && ${hasBak ? '' : `cp ${shq(`${tmp}/orig.xml`)} ${shq(bak)} && `}cp ${shq(`${tmp}/new.xml`)} ${shq(`${dir}/${name}.xml`)}`;
        const r = await s.exec(`sh -c ${shq(place)}`, { sudo: true });
        if (r.code !== 0) throw new SshError(`Saving the definition under ${dir} on ${this.conn.host} failed: ${(r.err || r.out).trim()}`);
      } finally {
        await s.exec(`rm -rf ${shq(tmp)}`);
      }
      await this.virsh(s, `define ${shq(`${dir}/${name}.xml`)}`);
      const check = parseDomainDisks(await this.virsh(s, `dumpxml ${shq(name)}`));
      const notSata = check.filter((d) => d.device === 'disk' && d.bus !== 'sata');
      if (notSata.length) throw new SshError(`After virsh define, ${notSata.map((d) => d.target).join(', ')} is still not SATA. Roll back from ${bak}.`);
      return { changes, backup: bak };
    });
  }

  async writeDisk(localQcow2: string, remoteFile: string, format: string, onProgress: (pct: number) => void, signal: AbortSignal, timeoutMs = 48 * 3600_000) {
    if (!/^(qcow2|raw)$/.test(format)) throw new SshError(`Unsupported volume format "${format}" on the HVM node.`);
    const port = await freePort();
    // Read-only export of the converted disk; the host pulls it through a reverse SSH tunnel, so only port 22 is needed.
    const nbd = spawn('qemu-nbd', ['--read-only', '--persistent', '--shared=8', '--format=qcow2', '--bind=127.0.0.1', `--port=${port}`, localQcow2], { stdio: ['ignore', 'ignore', 'pipe'] });
    let nbdErr = '';
    nbd.stderr.on('data', (d) => (nbdErr += d));
    const nbdExit = new Promise<void>((res) => nbd.once('exit', () => res()));
    try {
      await Promise.race([waitListening(port, 15_000), nbdExit.then(() => { throw new Error(`qemu-nbd exited: ${nbdErr.trim()}`); })]);
      await this.session(async (s) => {
        await s.checkSudo();
        const fwd = await s.forwardIn(port);
        try {
          const src = `nbd://127.0.0.1:${fwd.remotePort}`;
          const r = await s.exec(`qemu-img convert -p -n -W -m 8 -f raw -O ${format} ${shq(src)} ${shq(remoteFile)}`, {
            sudo: true, signal, timeoutMs,
            onData: (t) => { const m = /\((\d+(?:\.\d+)?)\/100%\)[^(]*$/.exec(t); if (m) onProgress(Number(m[1])); },
          });
          if (r.code !== 0) throw new SshError(`qemu-img convert into ${remoteFile} failed: ${(r.err || r.out).replace(/\s*\(\d+\.\d+\/100%\)\s*/g, ' ').trim().slice(-600)}`);
          if (format === 'qcow2') {
            const c = await s.exec(`qemu-img check ${shq(remoteFile)}`, { sudo: true, timeoutMs: Math.max(3600_000, timeoutMs / 8) });
            if (c.code !== 0) throw new SshError(`qemu-img check reports a problem in ${remoteFile}: ${(c.out || c.err).trim().slice(-400)}`);
          }
        } finally {
          fwd.close();
        }
      });
    } finally {
      nbd.kill('SIGTERM');
      await Promise.race([nbdExit, new Promise((r) => setTimeout(r, 3000))]);
    }
  }

  async applyDelta(localDelta: string, volume: string, volumeFormat: string, onProgress: (pct: number) => void, signal: AbortSignal) {
    if (!/^(qcow2|raw)$/.test(volumeFormat)) throw new SshError(`Unsupported volume format "${volumeFormat}" on the HVM node.`);
    if (!volume.startsWith('/')) throw new SshError(`Volume ${volume} is not a file path.`);
    const port = await freePort();
    // The delta file is exported as raw bytes, so the node gets an exact copy of the qcow2 file itself.
    const nbd = spawn('qemu-nbd', ['--read-only', '--persistent', '--shared=4', '--format=raw', '--bind=127.0.0.1', `--port=${port}`, localDelta], { stdio: ['ignore', 'ignore', 'pipe'] });
    let nbdErr = '';
    nbd.stderr.on('data', (d) => (nbdErr += d));
    const nbdExit = new Promise<void>((res) => nbd.once('exit', () => res()));
    const tmp = `${volume}.nodelift-delta`;
    try {
      await Promise.race([waitListening(port, 15_000), nbdExit.then(() => { throw new Error(`qemu-nbd exited: ${nbdErr.trim()}`); })]);
      await this.session(async (s) => {
        await s.checkSudo();
        const fwd = await s.forwardIn(port);
        try {
          const src = `nbd://127.0.0.1:${fwd.remotePort}`;
          const c = await s.exec(`rm -f ${shq(tmp)} && qemu-img convert -p -f raw -O raw ${shq(src)} ${shq(tmp)}`, {
            sudo: true, signal, timeoutMs: 12 * 3600_000,
            onData: (t) => { const m = /\((\d+(?:\.\d+)?)\/100%\)[^(]*$/.exec(t); if (m) onProgress(Number(m[1]) * 0.6); },
          });
          if (c.code !== 0) throw new SshError(`Copying the changes to ${tmp} failed: ${(c.err || c.out).replace(/\s*\(\d+\.\d+\/100%\)\s*/g, ' ').trim().slice(-600)}`);
          const m = await s.exec(`qemu-img rebase -u -F ${volumeFormat} -b ${shq(volume)} ${shq(tmp)} && qemu-img commit -p ${shq(tmp)}`, {
            sudo: true, signal, timeoutMs: 12 * 3600_000,
            onData: (t) => { const x = /\((\d+(?:\.\d+)?)\/100%\)[^(]*$/.exec(t); if (x) onProgress(60 + Number(x[1]) * 0.4); },
          });
          if (m.code !== 0) throw new SshError(`Merging the changes into ${volume} failed: ${(m.err || m.out).replace(/\s*\(\d+\.\d+\/100%\)\s*/g, ' ').trim().slice(-600)}`);
          if (volumeFormat === 'qcow2') {
            const k = await s.exec(`qemu-img check ${shq(volume)}`, { sudo: true, timeoutMs: 3600_000 });
            if (k.code !== 0) throw new SshError(`qemu-img check reports a problem in ${volume}: ${(k.out || k.err).trim().slice(-400)}`);
          }
        } finally {
          fwd.close();
          await s.exec(`rm -f ${shq(tmp)}`, { sudo: true, timeoutMs: 60_000 }).catch(() => {});
        }
      });
    } finally {
      nbd.kill('SIGTERM');
      await Promise.race([nbdExit, new Promise((r) => setTimeout(r, 3000))]);
    }
  }

  async probeDelta(volume: string) {
    if (!volume.startsWith('/')) throw new SshError(`Volume ${volume} is not a file path.`);
    const probe = `${volume}.nodelift-probe`;
    await this.session(async (s) => {
      await s.checkSudo();
      const r = await s.exec(`command -v qemu-img >/dev/null || { echo 'qemu-img not found'; exit 3; }; : > ${shq(probe)} && rm -f ${shq(probe)}`, { sudo: true, timeoutMs: 60_000 });
      if (r.code !== 0) throw new SshError(`${this.conn.host} cannot create a file next to ${volume}: ${(r.err || r.out).trim().slice(-300) || `exit ${r.code}`}`);
    });
  }

  async runKitScript(name: string, content: Buffer, args: string, onOutput: (chunk: string) => void, signal: AbortSignal) {
    return this.session((s) => s.runScript(name, content, args, { sudo: true, onOutput, signal }));
  }
}
