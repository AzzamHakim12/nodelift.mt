import { XMLParser } from 'fast-xml-parser';
import { fetch } from 'undici';
import { dispatcher } from './http.js';
import type { GuestNic, VmCdrom, SourceConnection, VcDatastore, VmDetail, VmDisk, VmNic, VmSummary } from './types.js';

// Minimal vSphere Web Services (SOAP, vim25) client. Used for what the vCenter
// REST API cannot do (non-persistent disk attach, ESXi without vCenter).
// Element order inside specs follows the vim25 XSD sequences; ESXi rejects
// out-of-order elements.

export interface MoRef { type: string; value: string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type X = any;

const SOAP_ACTION = 'urn:vim25/6.7';

const ARRAY_TAGS = new Set([
  'objects', 'propSet', 'VirtualDevice', 'ManagedObjectReference', 'device', 'missingSet',
  'changedArea', 'rootSnapshotList', 'childSnapshotList',
]);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  parseTagValue: false,
  isArray: (name) => ARRAY_TAGS.has(name),
});

/** The SOAP reply as objects (exported for the parser regression test). */
export const parseXml = (text: string) => parser.parse(text);

export const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const mo = (tag: string, m: MoRef) => `<${tag} type="${xmlEsc(m.type)}">${xmlEsc(m.value)}</${tag}>`;
export const txt = (x: X): string => (x === undefined || x === null ? '' : typeof x === 'object' ? String(x['#text'] ?? '') : String(x));
const num = (x: X) => Number(txt(x) || 0);
const asArr = <T = X>(x: X): T[] => (x === undefined || x === null ? [] : Array.isArray(x) ? x : [x]);
const toRef = (x: X): MoRef => ({ type: String(x?.['@type'] ?? ''), value: txt(x) });
const xsiType = (x: X): string => String(x?.['@xsi:type'] ?? '');

export class VimFault extends Error {
  constructor(public faultType: string, message: string) { super(message); }
}

export interface ScsiSlot { controllerKey: number; unitNumber: number; controller: string; paravirtual?: boolean }

export interface WorkerController { key: number; busNumber: number; type: string; label: string }

export interface WorkerVmInfo {
  name: string;
  host: string;
  hostDatastores: string[];
  freeSlots: ScsiSlot[];
  controllers: WorkerController[];
  disks: Array<{ key: number; fileName: string; capacityBytes: number; controllerKey: number; unitNumber: number; diskMode?: string }>;
  powerState: string;
}

/** Disk sharing and guest network details that the vCenter REST API does not return. */
export interface VmExtras {
  disks: Record<string, { sharing: VmDisk['sharing']; sharedBus: VmDisk['sharedBus']; rdm: boolean }>;
  committedBytes?: number;
  guestNet: GuestNic[];
}

/** Disk operations on the worker VM. Implemented by VimClient and by the demo mode. */
export interface WorkerOps {
  findVmByBiosUuid(uuids: string[]): Promise<{ moref: string; name: string } | null>;
  workerInfo(moref: string): Promise<WorkerVmInfo>;
  /** Attach an existing VMDK as independent-nonpersistent: guest writes go to a redo log that is discarded. */
  attachExisting(moref: string, fileName: string, slot: ScsiSlot): Promise<number>;
  createDisk(moref: string, datastore: string, capacityBytes: number, slot: ScsiSlot): Promise<{ key: number; fileName: string }>;
  /** Finds the disk by key, then by file name. Returns false when it is no longer on the VM. */
  removeDisk(moref: string, deviceKey: number, destroyFile: boolean, fileName?: string): Promise<boolean>;
  /** Other VMs that have any of these VMDK files attached (shared disks). */
  diskUsers(files: string[], exceptVm: string): Promise<Array<{ vm: string; name: string; file: string }>>;
  /** Connect or disconnect every NIC of a VM, now and at power-on. */
  setNicsConnected(vmId: string, connected: boolean): Promise<number>;
  vmExtras(vmId: string): Promise<VmExtras>;
}

/** A disk as recorded in a snapshot: the file that holds its state at that point, and its CBT change id. */
export interface SnapshotDisk { key: string; fileName: string; capacityBytes: number; changeId: string }

/** Snapshots and Changed Block Tracking, for warm migration. */
export interface WarmOps {
  cbtEnabled(vmId: string): Promise<boolean>;
  /** Turns CBT on; it starts tracking at the next stun (snapshot create or power cycle). */
  enableCbt(vmId: string): Promise<void>;
  /** Crash-consistent snapshot without memory. Returns the snapshot's managed object id. */
  createSnapshot(vmId: string, name: string, description: string): Promise<string>;
  snapshotDisks(snapshot: string): Promise<SnapshotDisk[]>;
  /** Areas changed since `changeId` up to the snapshot, in bytes. */
  changedAreas(vmId: string, snapshot: string, deviceKey: string, capacityBytes: number, changeId: string): Promise<Array<{ start: number; length: number }>>;
  removeSnapshot(snapshot: string): Promise<void>;
  /** Snapshots of a VM whose name starts with `prefix`. */
  snapshotsNamed(vmId: string, prefix: string): Promise<Array<{ id: string; name: string }>>;
  /** Number of snapshots the VM has, of any name. */
  snapshotCount(vmId: string): Promise<number>;
}

export interface GuestAuth { username: string; password: string }

/** Files and processes inside a running guest, through VMware Tools (Guest Operations API). */
export interface GuestOps {
  status(vmId: string): Promise<{ toolsRunning: boolean; opsReady: boolean }>;
  makeTempDir(vmId: string, auth: GuestAuth, prefix: string): Promise<string>;
  upload(vmId: string, auth: GuestAuth, guestPath: string, data: Buffer): Promise<void>;
  start(vmId: string, auth: GuestAuth, program: string, args: string, cwd?: string): Promise<number>;
  waitExit(vmId: string, auth: GuestAuth, pid: number, signal: AbortSignal, timeoutMs: number): Promise<number>;
  download(vmId: string, auth: GuestAuth, guestPath: string): Promise<Buffer>;
  removeDir(vmId: string, auth: GuestAuth, guestPath: string): Promise<void>;
  reboot(vmId: string): Promise<void>;
  ejectCdrom(vmId: string, key: string): Promise<void>;
  env(vmId: string, auth: GuestAuth, name: string): Promise<string>;
}

interface ServiceContent {
  rootFolder: MoRef;
  guestOperationsManager: MoRef | null;
  propertyCollector: MoRef;
  viewManager: MoRef;
  searchIndex: MoRef;
  sessionManager: MoRef;
  apiType: string;      // VirtualCenter | HostAgent
  fullName: string;
}

const POWER: Record<string, VmSummary['powerState']> = { poweredOn: 'POWERED_ON', poweredOff: 'POWERED_OFF', suspended: 'SUSPENDED' };

/** "windows9Server64Guest" -> "WINDOWS_9_SERVER_64", close to the REST guest_OS enum the UI checks. */
export function guestIdToEnum(id: string) {
  return id.replace(/Guest$/, '').replace(/([a-z])([A-Z0-9])/g, '$1_$2').replace(/([0-9])([A-Za-z])/g, '$1_$2').toUpperCase();
}

export class VimClient implements WorkerOps, GuestOps, WarmOps {
  private cookie = '';
  private sc: ServiceContent | null = null;

  constructor(private conn: Pick<SourceConnection, 'host' | 'username' | 'password' | 'allowSelfSigned'>) {}

  private get url() { return `https://${this.conn.host}/sdk`; }

  private async post(body: string): Promise<X> {
    let res;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'text/xml; charset=utf-8',
          soapaction: SOAP_ACTION,
          ...(this.cookie ? { cookie: this.cookie } : {}),
        },
        body: '<?xml version="1.0" encoding="UTF-8"?>'
          + '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
          + `<soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`,
        dispatcher: dispatcher(this.conn.allowSelfSigned),
      });
    } catch (e) {
      const cause = (e as { cause?: { message?: string } }).cause;
      throw new Error(`Could not connect to ${this.conn.host} (SOAP): ${cause?.message ?? (e as Error).message}`);
    }
    const setCookie = res.headers.get('set-cookie');
    const m = setCookie && /vmware_soap_session=("[^"]*"|[^;]*)/.exec(setCookie);
    if (m) this.cookie = `vmware_soap_session=${m[1]}`;
    const text = await res.text();
    let doc: X;
    try { doc = parseXml(text); } catch { throw new Error(`Cannot parse the SOAP response from ${this.conn.host} (HTTP ${res.status}).`); }
    const env = doc[Object.keys(doc).find((k) => k.endsWith('Envelope')) ?? ''];
    const bodyNode = env?.[Object.keys(env ?? {}).find((k) => k.endsWith('Body')) ?? ''];
    if (!bodyNode) throw new Error(`The response from ${this.conn.host} is not SOAP (HTTP ${res.status}). Make sure the host is vCenter or ESXi.`);
    const faultKey = Object.keys(bodyNode).find((k) => k.endsWith('Fault'));
    if (faultKey) {
      const f = bodyNode[faultKey];
      const detail = f.detail ? Object.keys(f.detail)[0] ?? '' : '';
      throw new VimFault(detail.replace(/Fault$/, ''), txt(f.faultstring) || detail || 'SOAP fault');
    }
    const key = Object.keys(bodyNode).find((k) => !k.startsWith('@'));
    return key ? bodyNode[key]?.returnval : undefined;
  }

  private async content(): Promise<ServiceContent> {
    if (this.sc) return this.sc;
    const r = await this.post('<RetrieveServiceContent xmlns="urn:vim25"><_this type="ServiceInstance">ServiceInstance</_this></RetrieveServiceContent>');
    this.sc = {
      rootFolder: toRef(r.rootFolder),
      guestOperationsManager: r.guestOperationsManager ? toRef(r.guestOperationsManager) : null,
      propertyCollector: toRef(r.propertyCollector),
      viewManager: toRef(r.viewManager),
      searchIndex: toRef(r.searchIndex),
      sessionManager: toRef(r.sessionManager),
      apiType: txt(r.about?.apiType),
      fullName: txt(r.about?.fullName),
    };
    return this.sc;
  }

  private async login() {
    const sc = await this.content();
    await this.post(`<Login xmlns="urn:vim25">${mo('_this', sc.sessionManager)}<userName>${xmlEsc(this.conn.username)}</userName><password>${xmlEsc(this.conn.password)}</password></Login>`);
  }

  /** Invoke a method, logging in first and once more if the session expired. */
  async invoke(method: string, args: string): Promise<X> {
    if (!this.cookie) await this.login();
    const body = `<${method} xmlns="urn:vim25">${args}</${method}>`;
    try {
      return await this.post(body);
    } catch (e) {
      if (e instanceof VimFault && e.faultType === 'NotAuthenticated') {
        this.cookie = '';
        await this.login();
        return this.post(body);
      }
      throw e;
    }
  }

  async about() {
    if (!this.cookie) await this.login();
    const sc = await this.content();
    return { apiType: sc.apiType, fullName: sc.fullName };
  }

  /** RetrievePropertiesEx with paging. Returns one record per object: { _ref, [path]: rawValue }. */
  async retrieve(type: string, paths: string[], objs: MoRef[] | 'all'): Promise<Array<Record<string, X> & { _ref: MoRef }>> {
    const sc = await this.content();
    if (!this.cookie) await this.login();
    let view: MoRef | null = null;
    let objectSet: string;
    if (objs === 'all') {
      const v = await this.invoke('CreateContainerView', `${mo('_this', sc.viewManager)}${mo('container', sc.rootFolder)}<type>${type}</type><recursive>true</recursive>`);
      view = toRef(v);
      objectSet = `<objectSet>${mo('obj', view)}<skip>true</skip><selectSet xsi:type="TraversalSpec"><name>tv</name><type>ContainerView</type><path>view</path><skip>false</skip></selectSet></objectSet>`;
    } else {
      if (!objs.length) return [];
      objectSet = objs.map((o) => `<objectSet>${mo('obj', o)}<skip>false</skip></objectSet>`).join('');
    }
    const propSet = `<propSet><type>${type}</type>${paths.map((p) => `<pathSet>${p}</pathSet>`).join('')}</propSet>`;
    const out: Array<Record<string, X> & { _ref: MoRef }> = [];
    try {
      let r = await this.invoke('RetrievePropertiesEx', `${mo('_this', sc.propertyCollector)}<specSet>${propSet}${objectSet}</specSet><options><maxObjects>500</maxObjects></options>`);
      for (;;) {
        for (const o of asArr(r?.objects)) {
          const rec: Record<string, X> & { _ref: MoRef } = { _ref: toRef(o.obj) };
          for (const p of asArr(o.propSet)) rec[txt(p.name)] = p.val;
          out.push(rec);
        }
        const token = txt(r?.token);
        if (!token) break;
        r = await this.invoke('ContinueRetrievePropertiesEx', `${mo('_this', sc.propertyCollector)}<token>${xmlEsc(token)}</token>`);
      }
    } finally {
      if (view) await this.invoke('DestroyView', mo('_this', view)).catch(() => {});
    }
    return out;
  }

  async waitTask(task: MoRef, timeoutMs = 10 * 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const [t] = await this.retrieve('Task', ['info.state', 'info.error'], [task]);
      const state = txt(t?.['info.state']);
      if (state === 'success') return;
      if (state === 'error') {
        const err = t['info.error'];
        throw new Error(txt(err?.localizedMessage) || xsiType(err?.fault) || 'vSphere task failed');
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('Timed out waiting for the vSphere task.');
  }

  private vmRef(id: string): MoRef { return { type: 'VirtualMachine', value: id }; }

  /** Like waitTask, and returns info.result (the new object of a create task). */
  private async taskResult(task: MoRef, timeoutMs = 30 * 60_000): Promise<X> {
    await this.waitTask(task, timeoutMs);
    const [t] = await this.retrieve('Task', ['info.result'], [task]);
    return t?.['info.result'];
  }

  // Snapshots and CBT (warm migration).

  async cbtEnabled(vmId: string) {
    const [r] = await this.retrieve('VirtualMachine', ['config.changeTrackingEnabled'], [this.vmRef(vmId)]);
    return txt(r?.['config.changeTrackingEnabled']) === 'true';
  }

  async enableCbt(vmId: string) {
    const task = await this.invoke('ReconfigVM_Task', `${mo('_this', this.vmRef(vmId))}<spec><changeTrackingEnabled>true</changeTrackingEnabled></spec>`);
    await this.waitTask(toRef(task));
  }

  async createSnapshot(vmId: string, name: string, description: string) {
    const task = await this.invoke('CreateSnapshot_Task',
      `${mo('_this', this.vmRef(vmId))}<name>${xmlEsc(name)}</name><description>${xmlEsc(description)}</description><memory>false</memory><quiesce>false</quiesce>`);
    const snap = toRef(await this.taskResult(toRef(task)));
    if (!snap.value) throw new Error('vCenter did not return the new snapshot.');
    return snap.value;
  }

  async snapshotDisks(snapshot: string): Promise<SnapshotDisk[]> {
    const [r] = await this.retrieve('VirtualMachineSnapshot', ['config.hardware.device'], [{ type: 'VirtualMachineSnapshot', value: snapshot }]);
    return asArr(r?.['config.hardware.device']?.VirtualDevice).filter((d) => xsiType(d) === 'VirtualDisk').map((d) => ({
      key: txt(d.key),
      fileName: txt(d.backing?.fileName),
      capacityBytes: num(d.capacityInBytes) || num(d.capacityInKB) * 1024,
      changeId: txt(d.backing?.changeId),
    }));
  }

  async changedAreas(vmId: string, snapshot: string, deviceKey: string, capacityBytes: number, changeId: string) {
    const out: Array<{ start: number; length: number }> = [];
    let offset = 0;
    while (offset < capacityBytes) {
      const r = await this.invoke('QueryChangedDiskAreas', `${mo('_this', this.vmRef(vmId))}${mo('snapshot', { type: 'VirtualMachineSnapshot', value: snapshot })}`
        + `<deviceKey>${xmlEsc(deviceKey)}</deviceKey><startOffset>${offset}</startOffset><changeId>${xmlEsc(changeId)}</changeId>`);
      for (const a of asArr(r?.changedArea)) out.push({ start: num(a.start), length: num(a.length) });
      const next = num(r?.startOffset) + num(r?.length);
      // A reply that does not move forward would loop forever.
      if (next <= offset) break;
      offset = next;
    }
    return out;
  }

  async removeSnapshot(snapshot: string) {
    const task = await this.invoke('RemoveSnapshot_Task', `${mo('_this', { type: 'VirtualMachineSnapshot', value: snapshot })}<removeChildren>false</removeChildren><consolidate>true</consolidate>`);
    await this.waitTask(toRef(task), 2 * 3600_000);
  }

  private async snapshotTree(vmId: string) {
    const [r] = await this.retrieve('VirtualMachine', ['snapshot'], [this.vmRef(vmId)]);
    const out: Array<{ id: string; name: string }> = [];
    const walk = (list: X) => {
      for (const t of asArr(list)) {
        out.push({ id: txt(t.snapshot), name: txt(t.name) });
        walk(t.childSnapshotList);
      }
    };
    walk(r?.snapshot?.rootSnapshotList);
    return out;
  }

  async snapshotsNamed(vmId: string, prefix: string) { return (await this.snapshotTree(vmId)).filter((s) => s.name.startsWith(prefix)); }

  async snapshotCount(vmId: string) { return (await this.snapshotTree(vmId)).length; }

  // Inventory (used for ESXi sources).

  async listVms(sourceId: string, datacenter: string, hostName: string): Promise<VmSummary[]> {
    const rows = await this.retrieve('VirtualMachine', ['name', 'runtime.powerState', 'config.hardware.numCPU', 'config.hardware.memoryMB', 'config.template'], 'all');
    return rows
      .filter((r) => txt(r['config.template']) !== 'true')
      .map((r) => ({
        id: r._ref.value,
        sourceId,
        name: txt(r.name),
        powerState: POWER[txt(r['runtime.powerState'])] ?? 'POWERED_OFF',
        cpu: num(r['config.hardware.numCPU']),
        memoryMiB: num(r['config.hardware.memoryMB']),
        datacenter,
        esxiHost: hostName,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listDatastores(): Promise<VcDatastore[]> {
    const rows = await this.retrieve('Datastore', ['summary.name', 'summary.type', 'summary.capacity', 'summary.freeSpace'], 'all');
    return rows.map((r) => ({
      id: r._ref.value,
      name: txt(r['summary.name']),
      type: txt(r['summary.type']),
      capacityBytes: num(r['summary.capacity']),
      freeBytes: num(r['summary.freeSpace']),
    })).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getVm(sourceId: string, id: string, datacenter: string, hostName: string): Promise<VmDetail> {
    const [r] = await this.retrieve('VirtualMachine', [
      'name', 'runtime.powerState', 'config.hardware.numCPU', 'config.hardware.memoryMB', 'config.guestId', 'config.guestFullName',
      'config.firmware', 'config.hardware.device', 'guest.ipAddress', 'guest.hostName', 'guest.guestFullName', 'network',
      'summary.storage.committed', 'guest.net', 'guest.ipStack',
    ], [this.vmRef(id)]);
    if (!r) throw new Error(`VM ${id} not found on ${this.conn.host}`);

    const nets = asArr(r.network?.ManagedObjectReference).map(toRef);
    const netNames = new Map<string, string>();
    for (const type of ['Network', 'DistributedVirtualPortgroup', 'OpaqueNetwork']) {
      const refs = nets.filter((n) => n.type === type);
      if (!refs.length) continue;
      const paths = type === 'DistributedVirtualPortgroup' ? ['name', 'key'] : ['name'];
      for (const n of await this.retrieve(type, paths, refs).catch(() => [])) {
        netNames.set(n._ref.value, txt(n.name));
        if (n.key) netNames.set(txt(n.key), txt(n.name));
      }
    }

    const disks: VmDisk[] = [];
    const nics: VmNic[] = [];
    const cdroms: VmCdrom[] = [];
    const sharingOf = deviceSharing(asArr(r['config.hardware.device']?.VirtualDevice));
    for (const d of asArr(r['config.hardware.device']?.VirtualDevice)) {
      const t = xsiType(d);
      const label = txt(d.deviceInfo?.label);
      if (t === 'VirtualDisk') {
        const bt = xsiType(d.backing);
        const fileName = txt(d.backing?.fileName);
        let parsed = { datastore: '', path: '' };
        try { parsed = parseDatastorePath(fileName); } catch { /* reported as unsupported disk */ }
        disks.push({
          key: txt(d.key),
          label,
          capacityBytes: num(d.capacityInBytes) || num(d.capacityInKB) * 1024,
          // RDMs and non-file backings cannot be read as VMDK files.
          vmdkFile: /RawDiskMapping|Rdm/i.test(bt) ? '' : fileName,
          datastore: parsed.datastore,
          path: parsed.path,
          isSnapshotDelta: !!d.backing?.parent || /-\d{6}\.vmdk$/i.test(fileName),
          sharing: sharingOf[txt(d.key)]?.sharing,
          sharedBus: sharingOf[txt(d.key)]?.sharedBus,
        });
      } else if (t === 'VirtualCdrom') {
        const bt = xsiType(d.backing);
        const iso = /IsoBackingInfo/.test(bt);
        // Atapi/Passthrough backings are the ESXi host's own drive; Remote* backings are the client's.
        const host = !iso && /Atapi|Passthrough/.test(bt) && !/Remote/.test(bt);
        cdroms.push({
          key: txt(d.key),
          label,
          media: iso ? 'iso' : host ? 'host' : 'none',
          iso: iso ? txt(d.backing?.fileName) : undefined,
          connected: txt(d.connectable?.connected) === 'true',
        });
      } else if (d.macAddress !== undefined) {
        const b = d.backing ?? {};
        let networkId = '';
        if (b.port?.portgroupKey) networkId = txt(b.port.portgroupKey);
        else if (b.network) networkId = txt(b.network);
        else if (b.opaqueNetworkId) networkId = txt(b.opaqueNetworkId);
        else networkId = txt(b.deviceName);
        nics.push({
          key: txt(d.key),
          label,
          mac: txt(d.macAddress),
          networkId,
          networkName: txt(b.deviceName) || netNames.get(networkId) || networkId,
        });
      }
    }

    const power = POWER[txt(r['runtime.powerState'])] ?? 'POWERED_OFF';
    return {
      id,
      sourceId,
      name: txt(r.name),
      powerState: power,
      cpu: num(r['config.hardware.numCPU']),
      memoryMiB: num(r['config.hardware.memoryMB']),
      datacenter,
      esxiHost: hostName,
      guestOS: guestIdToEnum(txt(r['config.guestId'])),
      guestFullName: txt(r['guest.guestFullName']) || txt(r['config.guestFullName']) || undefined,
      ipAddress: txt(r['guest.ipAddress']) || undefined,
      hostName: txt(r['guest.hostName']) || undefined,
      firmware: txt(r['config.firmware']) === 'efi' ? 'EFI' : 'BIOS',
      disks,
      nics,
      cdroms,
      committedBytes: num(r['summary.storage.committed']) || undefined,
      guestNet: parseGuestNet(r['guest.net'], r['guest.ipStack']),
    };
  }

  async vmExtras(id: string): Promise<VmExtras> {
    const [r] = await this.retrieve('VirtualMachine', ['config.hardware.device', 'summary.storage.committed', 'guest.net', 'guest.ipStack'], [this.vmRef(id)]);
    if (!r) throw new Error(`VM ${id} not found on ${this.conn.host}`);
    return {
      disks: deviceSharing(asArr(r['config.hardware.device']?.VirtualDevice)),
      committedBytes: num(r['summary.storage.committed']) || undefined,
      guestNet: parseGuestNet(r['guest.net'], r['guest.ipStack']),
    };
  }

  async diskUsers(files: string[], exceptVm: string) {
    const want = new Set(files);
    const rows = await this.retrieve('VirtualMachine', ['name', 'config.hardware.device'], 'all');
    const out: Array<{ vm: string; name: string; file: string }> = [];
    for (const r of rows) {
      if (r._ref.value === exceptVm) continue;
      for (const d of asArr(r['config.hardware.device']?.VirtualDevice)) {
        const f = txt(d.backing?.fileName);
        if (xsiType(d) === 'VirtualDisk' && want.has(f)) out.push({ vm: r._ref.value, name: txt(r.name), file: f });
      }
    }
    return out;
  }

  async setNicsConnected(vmId: string, connected: boolean) {
    const [vm] = await this.retrieve('VirtualMachine', ['config.hardware.device'], [this.vmRef(vmId)]);
    const nics = asArr(vm?.['config.hardware.device']?.VirtualDevice).filter((d) => d.macAddress !== undefined);
    for (const n of nics) {
      await this.reconfig(vmId,
        `<deviceChange><operation>edit</operation><device xsi:type="${xsiType(n)}"><key>${num(n.key)}</key>`
        + `<connectable><startConnected>${connected}</startConnected><allowGuestControl>true</allowGuestControl><connected>${connected}</connected></connectable>`
        + '</device></deviceChange>');
    }
    return nics.length;
  }

  async powerState(id: string): Promise<VmSummary['powerState']> {
    const [r] = await this.retrieve('VirtualMachine', ['runtime.powerState'], [this.vmRef(id)]);
    return POWER[txt(r?.['runtime.powerState'])] ?? 'POWERED_OFF';
  }

  async shutdownGuest(id: string) { await this.invoke('ShutdownGuest', mo('_this', this.vmRef(id))); }

  async powerOff(id: string) { await this.waitTask(toRef(await this.invoke('PowerOffVM_Task', mo('_this', this.vmRef(id))))); }

  async powerOn(id: string) { await this.waitTask(toRef(await this.invoke('PowerOnVM_Task', mo('_this', this.vmRef(id))))); }

  // Worker disk operations.

  async findVmByBiosUuid(uuids: string[]) {
    const sc = await this.content();
    for (const uuid of uuids) {
      const r = await this.invoke('FindByUuid', `${mo('_this', sc.searchIndex)}<uuid>${xmlEsc(uuid)}</uuid><vmSearch>true</vmSearch><instanceUuid>false</instanceUuid>`);
      if (r) {
        const ref = toRef(r);
        const [vm] = await this.retrieve('VirtualMachine', ['name'], [ref]);
        return { moref: ref.value, name: txt(vm?.name) || ref.value };
      }
    }
    return null;
  }

  async workerInfo(moref: string): Promise<WorkerVmInfo> {
    const [vm] = await this.retrieve('VirtualMachine', ['name', 'runtime.host', 'runtime.powerState', 'config.hardware.device'], [this.vmRef(moref)]);
    if (!vm) throw new Error(`Worker VM ${moref} not found.`);
    const hostRef = toRef(vm['runtime.host']);
    if (!hostRef.type || !hostRef.value) {
      throw new Error(`vCenter returned no host for the worker VM ${txt(vm.name) || moref} (${moref}): it may be orphaned, disconnected or no longer the worker. Open the Worker page and click Detect.`);
    }
    const [host] = await this.retrieve('HostSystem', ['name', 'datastore'], [hostRef]);
    const dsRefs = asArr(host?.datastore?.ManagedObjectReference).map(toRef);
    const ds = await this.retrieve('Datastore', ['summary.name', 'summary.accessible'], dsRefs);

    const devices = asArr(vm['config.hardware.device']?.VirtualDevice);
    const disks = devices.filter((d) => xsiType(d) === 'VirtualDisk').map((d) => ({
      key: num(d.key),
      fileName: txt(d.backing?.fileName),
      capacityBytes: num(d.capacityInBytes) || num(d.capacityInKB) * 1024,
      controllerKey: num(d.controllerKey),
      unitNumber: num(d.unitNumber),
      diskMode: txt(d.backing?.diskMode) || undefined,
    }));
    return {
      name: txt(vm.name),
      host: txt(host?.name),
      hostDatastores: ds.filter((d) => txt(d['summary.accessible']) !== 'false').map((d) => txt(d['summary.name'])),
      freeSlots: freeScsiSlots(devices),
      controllers: devices.filter((d) => SCSI_TYPES.test(xsiType(d)))
        .map((c) => ({ key: num(c.key), busNumber: num(c.busNumber), type: xsiType(c), label: txt(c.deviceInfo?.label) || xsiType(c) })),
      disks,
      powerState: txt(vm['runtime.powerState']),
    };
  }

  private async reconfig(moref: string, deviceChange: string) {
    const task = await this.invoke('ReconfigVM_Task', `${mo('_this', this.vmRef(moref))}<spec>${deviceChange}</spec>`);
    await this.waitTask(toRef(task));
  }

  async attachExisting(moref: string, fileName: string, slot: ScsiSlot): Promise<number> {
    await this.reconfig(moref,
      '<deviceChange><operation>add</operation>'
      + '<device xsi:type="VirtualDisk"><key>-100</key>'
      + `<backing xsi:type="VirtualDiskFlatVer2BackingInfo"><fileName>${xmlEsc(fileName)}</fileName><diskMode>independent_nonpersistent</diskMode></backing>`
      + `<controllerKey>${slot.controllerKey}</controllerKey><unitNumber>${slot.unitNumber}</unitNumber><capacityInKB>0</capacityInKB>`
      + '</device></deviceChange>');
    const info = await this.workerInfo(moref);
    const d = info.disks.find((x) => x.fileName === fileName);
    if (!d) throw new Error(`Disk ${fileName} is not visible on the worker after attach.`);
    return d.key;
  }

  async createDisk(moref: string, datastore: string, capacityBytes: number, slot: ScsiSlot) {
    const before = new Set((await this.workerInfo(moref)).disks.map((d) => d.key));
    const kb = Math.ceil(capacityBytes / 1024 / 1024) * 1024;
    await this.reconfig(moref,
      '<deviceChange><operation>add</operation><fileOperation>create</fileOperation>'
      + '<device xsi:type="VirtualDisk"><key>-101</key>'
      + `<backing xsi:type="VirtualDiskFlatVer2BackingInfo"><fileName>[${xmlEsc(datastore)}]</fileName><diskMode>independent_persistent</diskMode><thinProvisioned>true</thinProvisioned></backing>`
      + `<controllerKey>${slot.controllerKey}</controllerKey><unitNumber>${slot.unitNumber}</unitNumber><capacityInKB>${kb}</capacityInKB>`
      + '</device></deviceChange>');
    const added = (await this.workerInfo(moref)).disks.find((d) => !before.has(d.key));
    if (!added) throw new Error('The temporary disk is not visible on the worker after creation.');
    return { key: added.key, fileName: added.fileName };
  }

  async removeDisk(moref: string, deviceKey: number, destroyFile: boolean, fileName?: string) {
    const [vm] = await this.retrieve('VirtualMachine', ['config.hardware.device'], [this.vmRef(moref)]);
    const vdisks = asArr(vm?.['config.hardware.device']?.VirtualDevice).filter((x) => xsiType(x) === 'VirtualDisk');
    // The file name decides when given: a key can be reused by another disk after a restart of the job.
    const d = fileName ? vdisks.find((x) => txt(x.backing?.fileName) === fileName) : vdisks.find((x) => num(x.key) === deviceKey);
    if (!d) return false;
    const key = num(d.key);
    const b = d.backing ?? {};
    await this.reconfig(moref,
      `<deviceChange><operation>remove</operation>${destroyFile ? '<fileOperation>destroy</fileOperation>' : ''}`
      + `<device xsi:type="VirtualDisk"><key>${key}</key>`
      + `<backing xsi:type="VirtualDiskFlatVer2BackingInfo"><fileName>${xmlEsc(txt(b.fileName))}</fileName><diskMode>${xmlEsc(txt(b.diskMode) || 'persistent')}</diskMode></backing>`
      + `<controllerKey>${num(d.controllerKey)}</controllerKey><unitNumber>${num(d.unitNumber)}</unitNumber><capacityInKB>${num(d.capacityInKB)}</capacityInKB>`
      + '</device></deviceChange>');
    return true;
  }

  // Guest operations (VMware Tools). The transfer URLs point at the ESXi host that runs the VM.

  private async guestMgrs() {
    const sc = await this.content();
    if (!sc.guestOperationsManager) throw new Error('This endpoint does not support Guest Operations.');
    const [g] = await this.retrieve('GuestOperationsManager', ['fileManager', 'processManager'], [sc.guestOperationsManager]);
    return { file: toRef(g.fileManager), proc: toRef(g.processManager) };
  }

  private authXml(a: GuestAuth) {
    return `<auth xsi:type="NamePasswordAuthentication"><interactiveSession>false</interactiveSession><username>${xmlEsc(a.username)}</username><password>${xmlEsc(a.password)}</password></auth>`;
  }

  // vCenter returns transfer URLs with "*" as the host; it means the ESXi host running the VM.
  private async fixTransferUrl(vmId: string, url: string) {
    if (!/^https?:\/\/\*[:/]/.test(url)) return url;
    const [vm] = await this.retrieve('VirtualMachine', ['runtime.host'], [this.vmRef(vmId)]);
    const [host] = await this.retrieve('HostSystem', ['name'], [toRef(vm['runtime.host'])]);
    const name = txt(host?.name) || this.conn.host;
    return url.replace('*', name);
  }

  async status(vmId: string) {
    const [r] = await this.retrieve('VirtualMachine', ['guest.toolsRunningStatus', 'guest.guestOperationsReady'], [this.vmRef(vmId)]);
    return { toolsRunning: txt(r?.['guest.toolsRunningStatus']) === 'guestToolsRunning', opsReady: txt(r?.['guest.guestOperationsReady']) === 'true' };
  }

  async makeTempDir(vmId: string, auth: GuestAuth, prefix: string) {
    const m = await this.guestMgrs();
    const r = await this.invoke('CreateTemporaryDirectoryInGuest', `${mo('_this', m.file)}${mo('vm', this.vmRef(vmId))}${this.authXml(auth)}<prefix>${xmlEsc(prefix)}</prefix><suffix></suffix>`);
    return txt(r);
  }

  async upload(vmId: string, auth: GuestAuth, guestPath: string, data: Buffer) {
    const m = await this.guestMgrs();
    const r = await this.invoke('InitiateFileTransferToGuest', `${mo('_this', m.file)}${mo('vm', this.vmRef(vmId))}${this.authXml(auth)}`
      + `<guestFilePath>${xmlEsc(guestPath)}</guestFilePath><fileAttributes xsi:type="GuestFileAttributes"></fileAttributes><fileSize>${data.length}</fileSize><overwrite>true</overwrite>`);
    const url = await this.fixTransferUrl(vmId, txt(r));
    let res;
    try {
      res = await fetch(url, { method: 'PUT', body: data, headers: { 'content-length': String(data.length) }, dispatcher: dispatcher(this.conn.allowSelfSigned, true) });
    } catch (e) {
      const cause = (e as { cause?: { message?: string } }).cause;
      throw new Error(`Upload to the guest failed (${new URL(url).host}): ${cause?.message ?? (e as Error).message}. The worker must reach the ESXi host on port 443.`);
    }
    await res.text().catch(() => '');
    if (!res.ok) throw new Error(`The host refused the upload to the guest (HTTP ${res.status}).`);
  }

  async start(vmId: string, auth: GuestAuth, program: string, args: string, cwd?: string) {
    const m = await this.guestMgrs();
    const r = await this.invoke('StartProgramInGuest', `${mo('_this', m.proc)}${mo('vm', this.vmRef(vmId))}${this.authXml(auth)}`
      + `<spec><programPath>${xmlEsc(program)}</programPath><arguments>${xmlEsc(args)}</arguments>${cwd ? `<workingDirectory>${xmlEsc(cwd)}</workingDirectory>` : ''}</spec>`);
    return num(r);
  }

  async waitExit(vmId: string, auth: GuestAuth, pid: number, signal: AbortSignal, timeoutMs: number) {
    const m = await this.guestMgrs();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error('cancelled');
      const r = await this.invoke('ListProcessesInGuest', `${mo('_this', m.proc)}${mo('vm', this.vmRef(vmId))}${this.authXml(auth)}<pids>${pid}</pids>`);
      const p = asArr(r)[0];
      if (p && p.endTime !== undefined && txt(p.endTime) !== '') return num(p.exitCode);
      await new Promise((res) => setTimeout(res, 3000));
    }
    throw new Error(`The guest process did not finish within ${Math.round(timeoutMs / 60000)} minutes.`);
  }

  async download(vmId: string, auth: GuestAuth, guestPath: string) {
    const m = await this.guestMgrs();
    const r = await this.invoke('InitiateFileTransferFromGuest', `${mo('_this', m.file)}${mo('vm', this.vmRef(vmId))}${this.authXml(auth)}<guestFilePath>${xmlEsc(guestPath)}</guestFilePath>`);
    const url = await this.fixTransferUrl(vmId, txt(r?.url));
    const res = await fetch(url, { dispatcher: dispatcher(this.conn.allowSelfSigned, true) });
    if (!res.ok) throw new Error(`Download from the guest failed (HTTP ${res.status}).`);
    return Buffer.from(await res.arrayBuffer());
  }

  async removeDir(vmId: string, auth: GuestAuth, guestPath: string) {
    const m = await this.guestMgrs();
    await this.invoke('DeleteDirectoryInGuest', `${mo('_this', m.file)}${mo('vm', this.vmRef(vmId))}${this.authXml(auth)}<directoryPath>${xmlEsc(guestPath)}</directoryPath><recursive>true</recursive>`);
  }

  async reboot(vmId: string) { await this.invoke('RebootGuest', mo('_this', this.vmRef(vmId))); }

  /**
   * Empty a CD-ROM drive: switch it to a disconnected client device. The engine calls this with the VM off, where
   * no guest can lock the tray. If vSphere still asks a question, it is answered Yes; when no Yes choice is found,
   * the default choice is sent, because an open question keeps the whole VM paused.
   */
  async ejectCdrom(vmId: string, key: string) {
    const [vm] = await this.retrieve('VirtualMachine', ['config.hardware.device'], [this.vmRef(vmId)]);
    const d = asArr(vm?.['config.hardware.device']?.VirtualDevice).find((x) => xsiType(x) === 'VirtualCdrom' && txt(x.key) === key);
    if (!d) throw new Error(`CD-ROM ${key} not found on the VM.`);
    const task = toRef(await this.invoke('ReconfigVM_Task', `${mo('_this', this.vmRef(vmId))}<spec><deviceChange><operation>edit</operation>`
      + `<device xsi:type="VirtualCdrom"><key>${num(d.key)}</key>`
      + '<backing xsi:type="VirtualCdromRemotePassthroughBackingInfo"><deviceName></deviceName><useAutoDetect>false</useAutoDetect><exclusive>false</exclusive></backing>'
      + '<connectable><startConnected>false</startConnected><allowGuestControl>true</allowGuestControl><connected>false</connected></connectable>'
      + `<controllerKey>${num(d.controllerKey)}</controllerKey><unitNumber>${num(d.unitNumber)}</unitNumber>`
      + '</device></deviceChange></spec>'));
    const deadline = Date.now() + 3 * 60_000;
    while (Date.now() < deadline) {
      const [t] = await this.retrieve('Task', ['info.state', 'info.error'], [task]);
      const state = txt(t?.['info.state']);
      if (state === 'success') return;
      if (state === 'error') throw new Error(txt(t['info.error']?.localizedMessage) || 'CD-ROM reconfigure failed');
      const [q] = await this.retrieve('VirtualMachine', ['runtime.question'], [this.vmRef(vmId)]);
      const question = q?.['runtime.question'];
      if (question?.id !== undefined) {
        const choices = asArr(question.choice?.choiceInfo);
        const yes = pickYes(choices);
        const answer = yes ?? choices[Number(txt(question.choice?.defaultIndex)) || 0];
        if (answer) {
          await this.invoke('AnswerVM', `${mo('_this', this.vmRef(vmId))}<questionId>${xmlEsc(txt(question.id))}</questionId><answerChoice>${xmlEsc(txt(answer.key))}</answerChoice>`);
        }
        if (!yes) {
          const offered = choices.map((c) => txt(c.label) || txt(c.summary) || txt(c.key)).join(' / ');
          throw new Error(`vSphere asked "${txt(question.text)}" (choices: ${offered}). Nodelift sent the default answer so the VM is not left paused; the drive may still hold the ISO`);
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('Timed out ejecting the CD-ROM.');
  }

  async env(vmId: string, auth: GuestAuth, name: string) {
    const m = await this.guestMgrs();
    const r = await this.invoke('ReadEnvironmentVariableInGuest', `${mo('_this', m.proc)}${mo('vm', this.vmRef(vmId))}${this.authXml(auth)}<names>${xmlEsc(name)}</names>`);
    const line = asArr(r).map(txt).find((l) => l.toLowerCase().startsWith(name.toLowerCase() + '='));
    return line ? line.slice(name.length + 1) : '';
  }
}

/** The "Yes" choice of a vSphere question, by label, summary or key ("button.yes", "0" with label "Yes"). */
export function pickYes(choices: X[]): X | undefined {
  const words = (c: X) => [txt(c.label), txt(c.summary), txt(c.key)].map((w) => w.trim());
  return choices.find((c) => words(c).some((w) => /^(yes|ya|ok)$/i.test(w) || /(^|\.)yes$/i.test(w)));
}

/** Per disk key: multi-writer sharing on the backing, and bus sharing on its SCSI controller. */
export function deviceSharing(devices: X[]): VmExtras['disks'] {
  const bus = new Map<number, string>();
  for (const c of devices) if (SCSI_TYPES.test(xsiType(c))) bus.set(num(c.key), txt(c.sharedBus) || 'noSharing');
  const out: VmExtras['disks'] = {};
  for (const d of devices) {
    if (xsiType(d) !== 'VirtualDisk') continue;
    const sh = txt(d.backing?.sharing);
    const sb = bus.get(num(d.controllerKey));
    out[txt(d.key)] = {
      sharing: sh === 'sharingMultiWriter' ? 'multiwriter' : 'none',
      sharedBus: sb === 'virtualSharing' || sb === 'physicalSharing' ? sb : 'noSharing',
      rdm: /RawDiskMapping|Rdm/i.test(xsiType(d.backing)),
    };
  }
  return out;
}

const v4num = (a: string) => a.split('.').reduce((n, o) => n * 256 + Number(o), 0);
export const sameSubnet = (a: string, b: string, prefix: number) =>
  prefix > 0 && prefix <= 32 && Math.floor(v4num(a) / 2 ** (32 - prefix)) === Math.floor(v4num(b) / 2 ** (32 - prefix));
const isV4 = (a: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(a);

/** guest.net + guest.ipStack to per-NIC IPv4 settings. Link-local and IPv6 addresses are left out. */
export function parseGuestNet(net: X, stack: X): GuestNic[] {
  const nics = asArr(net?.GuestNicInfo);
  const st = asArr(stack?.GuestStackInfo)[0];
  const routes = asArr(st?.ipRouteConfig?.ipRoute);
  const stackDns = asArr(st?.dnsConfig?.ipAddress).map(txt).filter(isV4);
  return nics.filter((n) => txt(n.macAddress)).map((n, i) => {
    const ips = asArr(n.ipConfig?.ipAddress)
      .map((a) => ({ address: txt(a.ipAddress), prefix: num(a.prefixLength) }))
      .filter((a) => isV4(a.address) && !a.address.startsWith('169.254.'));
    const defaults = routes.filter((r) => txt(r.network) === '0.0.0.0' && num(r.prefixLength) === 0 && isV4(txt(r.gateway?.ipAddress)));
    // Tools numbers the route's device by NIC order; when that does not line up, the gateway's subnet decides.
    const gw = defaults.find((r) => txt(r.gateway?.device) === String(i))
      ?? defaults.find((r) => ips.some((a) => sameSubnet(a.address, txt(r.gateway?.ipAddress), a.prefix)));
    const dhcp = txt(n.ipConfig?.dhcp?.ipv4?.enable);
    const nicDns = asArr(n.dnsConfig?.ipAddress).map(txt).filter(isV4);
    return {
      mac: txt(n.macAddress).toLowerCase(),
      dhcp: dhcp === '' ? undefined : dhcp === 'true',
      ipv4: ips,
      gateway: gw ? txt(gw.gateway?.ipAddress) || undefined : undefined,
      dns: nicDns.length ? nicDns : stackDns,
      dnsSuffix: txt(n.dnsConfig?.domainName) || txt(st?.dnsConfig?.domainName) || undefined,
    };
  });
}

const SCSI_TYPES = /ParaVirtualSCSIController|VirtualLsiLogicSASController|VirtualLsiLogicController|VirtualBusLogicController/;

/** Free units on the worker's SCSI controllers, lowest first (unit 7 is the controller itself). */
export function freeScsiSlots(devices: X[]): ScsiSlot[] {
  const out: ScsiSlot[] = [];
  const controllers = devices.filter((d) => SCSI_TYPES.test(xsiType(d))).sort((a, b) => num(a.busNumber) - num(b.busNumber));
  for (const c of controllers) {
    const key = num(c.key);
    const used = new Set(devices.filter((d) => num(d.controllerKey) === key && d.unitNumber !== undefined).map((d) => num(d.unitNumber)));
    for (let u = 0; u < 16; u++) {
      if (u === 7 || used.has(u)) continue;
      out.push({ controllerKey: key, unitNumber: u, controller: txt(c.deviceInfo?.label) || xsiType(c), paravirtual: xsiType(c) === 'ParaVirtualSCSIController' });
    }
  }
  // PVSCSI reports hot-add and hot-remove to Linux; LSI Logic Parallel only sees disks after a rescan
  // and never notices removals, so a PVSCSI controller is used first when the worker has one.
  return out.sort((a, b) => Number(!!b.paravirtual) - Number(!!a.paravirtual));
}

/** "[ds 01] web01/web01.vmdk" -> { datastore: "ds 01", path: "web01/web01.vmdk" } */
export function parseDatastorePath(p: string): { datastore: string; path: string } {
  const m = /^\[([^\]]+)\]\s*(.+)$/.exec(p);
  if (!m) throw new Error(`Unrecognized datastore path: ${p}`);
  return { datastore: m[1], path: m[2] };
}
