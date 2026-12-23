import { looseName, type HvmHostApi } from './hvm.js';
import type { FileAccess, SourceApi } from './source.js';
import type { SourceConnection, VcDatastore, VmDetail, VmDisk, VmSummary } from './types.js';
import type { GuestOps, WorkerOps } from './vim.js';
import type { VmeApi, VmeInstanceInfo } from './vme.js';

// A saved VME Manager read as a migration source (VME to VME, cold). VME lists the instances; the disks are read on the
// HVM node that runs the domain, over SSH, once the instance is stopped. The source instance is never changed.

export const VME_SOURCE_PREFIX = 'vme:';
export const isVmeSourceId = (id: string | undefined) => !!id && id.startsWith(VME_SOURCE_PREFIX);
export const vmeIdOfSource = (id: string) => id.slice(VME_SOURCE_PREFIX.length);

const POWER: Record<string, VmSummary['powerState']> = { running: 'POWERED_ON', stopped: 'POWERED_OFF', suspended: 'SUSPENDED' };
const powerOf = (status: string): VmSummary['powerState'] => POWER[status] ?? (/stop|off/.test(status) ? 'POWERED_OFF' : 'POWERED_ON');

/** Where one source instance runs: the HVM node and the libvirt domain name there. */
export interface VmeDomainRef { api: HvmHostApi; name: string }

function notHere(what: string): never {
  throw new Error(`${what} is not available for a VME source.`);
}

export class VmeSource implements SourceApi {
  readonly conn: SourceConnection;

  constructor(private vmeId: string, private label: string, private vme: VmeApi, private hosts: HvmHostApi[]) {
    this.conn = { id: `${VME_SOURCE_PREFIX}${vmeId}`, kind: 'vme', host: label, username: '', password: '', allowSelfSigned: false };
  }

  async test() { return this.vme.test(); }

  async listVms(): Promise<VmSummary[]> {
    const list = await this.vme.listInstances();
    return list.map((i) => this.summary(i));
  }

  private summary(i: VmeInstanceInfo): VmSummary {
    return {
      id: String(i.id), sourceId: this.conn.id, name: i.name, powerState: powerOf(i.status),
      cpu: i.cores ?? 0, memoryMiB: i.memoryMiB ?? 0, datacenter: this.label, esxiHost: i.host,
    };
  }

  /** The node whose libvirt knows this instance. VME names the domain after the instance (spaces kept). */
  async findDomain(name: string): Promise<VmeDomainRef> {
    if (!this.hosts.length) throw new Error(`No HVM host is saved for ${this.label}. Add its nodes under Connections, HVM hosts, so the disks can be read over SSH.`);
    const failed: string[] = [];
    for (const api of this.hosts) {
      try {
        const doms = await api.listDomains();
        const hit = doms.find((d) => d.name === name) ?? doms.find((d) => looseName(d.name) === looseName(name));
        if (hit) return { api, name: hit.name };
      } catch (e) {
        failed.push(`${api.conn.host}: ${(e as Error).message}`);
      }
    }
    throw new Error(`No saved HVM host of ${this.label} has a domain named "${name}".${failed.length ? ` Not checked: ${failed.join('; ')}.` : ' Add every node of that cluster under Connections, HVM hosts.'}`);
  }

  async getVm(id: string): Promise<VmDetail> {
    const i = await this.vme.getInstanceInfo(Number(id));
    const dom = await this.findDomain(i.name);
    const all = await dom.api.domainDisks(dom.name);
    const disks: VmDisk[] = [];
    for (const d of all.filter((x) => x.device === 'disk' && x.source)) {
      const info = await dom.api.imageInfo(d.source);
      disks.push({
        key: d.target, label: `Disk ${disks.length + 1} (${d.target}, ${d.bus})`, capacityBytes: info.virtualSize,
        // vmdkFile carries the volume path so the job log and the checks that need "a file" keep working.
        vmdkFile: d.source, datastore: dom.api.conn.host, path: d.source,
        // A volume with a backing file holds only the changes; copying it alone would lose the rest of the disk.
        isSnapshotDelta: !!info.backingFile,
      });
    }
    const firmware = await dom.api.domainFirmware(dom.name);
    const osText = i.osName ?? (i.os === 'other' ? '' : i.os);
    return {
      ...this.summary(i),
      esxiHost: dom.api.conn.host,
      guestOS: i.os === 'windows' ? 'windows' : i.os === 'linux' ? 'linux' : 'other',
      guestFullName: osText ? osText.replace(/\b\w/g, (c) => c.toUpperCase()) : undefined,
      firmware,
      disks,
      nics: i.networks.map((n, k) => ({ key: String(k), label: `Network adapter ${k + 1}`, mac: '', networkId: `vme-net-${n.id}`, networkName: n.name ?? `Network ${n.id}` })),
    };
  }

  async getPowerState(id: string) {
    return powerOf((await this.vme.getInstanceInfo(Number(id))).status);
  }

  /** VME's stop is a guest shutdown through the agent or ACPI; the job waits for the domain to be shut off. */
  async shutdownGuest(id: string) { await this.vme.stopInstance(Number(id)); }
  async powerOff(id: string) {
    const i = await this.vme.getInstanceInfo(Number(id));
    const dom = await this.findDomain(i.name);
    await dom.api.destroy(dom.name);
  }
  async powerOn(id: string) { await this.vme.startInstance(Number(id)); }

  async listDatastores(): Promise<VcDatastore[]> { return []; }
  fileAccess(): FileAccess { return notHere('Datastore access'); }
  async downloadFile(): Promise<number> { return notHere('Download'); }
  async probeRange() { return { ok: false, reason: 'Not a VMware source.' }; }
  workerOps(): WorkerOps { return notHere('The worker VM'); }
  guest(): GuestOps { return notHere('Guest operations (VMware Tools)'); }
}
