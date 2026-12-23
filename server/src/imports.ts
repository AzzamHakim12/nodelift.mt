/**
 * The import library: OVA, OVF and VMDK files on the worker, migrated like a VM from vCenter but without one. Files
 * come from uploads (the Import page, into <work folder>/imports) or from NFS or SMB shares mounted read-only.
 * An OVA is read in place: qemu-img opens the disk inside the tar archive by offset, so nothing is unpacked.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { config } from './config.js';
import { parseVmdkDescriptor } from './convert.js';
import { mountInfo, mountNfs, unmountNfs, validateAccess } from './datastores.js';
import { mountSmb, normalizeShare, validateSmb } from './smb.js';
import type { FileAccess, SourceApi } from './source.js';
import type { GuestOps, WorkerOps } from './vim.js';
import { getWorkDir, imports as importStore } from './store.js';
import type { ImportItem, ImportShare, ImportSpec, SourceConnection, VmDetail, VmSummary } from './types.js';

export const FILES_SOURCE_ID = 'files';
export const SHARE_ROOT = '/mnt/nodelift-import';
const GiB = 1024 ** 3;

export const importsDir = () => path.join(config.mock ? config.workDir : getWorkDir(), 'imports');
export const partialDir = () => path.join(importsDir(), '.partial');

// ---- tar (OVA) -------------------------------------------------------------------------------------------------

export interface TarMember { name: string; offset: number; size: number }

/** The members of a tar archive with the byte offset of each one's data. Reads headers only. */
export function tarIndex(file: string, max = 2000): TarMember[] {
  const fd = fs.openSync(file, 'r');
  try {
    const total = fs.fstatSync(fd).size;
    const out: TarMember[] = [];
    const hdr = Buffer.alloc(512);
    let pos = 0;
    let longName: string | null = null;
    // A pax header can carry the real size of the next member (POSIX tar, members of 8 GiB and more).
    let paxSize: number | null = null;
    const type0 = (h: Buffer) => ['0', '\0', '7'].includes(String.fromCharCode(h[156] || 48));
    while (pos + 512 <= total && out.length < max) {
      if (fs.readSync(fd, hdr, 0, 512, pos) !== 512) break;
      if (hdr.every((b) => b === 0)) break;
      const str = (a: number, b: number) => hdr.subarray(a, b).toString('utf8').replace(/\0[\s\S]*$/, '');
      const sizeField = hdr.subarray(124, 136);
      let size: number;
      if (sizeField[0] & 0x80) {
        // GNU base-256 size, used for members of 8 GiB and more.
        let n = 0n;
        for (const b of sizeField.subarray(1)) n = n * 256n + BigInt(b);
        size = Number(n);
      } else size = parseInt(str(124, 136).trim() || '0', 8);
      if (paxSize !== null && type0(hdr)) { size = paxSize; }
      if (!Number.isFinite(size) || size < 0) throw new Error(`${path.basename(file)} is not a tar archive (bad size at byte ${pos}).`);
      const type = String.fromCharCode(hdr[156] || 48);
      const magic = str(257, 263);
      if (pos === 0 && !magic.startsWith('ustar')) throw new Error(`${path.basename(file)} is not a tar archive (OVA files are tar archives).`);
      const data = pos + 512;
      if (type === 'L') {
        const buf = Buffer.alloc(Math.min(size, 4096));
        fs.readSync(fd, buf, 0, buf.length, data);
        longName = buf.toString('utf8').replace(/\0[\s\S]*$/, '');
      } else if (type === 'x') {
        const buf = Buffer.alloc(Math.min(size, 65536));
        fs.readSync(fd, buf, 0, buf.length, data);
        const recs = buf.toString('utf8');
        const m = /\d+ path=([^\n]+)\n/.exec(recs);
        if (m) longName = m[1];
        const sz = /\d+ size=(\d+)\n/.exec(recs);
        if (sz) paxSize = Number(sz[1]);
      } else if (type === '0' || type === '\0' || type === '7') {
        const prefix = str(345, 500);
        const name = longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
        out.push({ name: name.replace(/^\.\//, ''), offset: data, size });
        longName = null;
        paxSize = null;
      } else {
        longName = null;
      }
      pos = data + Math.ceil(size / 512) * 512;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

function readMember(file: string, m: TarMember, limit = 16 * 1024 * 1024) {
  if (m.size > limit) throw new Error(`${m.name} in ${path.basename(file)} is larger than ${limit / 1024 / 1024} MiB.`);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(m.size);
    fs.readSync(fd, buf, 0, m.size, m.offset);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

// ---- OVF -------------------------------------------------------------------------------------------------------

const ovfParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', removeNSPrefix: true, parseTagValue: false, isArray: (n) => ['File', 'Disk', 'Item', 'EthernetPortItem', 'StorageItem', 'Network', 'Config', 'VirtualSystem'].includes(n) });

export interface OvfDisk { file: string; capacityBytes: number; compression?: string }
export interface OvfInfo {
  name: string; osType?: string; osDescription?: string; cpu: number; memoryMiB: number; firmware: 'BIOS' | 'EFI';
  disks: OvfDisk[]; nics: Array<{ label: string; network: string }>;
}

/** "byte * 2^30" and similar OVF allocation units, as a multiplier. */
export function ovfUnits(u: string | undefined, fallback: number): number {
  if (!u) return fallback;
  const s = u.replace(/\s+/g, '');
  if (/^byte$/i.test(s)) return 1;
  let m = /^byte\*(\d+)\^(\d+)$/i.exec(s);
  if (m) return Number(m[1]) ** Number(m[2]);
  m = /^(kilo|mega|giga|tera)bytes?$/i.exec(s);
  if (m) return 1024 ** ({ kilo: 1, mega: 2, giga: 3, tera: 4 } as Record<string, number>)[m[1].toLowerCase()];
  throw new Error(`Unknown OVF allocation unit "${u}".`);
}

const text = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'object' ? String((v as { '#text'?: unknown })['#text'] ?? '') : String(v));

export function parseOvf(xml: string): OvfInfo {
  let doc: Record<string, unknown>;
  try { doc = ovfParser.parse(xml); } catch (e) { throw new Error(`The OVF descriptor is not valid XML: ${(e as Error).message}`); }
  const env = doc.Envelope as Record<string, unknown> | undefined;
  if (!env) throw new Error('The OVF descriptor has no Envelope.');
  const files = new Map<string, { href: string; compression?: string }>();
  for (const f of ((env.References as { File?: Array<Record<string, string>> } | undefined)?.File ?? [])) files.set(f['@id'], { href: f['@href'], compression: f['@compression'] });
  const disks = new Map<string, OvfDisk>();
  for (const d of ((env.DiskSection as { Disk?: Array<Record<string, string>> } | undefined)?.Disk ?? [])) {
    const f = files.get(d['@fileRef']);
    if (!f) continue;
    const cap = Number(d['@capacity']);
    if (!Number.isFinite(cap)) throw new Error(`Disk ${d['@diskId']} has a capacity the importer cannot read ("${d['@capacity']}").`);
    disks.set(d['@diskId'], { file: f.href, capacityBytes: cap * ovfUnits(d['@capacityAllocationUnits'], 1), compression: f.compression });
  }
  let vs = env.VirtualSystem as Array<Record<string, unknown>> | undefined;
  if (!vs) vs = ((env.VirtualSystemCollection as Record<string, unknown> | undefined)?.VirtualSystem as Array<Record<string, unknown>> | undefined);
  if (!vs?.length) throw new Error('The OVF descriptor has no VirtualSystem.');
  if (vs.length > 1) throw new Error(`The OVF holds ${vs.length} VMs (a vApp). Export the VMs one by one.`);
  const v = vs[0];
  const os = v.OperatingSystemSection as Record<string, unknown> | undefined;
  const hw = (Array.isArray(v.VirtualHardwareSection) ? v.VirtualHardwareSection[0] : v.VirtualHardwareSection) as Record<string, unknown> | undefined;
  if (!hw) throw new Error('The OVF descriptor has no VirtualHardwareSection.');
  const items = [...((hw.Item as Array<Record<string, unknown>>) ?? []), ...((hw.EthernetPortItem as Array<Record<string, unknown>>) ?? []), ...((hw.StorageItem as Array<Record<string, unknown>>) ?? [])];
  let cpu = 0;
  let memoryMiB = 0;
  const order: OvfDisk[] = [];
  const nics: OvfInfo['nics'] = [];
  for (const it of items) {
    const type = Number(text(it.ResourceType));
    if (type === 3) cpu = Number(text(it.VirtualQuantity)) || cpu;
    else if (type === 4) memoryMiB = Math.round((Number(text(it.VirtualQuantity)) * ovfUnits(text(it.AllocationUnits) || undefined, 1024 ** 2)) / 1024 ** 2) || memoryMiB;
    else if (type === 17) {
      const ref = text(it.HostResource).replace(/^ovf:\/(disk\/)?/, '').replace(/^\/?disk\//, '');
      const d = disks.get(ref);
      if (d) order.push(d);
    } else if (type === 10) {
      nics.push({ label: text(it.ElementName) || `Network adapter ${nics.length + 1}`, network: text(it.Connection) || 'VM Network' });
    }
  }
  // Disks the hardware section does not list are still part of the VM (some exporters list them only in DiskSection).
  for (const d of disks.values()) if (!order.includes(d)) order.push(d);
  const configs = [...((hw.Config as Array<Record<string, string>>) ?? []), ...((v.Config as Array<Record<string, string>>) ?? [])];
  const efi = configs.some((c) => c['@key'] === 'firmware' && /efi/i.test(c['@value'] ?? ''));
  return {
    name: text(v.Name) || String(v['@id'] ?? '') || 'imported-vm',
    osType: os?.['@osType'] as string | undefined,
    osDescription: text(os?.Description) || undefined,
    cpu: cpu || 1,
    memoryMiB: memoryMiB || 1024,
    firmware: efi ? 'EFI' : 'BIOS',
    disks: order,
    nics,
  };
}

// ---- library scan ----------------------------------------------------------------------------------------------

interface Root { dir: string; where: string; shareId?: string; uploads: boolean }

export function roots(): Root[] {
  const out: Root[] = [{ dir: importsDir(), where: 'Uploads', uploads: true }];
  for (const s of importStore.shares()) {
    if (config.mock || mountInfo(s.mountPath).mounted) out.push({ dir: s.mountPath, where: s.name, shareId: s.id, uploads: false });
  }
  return out;
}

const idOf = (abs: string) => `imp-${crypto.createHash('sha256').update(abs).digest('hex').slice(0, 16)}`;
// Extents and helper files of a VMware disk, never a VM by themselves.
const EXTENT_NAME = /-(flat|delta|ctk|sesparse|rdm|rdmp|\d{6}|s\d{3})\.vmdk$/i;
// A file name in an OVF or a VMDK descriptor: a plain name in the same folder, nothing that walks out of it.
const SAFE_REF = /^[^/\\\0]+$/;

function walk(root: string, depth = 3): string[] {
  const out: string[] = [];
  const visit = (dir: string, d: number) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') || out.length >= 2000) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory() && d > 0) visit(p, d - 1);
      else if (e.isFile() && /\.(ova|ovf|vmdk)$/i.test(e.name)) out.push(p);
    }
  };
  visit(root, depth);
  return out;
}

function readHead(file: string, n = 4096) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(n); const got = fs.readSync(fd, b, 0, n, 0); return b.subarray(0, got); } finally { fs.closeSync(fd); }
}

/** What a VMDK file is: a single-file sparse disk, a text descriptor (with its extents), or nothing usable. */
function vmdkKind(file: string): { kind: 'sparse' } | { kind: 'descriptor'; extents: string[] } | { kind: 'bad'; why: string } {
  const head = readHead(file, 64 * 1024);
  if (head.subarray(0, 4).toString('latin1') === 'KDMV') return { kind: 'sparse' };
  if (head.subarray(0, 4).toString('latin1') === 'COWD') return { kind: 'bad', why: 'an ESX 2 (COWD) disk, not supported' };
  const desc = parseVmdkDescriptor(head.toString('utf8'));
  if (!desc) return { kind: 'bad', why: 'not a VMDK disk or descriptor' };
  if (!desc.extents.length) return { kind: 'bad', why: 'a descriptor without extents' };
  const bad = desc.extents.find((x) => !SAFE_REF.test(x.file) || !['FLAT', 'VMFS', 'SPARSE', 'VMFSSPARSE'].includes(x.type));
  if (bad) return { kind: 'bad', why: `extent "${bad.file}" (${bad.type}) is not a file in the same folder` };
  return { kind: 'descriptor', extents: desc.extents.map((x) => x.file) };
}

export interface Resolved { item: ImportItem; abs: string; root: Root; ovf?: OvfInfo; members?: TarMember[] }

function defaultSpec(file: string): ImportSpec {
  const base = path.basename(file).replace(/\.vmdk$/i, '');
  return { name: base, os: /win/i.test(base) ? 'windows' : 'linux', guestFullName: '', cpu: 2, memoryMiB: 4096, firmware: 'BIOS', network: 'VM Network' };
}

function sha256Of(abs: string): string | undefined {
  try {
    const t = fs.readFileSync(`${abs}.sha256`, 'utf8').trim();
    return /^([0-9a-f]{64}|pending)$/.test(t) ? t : undefined;
  } catch { return undefined; }
}

function summarize(ovf: OvfInfo): NonNullable<ImportItem['summary']> {
  return {
    os: ovf.osDescription ?? ovf.osType ?? 'Unknown OS', cpu: ovf.cpu, memoryMiB: ovf.memoryMiB, disks: ovf.disks.length,
    capacityBytes: ovf.disks.reduce((t, d) => t + d.capacityBytes, 0), nics: ovf.nics.length, firmware: ovf.firmware,
  };
}

/** Everything the library holds, with what is wrong with each item that cannot be migrated as it is. */
export function scan(): Resolved[] {
  const out: Resolved[] = [];
  for (const root of roots()) {
    const files = walk(root.dir);
    const used = new Set<string>();
    // OVF and descriptors first: the disks they point at are part of them, not items of their own.
    for (const abs of files.filter((f) => /\.ovf$/i.test(f))) {
      try {
        const ovf = parseOvf(fs.readFileSync(abs, 'utf8'));
        for (const d of ovf.disks) used.add(path.join(path.dirname(abs), d.file));
      } catch { /* reported with the item */ }
    }
    for (const abs of files.filter((f) => /\.vmdk$/i.test(f))) {
      try {
        const k = vmdkKind(abs);
        if (k.kind === 'descriptor') for (const e of k.extents) used.add(path.join(path.dirname(abs), e));
      } catch { /* reported with the item */ }
    }
    for (const abs of files) {
      if (used.has(abs) || EXTENT_NAME.test(abs)) continue;
      const st = fs.statSync(abs);
      const kind = abs.toLowerCase().endsWith('.ova') ? 'ova' : abs.toLowerCase().endsWith('.ovf') ? 'ovf' : 'vmdk';
      const item: ImportItem = {
        id: idOf(abs), kind, name: path.basename(abs), file: path.relative(root.dir, abs), where: root.where, shareId: root.shareId,
        sizeBytes: st.size, modified: st.mtime.toISOString(), sha256: root.uploads ? sha256Of(abs) : undefined,
      };
      const r: Resolved = { item, abs, root };
      try {
        if (kind === 'ova') {
          r.members = tarIndex(abs);
          const ovfM = r.members.find((m) => /\.ovf$/i.test(m.name));
          if (!ovfM) throw new Error('No .ovf descriptor inside the OVA.');
          r.ovf = parseOvf(readMember(abs, ovfM).toString('utf8'));
          for (const d of r.ovf.disks) {
            if (!SAFE_REF.test(d.file) && !/^[\w.-]+(\/[\w.-]+)?$/.test(d.file)) throw new Error(`Disk file name "${d.file}" is not allowed.`);
            if (d.compression) throw new Error(`Disk ${d.file} is ${d.compression}-compressed inside the OVA. Export it again without compression.`);
            if (!r.members.some((m) => m.name === d.file)) throw new Error(`${d.file} is listed in the OVF but missing from the OVA.`);
          }
        } else if (kind === 'ovf') {
          r.ovf = parseOvf(fs.readFileSync(abs, 'utf8'));
          for (const d of r.ovf.disks) {
            if (!SAFE_REF.test(d.file)) throw new Error(`Disk file "${d.file}" is not in the OVF's folder.`);
            if (d.compression) throw new Error(`Disk ${d.file} is ${d.compression}-compressed. Unpack it first.`);
            if (!fs.existsSync(path.join(path.dirname(abs), d.file))) throw new Error(`${d.file} is listed in the OVF but not in its folder.`);
          }
        } else {
          const k = vmdkKind(abs);
          if (k.kind === 'bad') throw new Error(`This VMDK is ${k.why}.`);
          if (k.kind === 'descriptor') {
            const missing = k.extents.find((e) => !fs.existsSync(path.join(path.dirname(abs), e)));
            if (missing) throw new Error(`Extent ${missing} is not in the same folder. Upload it too.`);
          }
          const set = importStore.spec(item.id);
          item.spec = set ?? defaultSpec(abs);
          item.specSet = !!set;
        }
        if (r.ovf) {
          item.name = r.ovf.name;
          if (!r.ovf.disks.length) throw new Error('The OVF lists no disks.');
          item.summary = summarize(r.ovf);
        }
      } catch (e) {
        item.problem = (e as Error).message;
      }
      out.push(r);
    }
  }
  return out;
}

export function findItem(id: string): Resolved {
  const r = scan().find((x) => x.item.id === id);
  if (!r) throw new Error('The imported file is no longer in the library. It may have been deleted or its share unmounted.');
  return r;
}

// ---- disks for qemu-img ----------------------------------------------------------------------------------------

/** What qemu-img reads for disk idx: a VMDK file, or a json: spec that opens a VMDK inside an OVA by offset. */
export function diskInput(r: Resolved, idx: number): { input: string; format: 'vmdk' | 'json' } {
  const inside = path.resolve(r.root.dir);
  if (!path.resolve(r.abs).startsWith(`${inside}/`)) throw new Error('The imported file is outside the import library.');
  if (r.item.kind === 'vmdk') {
    if (idx !== 0) throw new Error('A lone VMDK has one disk.');
    return { input: r.abs, format: 'vmdk' };
  }
  const d = r.ovf?.disks[idx];
  if (!d) throw new Error(`Disk ${idx + 1} is not in the OVF.`);
  if (r.item.kind === 'ovf') return { input: path.join(path.dirname(r.abs), d.file), format: 'vmdk' };
  const m = r.members?.find((x) => x.name === d.file);
  if (!m) throw new Error(`${d.file} is not in the OVA.`);
  const spec = { driver: 'vmdk', file: { driver: 'raw', offset: m.offset, size: m.size, file: { driver: 'file', filename: r.abs } } };
  return { input: `json:${JSON.stringify(spec)}`, format: 'json' };
}

export function qemuVirtualSize(input: string, format: 'vmdk' | 'json'): Promise<number> {
  return new Promise((resolve, reject) => {
    const p = spawn('qemu-img', ['info', '--output=json', ...(format === 'vmdk' ? ['-f', 'vmdk'] : []), input]);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`qemu-img cannot read the disk: ${err.trim().slice(-300)}`));
      try { resolve(Number(JSON.parse(out)['virtual-size'])); } catch (e) { reject(e); }
    });
  });
}

// ---- VM view of an item ----------------------------------------------------------------------------------------

/** The VM an import item describes, in the shape the engine and the wizard use for a vCenter VM. */
export async function vmOf(r: Resolved): Promise<VmDetail> {
  if (r.item.problem) throw new Error(`${r.item.file}: ${r.item.problem}`);
  const where = `${r.item.where}: ${r.item.file}`;
  const base = { id: r.item.id, sourceId: FILES_SOURCE_ID, powerState: 'POWERED_OFF' as const, datacenter: 'Import library' };
  if (r.item.kind === 'vmdk') {
    const s = r.item.spec!;
    let cap = 0;
    try { cap = config.mock ? 20 * GiB : await qemuVirtualSize(r.abs, 'vmdk'); } catch (e) { throw new Error(`${r.item.file}: ${(e as Error).message}`); }
    return {
      ...base, name: s.name, cpu: s.cpu, memoryMiB: s.memoryMiB,
      guestOS: s.os === 'windows' ? 'windowsGuest' : 'otherLinux64Guest', guestFullName: s.guestFullName || (s.os === 'windows' ? 'Microsoft Windows' : 'Linux'),
      firmware: s.firmware,
      disks: [{ key: 'disk-0', label: 'Hard disk 1', capacityBytes: cap, vmdkFile: where, datastore: r.item.where, path: r.item.file, isSnapshotDelta: false }],
      nics: [{ key: 'nic-0', label: 'Network adapter 1', mac: '', networkId: s.network, networkName: s.network }],
      committedBytes: r.item.sizeBytes,
    };
  }
  const ovf = r.ovf!;
  const disks = [];
  for (let i = 0; i < ovf.disks.length; i++) {
    let cap = ovf.disks[i].capacityBytes;
    if (!config.mock) {
      const { input, format } = diskInput(r, i);
      try { cap = await qemuVirtualSize(input, format); } catch (e) { throw new Error(`${ovf.disks[i].file}: ${(e as Error).message}`); }
    }
    disks.push({ key: `disk-${i}`, label: `Hard disk ${i + 1}`, capacityBytes: cap, vmdkFile: `${where} / ${ovf.disks[i].file}`, datastore: r.item.where, path: ovf.disks[i].file, isSnapshotDelta: false });
  }
  const osText = ovf.osDescription ?? '';
  return {
    ...base, name: ovf.name, cpu: ovf.cpu, memoryMiB: ovf.memoryMiB,
    guestOS: ovf.osType || (/windows/i.test(osText) ? 'windowsGuest' : 'otherLinux64Guest'),
    guestFullName: osText || undefined,
    firmware: ovf.firmware,
    disks,
    nics: ovf.nics.map((n, i) => ({ key: `nic-${i}`, label: n.label, mac: '', networkId: n.network, networkName: n.network })),
    committedBytes: r.item.sizeBytes,
  };
}

/** The import library as a source: no power, no guest, no worker VM; the disks are read in place by the engine. */
export class FileSource implements SourceApi {
  readonly conn: SourceConnection = { id: FILES_SOURCE_ID, kind: 'esxi', host: 'Import library', username: '', password: '', allowSelfSigned: false };
  async test() { return `${scan().length} item(s) in the import library.`; }
  async listVms(): Promise<VmSummary[]> {
    return scan().filter((r) => !r.item.problem).map((r) => {
      const s = r.item.summary;
      return {
        id: r.item.id, sourceId: FILES_SOURCE_ID, name: r.item.spec?.name ?? r.item.name, powerState: 'POWERED_OFF',
        cpu: s?.cpu ?? r.item.spec?.cpu ?? 0, memoryMiB: s?.memoryMiB ?? r.item.spec?.memoryMiB ?? 0, datacenter: 'Import library', esxiHost: `${r.item.where}: ${r.item.file}`,
      };
    });
  }
  async listDatastores() { return []; }
  async getVm(id: string) { return vmOf(findItem(id)); }
  async getPowerState() { return 'POWERED_OFF' as const; }
  private none(): never { throw new Error('An imported file has no running VM.'); }
  async shutdownGuest() { this.none(); }
  async powerOff() { this.none(); }
  async powerOn() { this.none(); }
  fileAccess(): FileAccess { return this.none(); }
  async downloadFile(): Promise<number> { return this.none(); }
  async probeRange() { return { ok: false, reason: 'Imported files are read in place.' }; }
  workerOps(): WorkerOps { return this.none(); }
  guest(): GuestOps { return this.none(); }
}

// ---- shares ----------------------------------------------------------------------------------------------------

export function importShareProblem(x: ImportShare): string | null {
  if (!/^[A-Za-z0-9-]{1,40}$/.test(x.id)) return 'bad id';
  if (!x.name || x.name.length > 60) return 'a name of 1 to 60 characters is needed';
  if (x.mountPath !== `${SHARE_ROOT}/${x.id}`) return `the mount path must be ${SHARE_ROOT}/${x.id}`;
  if (x.kind === 'nfs') return validateAccess({ datastore: '_import', mode: 'mount', mountPath: x.mountPath, nfsSource: x.source, mountOptions: x.mountOptions });
  if (x.kind === 'smb') return validateSmb({ source: x.source, mountPath: x.mountPath, username: x.username ?? '', domain: x.domain, mountOptions: x.mountOptions });
  return 'kind must be nfs or smb';
}

export function normalizeImportShare(b: Partial<ImportShare>, id: string): ImportShare {
  const kind = b.kind === 'smb' ? 'smb' : 'nfs';
  return {
    id, name: String(b.name ?? '').trim(), kind,
    source: kind === 'smb' ? normalizeShare(String(b.source ?? '')) : String(b.source ?? '').trim(),
    mountPath: `${SHARE_ROOT}/${id}`,
    mountOptions: String(b.mountOptions ?? '').trim() || undefined,
    username: kind === 'smb' ? String(b.username ?? '').trim() : undefined,
    domain: kind === 'smb' ? String(b.domain ?? '').trim() || undefined : undefined,
    password: kind === 'smb' ? (b.password ? String(b.password) : undefined) : undefined,
  };
}

/** Mount a share read-only. SMB gets "ro" added; NFS must carry it (the NFS mount refuses a source without it). */
export async function mountShare(x: ImportShare) {
  if (x.kind === 'nfs') return mountNfs({ datastore: '_import', mode: 'mount', mountPath: x.mountPath, nfsSource: x.source, mountOptions: x.mountOptions || 'ro,vers=3,nolock' }, 'source');
  const opts = (x.mountOptions || 'vers=3.0').split(',').filter((o) => o && o !== 'rw');
  if (!opts.includes('ro')) opts.push('ro');
  return mountSmb({ source: x.source, mountPath: x.mountPath, username: x.username ?? '', domain: x.domain, password: x.password, mountOptions: opts.join(',') });
}

export function unmountShare(x: ImportShare) {
  return unmountNfs({ datastore: '_import', mode: 'mount', mountPath: x.mountPath });
}

/** Mount the saved shares again after a restart; a failure is only logged (the Import page shows the state). */
export async function remountShares() {
  for (const x of importStore.shares()) {
    if (config.mock || mountInfo(x.mountPath).mounted) continue;
    const r = await mountShare(x).catch((e: Error) => ({ ok: false, message: e.message }));
    console.log(`[import] share ${x.name}: ${r.message}`);
  }
}

// ---- uploads ---------------------------------------------------------------------------------------------------

export interface UploadMeta { id: string; name: string; size: number; received: number; started: string }

const UPLOAD_NAME = /^[\w.() -]{1,120}\.(ova|ovf|vmdk)$/i;
export const CHUNK_MAX = 64 * 1024 * 1024;
const hashers = new Map<string, { hash: crypto.Hash; at: number }>();
const busy = new Set<string>();

const metaFile = (id: string) => path.join(partialDir(), `${id}.json`);
const dataFile = (id: string) => path.join(partialDir(), `${id}.part`);
const validId = (id: string) => /^[0-9a-f]{24}$/.test(id);

export function listUploads(): UploadMeta[] {
  let names: string[] = [];
  try { names = fs.readdirSync(partialDir()).filter((f) => f.endsWith('.json')); } catch { return []; }
  return names.map((f) => {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(partialDir(), f), 'utf8')) as UploadMeta;
      m.received = fs.existsSync(dataFile(m.id)) ? fs.statSync(dataFile(m.id)).size : 0;
      return m;
    } catch { return null; }
  }).filter((m): m is UploadMeta => !!m);
}

export function freeBytes(dir = importsDir()) {
  fs.mkdirSync(dir, { recursive: true });
  const st = fs.statfsSync(dir);
  return st.bavail * st.bsize;
}

/** Starts an upload, or returns the one already started for the same file name and size (resume after a reload). */
export function startUpload(name: string, size: number): UploadMeta {
  if (!UPLOAD_NAME.test(name)) throw new Error('Upload an .ova, .ovf or .vmdk file whose name has letters, digits, spaces, dots, dashes, underscores or brackets only.');
  if (!Number.isInteger(size) || size <= 0) throw new Error('The file is empty.');
  const same = listUploads().find((u) => u.name === name && u.size === size);
  if (same) return same;
  if (fs.existsSync(path.join(importsDir(), name))) throw new Error(`${name} is already in the library. Delete it first to upload it again.`);
  const free = freeBytes();
  const reserved = listUploads().reduce((t, u) => t + (u.size - u.received), 0);
  // Keep 2 GiB for the jobs' own files.
  if (size + reserved + 2 * GiB > free) {
    throw new Error(`Not enough space in ${importsDir()}: ${(size / GiB).toFixed(1)} GiB needed, ${(free / GiB).toFixed(1)} GiB free${reserved ? ` (${(reserved / GiB).toFixed(1)} GiB still promised to unfinished uploads)` : ''}.`);
  }
  fs.mkdirSync(partialDir(), { recursive: true, mode: 0o700 });
  const meta: UploadMeta = { id: crypto.randomBytes(12).toString('hex'), name, size, received: 0, started: new Date().toISOString() };
  fs.writeFileSync(metaFile(meta.id), JSON.stringify(meta));
  fs.writeFileSync(dataFile(meta.id), '');
  hashers.set(meta.id, { hash: crypto.createHash('sha256'), at: 0 });
  return meta;
}

export function uploadMeta(id: string): UploadMeta {
  if (!validId(id)) throw new Error('Unknown upload.');
  const m = listUploads().find((u) => u.id === id);
  if (!m) throw new Error('Unknown upload. It may have been cancelled.');
  return m;
}

/** Appends one piece at exactly the offset the server has; a repeated or skipped piece is refused, not mixed in. */
export async function appendChunk(id: string, offset: number, body: NodeJS.ReadableStream, length: number): Promise<UploadMeta> {
  const m = uploadMeta(id);
  if (offset !== m.received) throw Object.assign(new Error(`The server has ${m.received} bytes of this file; send from there.`), { status: 409, received: m.received });
  if (!Number.isInteger(length) || length <= 0 || length > CHUNK_MAX) throw new Error(`A piece must be 1 byte to ${CHUNK_MAX / 1024 / 1024} MiB.`);
  if (offset + length > m.size) throw new Error('The piece goes past the end of the file.');
  // One piece at a time per upload: two pieces sent at once would both pass the offset check.
  if (busy.has(id)) throw Object.assign(new Error('A piece of this upload is still being written.'), { status: 409, received: m.received });
  busy.add(id);
  try {
    const h = hashers.get(id);
    const chunks: Buffer[] = [];
    let got = 0;
    await new Promise<void>((resolve, reject) => {
      let ended = false;
      body.on('data', (c: Buffer) => {
        got += c.length;
        if (got > length) { reject(new Error('The piece is longer than announced.')); return; }
        chunks.push(c);
      });
      body.on('end', () => { ended = true; resolve(); });
      body.on('error', reject);
      body.on('close', () => { if (!ended) reject(new Error('The upload of this piece was interrupted.')); });
    });
    if (got !== length) throw new Error(`The piece arrived incomplete (${got} of ${length} bytes). Send it again.`);
    const buf = Buffer.concat(chunks);
    fs.appendFileSync(dataFile(id), buf);
    if (h && h.at === offset) { h.hash.update(buf); h.at += buf.length; } else hashers.delete(id);
    return { ...m, received: m.received + buf.length };
  } finally {
    busy.delete(id);
  }
}

export function cancelUpload(id: string) {
  uploadMeta(id);
  fs.rmSync(dataFile(id), { force: true });
  fs.rmSync(metaFile(id), { force: true });
  hashers.delete(id);
}

/** The last piece is in: move the file into the library and work out its SHA-256 (in the background if needed). */
export function finishUpload(id: string): ImportItem | null {
  const m = uploadMeta(id);
  if (m.received !== m.size) throw new Error(`The file is not complete: ${m.received} of ${m.size} bytes.`);
  const dest = path.join(importsDir(), m.name);
  if (fs.existsSync(dest)) throw new Error(`${m.name} is already in the library.`);
  fs.renameSync(dataFile(id), dest);
  fs.rmSync(metaFile(id), { force: true });
  const h = hashers.get(id);
  hashers.delete(id);
  if (h && h.at === m.size) fs.writeFileSync(`${dest}.sha256`, h.hash.digest('hex'));
  else {
    // The worker restarted mid-upload: hash the whole file once, without holding up the reply.
    fs.writeFileSync(`${dest}.sha256`, 'pending');
    const hash = crypto.createHash('sha256');
    fs.createReadStream(dest).on('data', (c) => hash.update(c)).on('end', () => fs.writeFileSync(`${dest}.sha256`, hash.digest('hex')))
      .on('error', () => fs.rmSync(`${dest}.sha256`, { force: true }));
  }
  return scan().find((r) => r.abs === dest)?.item ?? null;
}

/** Deletes an uploaded item and the files that belong to it (extents, OVF disks). Files on shares are never deleted. */
export function deleteUploaded(id: string) {
  const r = findItem(id);
  if (!r.root.uploads) throw new Error('Files on a share are not deleted from here. Remove them on the share itself.');
  const dir = path.dirname(r.abs);
  const extra: string[] = [];
  if (r.item.kind === 'ovf' && r.ovf) extra.push(...r.ovf.disks.map((d) => path.join(dir, d.file)));
  if (r.item.kind === 'vmdk') { const k = vmdkKind(r.abs); if (k.kind === 'descriptor') extra.push(...k.extents.map((e) => path.join(dir, e))); }
  for (const f of [r.abs, `${r.abs}.sha256`, ...extra]) {
    if (path.resolve(f).startsWith(`${path.resolve(r.root.dir)}/`)) fs.rmSync(f, { force: true });
  }
  importStore.setSpec(id, null);
}

export function checkSpec(b: Partial<ImportSpec>): ImportSpec {
  const name = String(b.name ?? '').trim();
  if (!name || name.length > 80) throw new Error('The VM name needs 1 to 80 characters.');
  const cpu = Number(b.cpu);
  const mem = Number(b.memoryMiB);
  if (!Number.isInteger(cpu) || cpu < 1 || cpu > 128) throw new Error('vCPU must be 1 to 128.');
  if (!Number.isInteger(mem) || mem < 256 || mem > 4 * 1024 * 1024) throw new Error('Memory must be 256 MiB to 4 TiB.');
  const network = String(b.network ?? '').trim() || 'VM Network';
  if (network.length > 80) throw new Error('The network label is too long.');
  return {
    name, os: b.os === 'windows' ? 'windows' : 'linux', guestFullName: String(b.guestFullName ?? '').trim().slice(0, 120),
    cpu, memoryMiB: mem, firmware: b.firmware === 'EFI' ? 'EFI' : 'BIOS', network,
  };
}
