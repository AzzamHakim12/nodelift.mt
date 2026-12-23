import fs from 'node:fs';
import { usableGuestIps } from './guestip.js';
import { HttpError, json, managerKeys, request, uploadFile, type ManagerKeys } from './http.js';
import type { ProgressFn } from './source.js';
import type { ResolvedSizing, TargetSpec, VmDetail, VmeCloudOptions, VmeConnection, VmeTargetOptions } from './types.js';

// Morpheus REST API as exposed by HPE VME Manager 8.0.x.
// Reference: https://apidocs.morpheusdata.com  /  https://github.com/HewlettPackard/morpheus-openapi
// Endpoints marked VERIFY were written from the public API docs and should be
// confirmed against your VME Manager build before the first production run.

export interface ProvisionRequest {
  name: string;
  vm: VmDetail;
  target: TargetSpec;
  virtualImageId: number;
  rootSizeGB: number;
  /** Extra volumes for the source VM's data disks, in source order. Filled through the HVM host after provisioning. */
  dataVolumes?: Array<{ name: string; sizeGB: number }>;
  sizing: ResolvedSizing;
  /** SATA controller and e1000 NIC chosen through the API (SLES 11, Windows legacy). Omitted: VME picks VirtIO. */
  devices?: LegacyDevices;
}

/**
 * Device types VME offers for the layout's provision type. VERIFY on 8.0.x and 9.0.x: taken from the morpheus-cli
 * provisioning helper (controllerTypes of GET /api/provision-types, networkTypes of zoneNetworkOptions).
 */
export interface LegacyDevices {
  sataControllerTypeId?: number;
  nicTypeId?: number;
  /** What was found, for the job log. */
  notes: string[];
}

/** SATA (AHCI) has six ports; past that the volumes stay on VME's default controller and the host step switches them. */
export const SATA_PORTS = 6;

export interface VmeApi {
  test(): Promise<string>;
  targetOptions(): Promise<VmeTargetOptions>;
  cloudOptions(cloudId: number, layoutId?: number): Promise<VmeCloudOptions>;
  debugCloud(cloudId: number, layoutId?: number): Promise<Record<string, unknown>>;
  createVirtualImage(name: string, vm: VmDetail, legacy?: boolean): Promise<number>;
  uploadVirtualImage(id: number, file: string, onProgress: ProgressFn, signal: AbortSignal): Promise<void>;
  deleteVirtualImage(id: number): Promise<void>;
  provision(req: ProvisionRequest): Promise<{ id: number; name: string }>;
  /** `networks`: the VME network of each interface, when the API lists them (empty means not reported). */
  getInstance(id: number): Promise<InstanceState>;
  /** Image status after the upload ("Active" once VME has stored it). VERIFY the value on 8.0.x. */
  getVirtualImage(id: number): Promise<{ status?: string }>;
  stopInstance(id: number): Promise<void>;
  startInstance(id: number): Promise<void>;
  /** Virtual images whose name contains `phrase` (the tool names its images "<vm>-mig-<job id>"). */
  listVirtualImages(phrase: string): Promise<Array<{ id: number; name: string; sizeBytes?: number; createdAt?: string }>>;
  /** VMs managed by VME (hypervisor hosts left out), for the agent page. Never carries the apiKey. */
  listServers(): Promise<VmeServer[]>;
  getServer(id: number): Promise<VmeServer & { apiKey?: string }>;
  /** The server (VM) behind an instance. */
  serverOfInstance(instanceId: number): Promise<number | undefined>;
  /** Saves the guest login on the server record, so VME can reach the VM later (sshUsername/sshPassword/sshHost). */
  setServerLogin(id: number, l: { username: string; password: string; host?: string; port: number }): Promise<void>;
  /** Asks VME Manager to install its agent itself (over WinRM or SSH from the Manager). */
  requestAgentInstall(id: number, l: { username: string; password: string }): Promise<void>;
  /** The Appliance URL the agent connects back to. */
  applianceUrl(): Promise<string>;
  /** Certificate keys of the Manager at the Appliance URL, for the agent scripts to check; null when not readable. */
  managerKeys(url: string): Promise<ManagerKeys | null>;
  /** Instances whose name equals `name` (case ignored): VME refuses a second instance with the same name. */
  findInstancesByName(name: string): Promise<Array<{ id: number; name: string; status?: string }>>;
  /** HVM instances (VMs on the VME cluster), for reading a VME as a source. */
  listInstances(): Promise<VmeInstanceInfo[]>;
  getInstanceInfo(id: number): Promise<VmeInstanceInfo>;
  /** What VME records about the disk controllers and NIC types of an instance, one line per volume or interface. */
  deviceRecord(instanceId: number): Promise<string[]>;
  /** SATA controller type and e1000 NIC type that VME offers for this cloud and layout. */
  legacyDevices(cloudId: number, layoutId: number): Promise<LegacyDevices>;
}

type DeviceTypeRaw = { id: number; name?: string; code?: string; category?: string; displayOrder?: number };

/** The SATA controller among a provision type's controller types. */
export function pickSataController(types: DeviceTypeRaw[]) {
  return types.find((t) => /sata/i.test(`${t.code ?? ''} ${t.category ?? ''} ${t.name ?? ''}`));
}

/** The plain e1000 NIC type; e1000e only when VME offers no e1000 (Windows older than 2012 has no e1000e driver). */
export function pickE1000(types: DeviceTypeRaw[]) {
  const label = (t: DeviceTypeRaw) => `${t.code ?? ''} ${t.name ?? ''}`;
  return types.find((t) => /e1000(?!e)/i.test(label(t))) ?? types.find((t) => /e1000e/i.test(label(t)));
}

/** An HVM instance as a migration source. Sizes come from VME; the disks themselves are read on the HVM node. */
export interface VmeInstanceInfo {
  id: number;
  name: string;
  status: string;                 // running, stopped, provisioning, ...
  cores?: number;
  memoryMiB?: number;
  os: 'windows' | 'linux' | 'other';
  osName?: string;
  host?: string;                  // HVM node VME says it runs on
  serverId?: number;
  networks: Array<{ id: number; name?: string }>;
  volumes: Array<{ name: string; sizeBytes: number; root: boolean }>;
}

export interface InstanceState { status: string; ips: string[]; networks?: Array<{ id: number; name?: string }> }

export interface VmeServer {
  id: number;
  name: string;
  os: 'windows' | 'linux' | 'other';
  osName?: string;
  ips: string[];
  powerState?: string;
  status?: string;
  agentInstalled: boolean;
  agentVersion?: string;
  instanceId?: number;
  guestAgent?: string;   // QEMU guest agent status, when VME reports it
  host?: string;         // HVM node the VM runs on
  cloud?: string;
}

type ServerRaw = {
  id: number; name: string; osType?: string; platform?: string; serverOs?: { name?: string; category?: string };
  internalIp?: string | null; externalIp?: string | null; sshHost?: string | null; powerState?: string; status?: string;
  agentInstalled?: boolean; agentVersion?: string | null; instance?: { id?: number } | null; guestAgentStatus?: string | null;
  apiKey?: string; interfaces?: Array<{ ipAddress?: string | null; network?: { id?: number | string; name?: string } }>;
  computeServerType?: { vmHypervisor?: boolean; containerHypervisor?: boolean; nodeType?: string; code?: string; provisionTypeCode?: string; format?: string };
  parentServer?: { name?: string } | null; zone?: { name?: string } | null;
};

/**
 * A VM that runs on an HVM node. VME also lists VMs and hosts of connected VMware clouds; those have another
 * provision type (vmware) and cannot get the agent from here. VME 9.0.1: provisionTypeCode "kvm", code morpheus*Vm.
 */
export function isHvmVm(s: ServerRaw) {
  const t = s.computeServerType;
  if (!t || t.vmHypervisor || t.containerHypervisor) return false;
  if (t.provisionTypeCode) return /^(kvm|mvm)$/i.test(t.provisionTypeCode);
  return /^(morpheus|kvm|mvm)/i.test(t.code ?? '') && !/hypervisor|node$/i.test(t.code ?? '');
}

export function toServer(s: ServerRaw): VmeServer {
  const cat = `${s.osType ?? ''} ${s.platform ?? ''} ${s.serverOs?.category ?? ''}`.toLowerCase();
  const ips = usableGuestIps([s.internalIp, s.externalIp, s.sshHost, ...(s.interfaces ?? []).map((i) => i.ipAddress)]);
  return {
    id: s.id, name: s.name, os: cat.includes('windows') ? 'windows' : /linux|ubuntu|rhel|centos|suse|debian|oracle|rocky|alma/.test(cat) ? 'linux' : 'other',
    osName: s.serverOs?.name, ips, powerState: s.powerState, status: s.status,
    agentInstalled: !!s.agentInstalled, agentVersion: s.agentVersion ?? undefined, instanceId: s.instance?.id, guestAgent: s.guestAgentStatus ?? undefined,
    host: s.parentServer?.name ?? undefined, cloud: s.zone?.name ?? undefined,
  };
}

/** Network ids of a server's interfaces; VME 9.0.1 lists them on the server, not on the instance. */
export function serverNetworks(s: ServerRaw) {
  return (s.interfaces ?? [])
    .map((i) => ({ id: Number(String(i.network?.id ?? '').replace(/^network-/, '')), name: i.network?.name }))
    .filter((n) => Number.isFinite(n.id) && n.id > 0);
}

/** Body for POST /api/instances. Exported so the UI can show it before anything runs. */
export function buildProvisionPayload(req: ProvisionRequest) {
  const { target, vm } = req;
  const dev = req.devices;
  const nics = vm.nics.map((n, i) => ({
    primaryInterface: i === 0,
    network: { id: `network-${target.networkMap[n.networkId]}` },
    ...(dev?.nicTypeId ? { networkInterfaceTypeId: dev.nicTypeId } : {}),
  }));
  const vols = 1 + (req.dataVolumes?.length ?? 0);
  // "-1" asks VME for a new controller of that type: "<id>:<bus>:<controllerTypeId>:<unit>". VERIFY on 8.0.x.
  const mount = (unit: number) => (dev?.sataControllerTypeId && vols <= SATA_PORTS ? { controllerMountPoint: `-1:0:${dev.sataControllerTypeId}:${unit}` } : {});
  return {
    zoneId: target.cloudId,
    instance: {
      name: req.name,
      site: { id: target.groupId },
      instanceType: { code: target.instanceTypeCode },
      layout: { id: target.layoutId },
      plan: { id: req.sizing.planId },
    },
    config: {
      [target.imageConfigKey]: req.virtualImageId,
    },
    // Overrides the plan's vCPU/RAM. Only honoured for plans with custom cores/memory enabled.
    ...(req.sizing.cores && req.sizing.memoryMiB
      ? { servicePlanOptions: { maxCores: req.sizing.cores, coresPerSocket: 1, maxMemory: req.sizing.memoryMiB * 1024 * 1024 } }
      : {}),
    volumes: [
      // 'auto' lets VME place the volume (same as "Auto - Cluster" in the UI). VERIFY on 8.0.x.
      { rootVolume: true, name: 'root', size: req.rootSizeGB, datastoreId: target.datastoreId, ...mount(0) },
      // Data volumes start empty; the job writes the converted data disks into them on the HVM node. VERIFY on 8.0.x:
      // some builds also want storageType here, compare with the payload of an instance with two disks made in the UI.
      ...(req.dataVolumes ?? []).map((v, i) => ({ rootVolume: false, name: v.name, size: v.sizeGB, datastoreId: target.datastoreId, ...mount(i + 1) })),
    ],
    networkInterfaces: nics,
  };
}

/** Virtual image body. Guest-OS flags tell VME how to boot the imported disk. */
export function buildVirtualImagePayload(name: string, vm: VmDetail, legacy = false) {
  const isWindows = /windows/i.test(vm.guestOS) || /windows/i.test(vm.guestFullName ?? '');
  return {
    virtualImage: {
      name,
      imageType: 'qcow2',
      visibility: 'private',
      platform: isWindows ? 'windows' : 'linux',      // VERIFY: field name on 8.0.x
      isCloudInit: false,
      installAgent: false,
      isForceCustomization: false,
      virtioSupported: !legacy,      // false for Windows legacy mode (SATA + e1000); the host step makes sure of it
      vmToolsInstalled: false,
      uefi: vm.firmware === 'EFI',                     // VERIFY: field name on 8.0.x
    },
  };
}

type Named = { id: number; name: string };
// VERIFY on 8.0.x and 9.0.x: field names of GET /api/instances, taken from the public API docs.
type InstanceRaw = Named & {
  status?: string; maxCores?: number; maxMemory?: number; plan?: { maxCores?: number; maxMemory?: number } | null;
  volumes?: Array<{ name?: string; size?: number; rootVolume?: boolean }>; interfaces?: Array<{ network?: { id?: number | string; name?: string } }>;
  containers?: number[];
};

function toInstanceInfo(i: InstanceRaw, server?: VmeServer & { networks?: Array<{ id: number; name?: string }> }): VmeInstanceInfo {
  const nets = serverNetworks({ id: i.id, name: i.name, interfaces: i.interfaces });
  const mem = i.maxMemory ?? i.plan?.maxMemory;
  return {
    id: i.id, name: i.name, status: (i.status ?? 'unknown').toLowerCase(),
    cores: i.maxCores ?? i.plan?.maxCores ?? undefined,
    memoryMiB: mem ? Math.round(mem / 1024 / 1024) : undefined,
    os: server?.os ?? 'other', osName: server?.osName, host: server?.host, serverId: server?.id,
    networks: nets.length ? nets : server?.networks ?? [],
    volumes: (i.volumes ?? []).map((v, n) => ({ name: v.name ?? `disk ${n + 1}`, sizeBytes: Math.round((v.size ?? 0) * 1024 ** 3), root: !!v.rootVolume })),
  };
}
type PlanRaw = Named & { maxCores?: number; maxMemory?: number; customCores?: boolean; customMaxMemory?: boolean };

export class RealVme implements VmeApi {
  private accessToken: string | null;

  constructor(private conn: VmeConnection) {
    this.accessToken = conn.authMode === 'token' ? conn.token ?? null : null;
  }

  private get base() { return this.conn.url.replace(/\/+$/, ''); }

  private async login() {
    if (this.conn.authMode === 'token') {
      if (!this.conn.token) throw new Error('The VME token is empty');
      this.accessToken = this.conn.token;
      return;
    }
    const body = new URLSearchParams({ username: this.conn.username ?? '', password: this.conn.password ?? '' });
    const r = await json<{ access_token: string }>(
      `${this.base}/oauth/token?grant_type=password&scope=write&client_id=morph-api`,
      { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, allowSelfSigned: this.conn.allowSelfSigned },
    );
    this.accessToken = r.access_token;
  }

  private async api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    if (!this.accessToken) await this.login();
    const call = () => json<T>(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      allowSelfSigned: this.conn.allowSelfSigned,
    });
    try {
      return await call();
    } catch (e) {
      if (e instanceof HttpError && e.status === 401 && this.conn.authMode === 'password') {
        await this.login();
        return call();
      }
      throw e;
    }
  }

  async test() {
    const r = await this.api<{ user?: { username?: string } }>('/api/whoami');
    return `Login OK as ${r.user?.username ?? '(unknown)'}`;
  }

  async targetOptions(): Promise<VmeTargetOptions> {
    const [zones, groups, types] = await Promise.all([
      this.api<{ zones: Array<Named & { zoneType?: { code?: string; name?: string } }> }>('/api/zones?max=500'),
      this.api<{ groups: Named[] }>('/api/groups?max=500'),
      this.api<{ instanceTypes: Array<Named & { code: string; instanceTypeLayouts?: Array<Named & { provisionTypeCode?: string; provisionType?: { code?: string } }> }> }>(
        '/api/instance-types?max=1000',
      ),
    ]);
    return {
      clouds: zones.zones.map((z) => ({ id: z.id, name: z.name, extra: { type: z.zoneType?.name ?? z.zoneType?.code } })),
      groups: groups.groups.map((g) => ({ id: g.id, name: g.name })),
      instanceTypes: types.instanceTypes.map((t) => ({
        id: t.id,
        name: t.name,
        code: t.code,
        layouts: (t.instanceTypeLayouts ?? []).map((l) => ({
          id: l.id,
          name: l.name,
          provisionTypeCode: l.provisionTypeCode ?? l.provisionType?.code,
        })),
      })),
    };
  }

  async cloudOptions(cloudId: number, layoutId?: number): Promise<VmeCloudOptions> {
    const [nets, datastores, plans] = await Promise.all([
      this.api<{ networks: Named[] }>(`/api/networks?zoneId=${cloudId}&max=1000`),
      this.datastoresForCloud(cloudId),
      layoutId
        ? this.api<{ plans: PlanRaw[] }>(`/api/instances/service-plans?zoneId=${cloudId}&layoutId=${layoutId}`)
        : Promise.resolve({ plans: [] as PlanRaw[] }),
    ]);
    return {
      networks: nets.networks.map((n) => ({ id: n.id, name: n.name })),
      datastores,
      plans: plans.plans.map((p) => ({
        id: p.id,
        name: p.name,
        extra: { cores: p.maxCores, memoryBytes: p.maxMemory, customCores: !!p.customCores, customMemory: !!p.customMaxMemory },
      })),
    };
  }

  /**
   * HVM datastores are usually defined on the cluster, not the cloud, so the
   * cloud-level list can be empty. Collect from both and de-duplicate.
   */
  private async datastoresForCloud(cloudId: number) {
    type Ds = Named & { freeSpace?: number; storageSize?: number; active?: boolean; type?: { name?: string } | string };
    const found = new Map<number, Ds>();
    const add = (list?: Ds[]) => list?.forEach((d) => { if (d?.id && !found.has(d.id)) found.set(d.id, d); });

    const zone = await this.api<{ datastores?: Ds[] }>(`/api/zones/${cloudId}/data-stores?max=500`).catch(() => null);
    add(zone?.datastores);

    const clusters = await this.api<{ clusters?: Named[] }>(`/api/clusters?zoneId=${cloudId}&max=200`).catch(() => null);
    for (const c of clusters?.clusters ?? []) {
      const r = await this.api<{ datastores?: Ds[] }>(`/api/clusters/${c.id}/datastores?max=500`).catch(() => null);
      add(r?.datastores);
    }

    return [...found.values()]
      .filter((d) => d.active !== false)
      .map((d) => ({
        id: d.id,
        name: d.name,
        extra: { freeBytes: d.freeSpace, sizeBytes: d.storageSize, type: typeof d.type === 'string' ? d.type : d.type?.name },
      }));
  }

  /** Raw responses of the endpoints used for target options, for troubleshooting from the UI. */
  async debugCloud(cloudId: number, layoutId?: number) {
    const paths = [
      `/api/zones/${cloudId}`,
      `/api/zones/${cloudId}/data-stores?max=50`,
      `/api/clusters?zoneId=${cloudId}&max=20`,
      `/api/networks?zoneId=${cloudId}&max=20`,
      ...(layoutId ? [`/api/instances/service-plans?zoneId=${cloudId}&layoutId=${layoutId}`] : []),
    ];
    const clusters = await this.api<{ clusters?: Named[] }>(`/api/clusters?zoneId=${cloudId}&max=20`).catch(() => null);
    for (const c of clusters?.clusters ?? []) paths.push(`/api/clusters/${c.id}/datastores?max=50`);
    const out: Record<string, unknown> = {};
    for (const p of paths) {
      try { out[p] = await this.api(p); } catch (e) { out[p] = { error: (e as Error).message }; }
    }
    return out;
  }

  async createVirtualImage(name: string, vm: VmDetail, legacy = false) {
    const r = await this.api<{ virtualImage: { id: number } }>('/api/virtual-images', 'POST', buildVirtualImagePayload(name, vm, legacy));
    return r.virtualImage.id;
  }

  async uploadVirtualImage(id: number, file: string, onProgress: ProgressFn, signal: AbortSignal) {
    if (!this.accessToken) await this.login();
    const filename = encodeURIComponent(file.split('/').pop() ?? 'disk.qcow2');
    await uploadFile(`${this.base}/api/virtual-images/${id}/upload?filename=${filename}`, file, {
      headers: { authorization: `Bearer ${this.accessToken}`, 'content-type': 'application/octet-stream' },
      allowSelfSigned: this.conn.allowSelfSigned,
      signal,
      onProgress,
    });
  }

  async deleteVirtualImage(id: number) {
    await this.api(`/api/virtual-images/${id}`, 'DELETE');
  }

  async provision(req: ProvisionRequest) {
    const r = await this.api<{ instance: { id: number; name: string } }>('/api/instances', 'POST', buildProvisionPayload(req));
    return { id: r.instance.id, name: r.instance.name };
  }

  async legacyDevices(cloudId: number, layoutId: number): Promise<LegacyDevices> {
    const notes: string[] = [];
    const layout = await this.api<{ instanceTypeLayout?: { provisionType?: { id?: number; code?: string }; provisionTypeCode?: string } }>(
      `/api/library/layouts/${layoutId}`,
    ).catch(() => ({ instanceTypeLayout: undefined }));
    const want = layout.instanceTypeLayout?.provisionType;
    const code = want?.code ?? layout.instanceTypeLayout?.provisionTypeCode;
    const list = await this.api<{ provisionTypes?: Array<{ id: number; code?: string; name?: string; controllerTypes?: DeviceTypeRaw[] }> }>('/api/provision-types?max=200');
    const pts = list.provisionTypes ?? [];
    const pt = pts.find((p) => (want?.id && p.id === want.id) || (code && p.code === code)) ?? pts.find((p) => /^(kvm|mvm)$/i.test(p.code ?? ''));
    if (!pt) return { notes: ['VME lists no KVM provision type'] };
    const sata = pickSataController(pt.controllerTypes ?? []);
    notes.push(sata ? `disk controller "${sata.name ?? sata.code}" (type ${sata.id}) of provision type ${pt.code}` : `provision type ${pt.code} offers no SATA controller`);
    const opts = await this.api<{ data?: { networkTypes?: DeviceTypeRaw[] } }>(`/api/options/zoneNetworkOptions?zoneId=${cloudId}&provisionTypeId=${pt.id}`)
      .catch(() => ({ data: undefined }));
    const nic = pickE1000(opts.data?.networkTypes ?? []);
    notes.push(nic ? `NIC type "${nic.name ?? nic.code}" (type ${nic.id})` : 'no e1000 NIC type offered');
    return { sataControllerTypeId: sata?.id, nicTypeId: nic?.id, notes };
  }

  async stopInstance(id: number) {
    await this.api(`/api/instances/${id}/stop`, 'PUT');
  }

  async startInstance(id: number) {
    await this.api(`/api/instances/${id}/start`, 'PUT');
  }

  async listVirtualImages(phrase: string) {
    const r = await this.api<{ virtualImages?: Array<{ id: number; name: string; rawSize?: number; dateCreated?: string }> }>(
      `/api/virtual-images?phrase=${encodeURIComponent(phrase)}&max=500&filterType=User`,
    );
    return (r.virtualImages ?? []).map((v) => ({ id: v.id, name: v.name, sizeBytes: v.rawSize, createdAt: v.dateCreated }));
  }

  async getVirtualImage(id: number) {
    const r = await this.api<{ virtualImage?: { status?: string } }>(`/api/virtual-images/${id}`);
    return { status: r.virtualImage?.status };
  }

  async getInstance(id: number): Promise<InstanceState> {
    type Iface = { network?: { id?: number | string; name?: string } };
    const r = await this.api<{ instance: { status: string; connectionInfo?: Array<{ ip?: string }>; interfaces?: Iface[]; containers?: number[] } }>(`/api/instances/${id}`);
    let networks = serverNetworks({ id, name: '', interfaces: r.instance.interfaces });
    const ips = usableGuestIps((r.instance.connectionInfo ?? []).map((c) => c.ip));
    // VME 9.0.1 lists the interfaces (and the IPs QEMU guest agent reports) on the server object only.
    if (!networks.length) {
      const sid = await this.serverOfInstance(id, r.instance.containers).catch(() => undefined);
      const s = sid ? await this.api<{ server: ServerRaw }>(`/api/servers/${sid}`).then((x) => x.server).catch(() => null) : null;
      if (s) {
        networks = serverNetworks(s);
        for (const ip of toServer(s).ips) if (!ips.includes(ip)) ips.push(ip);
      }
    }
    return { status: r.instance.status, ips, networks };
  }

  async listServers() {
    // VME pages the list (its max can be lower than asked), so read until a page comes back short.
    const all: ServerRaw[] = [];
    for (let offset = 0; offset < 20_000;) {
      const r = await this.api<{ servers?: ServerRaw[]; meta?: { total?: number } }>(`/api/servers?max=200&offset=${offset}`);
      const page = r.servers ?? [];
      all.push(...page);
      offset += page.length;
      if (!page.length || (r.meta?.total !== undefined && offset >= r.meta.total)) break;
    }
    return all.filter(isHvmVm).map(toServer);
  }

  async getServer(id: number) {
    const r = await this.api<{ server: ServerRaw }>(`/api/servers/${id}`);
    return { ...toServer(r.server), apiKey: r.server.apiKey };
  }

  async serverOfInstance(instanceId: number, containers?: number[]) {
    const ids = containers ?? (await this.api<{ instance: { containers?: number[] } }>(`/api/instances/${instanceId}`)).instance.containers ?? [];
    if (!ids.length) return undefined;
    const c = await this.api<{ container?: { server?: { id?: number } } }>(`/api/containers/${ids[0]}`);
    return c.container?.server?.id;
  }

  async setServerLogin(id: number, l: { username: string; password: string; host?: string; port: number }) {
    // VERIFY on 9.0.x: sshHost and internalIp are accepted by PUT /api/servers/:id.
    await this.api(`/api/servers/${id}`, 'PUT', { server: { sshUsername: l.username, sshPassword: l.password, sshPort: l.port, ...(l.host ? { sshHost: l.host, internalIp: l.host } : {}) } });
  }

  async requestAgentInstall(id: number, l: { username: string; password: string }) {
    // VERIFY on 9.0.x: the "Install Agent" action of the server page.
    await this.api(`/api/servers/${id}/install-agent`, 'PUT', { server: { sshUsername: l.username, sshPassword: l.password } });
  }

  managerKeys(url: string) { return managerKeys(url, this.conn.allowSelfSigned); }

  async findInstancesByName(name: string) {
    // phrase matches part of the name; the exact comparison is done here.
    const r = await this.api<{ instances?: InstanceRaw[] }>(`/api/instances?phrase=${encodeURIComponent(name)}&max=200`);
    return (r.instances ?? []).filter((i) => i.name.toLowerCase() === name.toLowerCase()).map((i) => ({ id: i.id, name: i.name, status: i.status }));
  }

  /** Servers with their networks, keyed by instance id; only VMs on HVM nodes. */
  private async hvmServersByInstance() {
    const all: ServerRaw[] = [];
    for (let offset = 0; offset < 20_000;) {
      const r = await this.api<{ servers?: ServerRaw[]; meta?: { total?: number } }>(`/api/servers?max=200&offset=${offset}`);
      const page = r.servers ?? [];
      all.push(...page);
      offset += page.length;
      if (!page.length || (r.meta?.total !== undefined && offset >= r.meta.total)) break;
    }
    const map = new Map<number, VmeServer & { networks: Array<{ id: number; name?: string }> }>();
    for (const s of all.filter(isHvmVm)) if (s.instance?.id) map.set(s.instance.id, { ...toServer(s), networks: serverNetworks(s) });
    return map;
  }

  async listInstances() {
    const servers = await this.hvmServersByInstance();
    const out: VmeInstanceInfo[] = [];
    for (let offset = 0; offset < 20_000;) {
      const r = await this.api<{ instances?: InstanceRaw[]; meta?: { total?: number } }>(`/api/instances?max=200&offset=${offset}`);
      const page = r.instances ?? [];
      for (const i of page) { const s = servers.get(i.id); if (s) out.push(toInstanceInfo(i, s)); }
      offset += page.length;
      if (!page.length || (r.meta?.total !== undefined && offset >= r.meta.total)) break;
    }
    return out;
  }

  async getInstanceInfo(id: number) {
    const r = await this.api<{ instance: InstanceRaw }>(`/api/instances/${id}`);
    const sid = await this.serverOfInstance(id, r.instance.containers).catch(() => undefined);
    const raw = sid ? await this.api<{ server: ServerRaw }>(`/api/servers/${sid}`).then((x) => x.server).catch(() => null) : null;
    return toInstanceInfo(r.instance, raw ? { ...toServer(raw), networks: serverNetworks(raw) } : undefined);
  }

  async deviceRecord(instanceId: number) {
    const sid = await this.serverOfInstance(instanceId);
    if (!sid) return ['VME did not return the server behind the instance.'];
    const r = await this.api<{ server: Record<string, unknown> & { volumes?: Array<Record<string, unknown>>; interfaces?: Array<Record<string, unknown>> } }>(`/api/servers/${sid}`);
    const brief = (o: Record<string, unknown>) => Object.entries(o)
      .filter(([k, v]) => /controller|bus|type|mount/i.test(k) && v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v).slice(0, 120) : String(v)}`).join(', ');
    return [
      ...(r.server.volumes ?? []).map((v, n) => `volume ${String(v.name ?? n + 1)}: ${brief(v) || 'no controller fields'}`),
      ...(r.server.interfaces ?? []).map((v, n) => `interface ${n + 1}: ${brief(v) || 'no type fields'}`),
    ];
  }

  async applianceUrl() {
    const r = await this.api<{ applianceSettings?: { applianceUrl?: string } }>('/api/appliance-settings').catch(() => null);
    return (r?.applianceSettings?.applianceUrl || this.base).replace(/\/+$/, '');
  }
}
