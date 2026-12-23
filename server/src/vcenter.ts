import { HttpError, json } from './http.js';
import { downloadVia, folderUrl, probeRangeVia, type FileAccess, type ProgressFn, type SourceApi } from './source.js';
import { parseDatastorePath, VimClient } from './vim.js';
import type { VmCdrom, SourceConnection, VcDatastore, VmDetail, VmDisk, VmNic, VmSummary } from './types.js';

export { parseDatastorePath };

interface RawVmListItem { vm: string; name: string; power_state: VmSummary['powerState']; cpu_count?: number; memory_size_MiB?: number }

interface RawVm {
  name: string;
  guest_OS: string;
  power_state: VmSummary['powerState'];
  cpu: { count: number };
  memory: { size_MiB: number };
  boot?: { type?: 'BIOS' | 'EFI' };
  disks: Record<string, { label: string; type: string; capacity?: number; backing: { type: string; vmdk_file?: string } }>;
  nics: Record<string, { label: string; mac_address: string; backing: { type: string; network?: string; network_name?: string } }>;
  cdroms?: Record<string, { label: string; state?: string; backing: { type: string; iso_file?: string; host_device?: string } }>;
}

export class RealVCenter implements SourceApi {
  private session: string | null = null;
  private vmDatacenter = new Map<string, string>();
  private vmHost = new Map<string, string>();
  private vim: VimClient | null = null;

  constructor(public readonly conn: SourceConnection) {}

  private get base() { return `https://${this.conn.host}`; }
  private get basic() { return 'Basic ' + Buffer.from(`${this.conn.username}:${this.conn.password}`).toString('base64'); }

  private async login() {
    this.session = await json<string>(`${this.base}/api/session`, {
      method: 'POST',
      headers: { authorization: this.basic },
      allowSelfSigned: this.conn.allowSelfSigned,
    });
  }

  private async api<T>(path: string, method = 'GET'): Promise<T> {
    if (!this.session) await this.login();
    const call = () => json<T>(`${this.base}${path}`, {
      method,
      headers: { 'vmware-api-session-id': this.session! },
      allowSelfSigned: this.conn.allowSelfSigned,
    });
    try {
      return await call();
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) {
        await this.login();
        return call();
      }
      throw e;
    }
  }

  async test() {
    await this.login();
    const dcs = await this.api<Array<{ name: string }>>('/api/vcenter/datacenter');
    return `Login OK. Datacenter: ${dcs.map((d) => d.name).join(', ') || '(none)'}`;
  }

  async listVms(): Promise<VmSummary[]> {
    const dcs = await this.api<Array<{ datacenter: string; name: string }>>('/api/vcenter/datacenter');
    // Host per VM: listed per host because the VM list itself does not carry it.
    try {
      const hosts = await this.api<Array<{ host: string; name: string }>>('/api/vcenter/host');
      for (const h of hosts) {
        const vms = await this.api<RawVmListItem[]>(`/api/vcenter/vm?hosts=${encodeURIComponent(h.host)}`);
        for (const v of vms) this.vmHost.set(v.vm, h.name);
      }
    } catch { /* host column stays empty */ }
    const out: VmSummary[] = [];
    for (const dc of dcs) {
      const vms = await this.api<RawVmListItem[]>(`/api/vcenter/vm?datacenters=${encodeURIComponent(dc.datacenter)}`);
      for (const v of vms) {
        this.vmDatacenter.set(v.vm, dc.name);
        out.push({
          id: v.vm, sourceId: this.conn.id, name: v.name, powerState: v.power_state, cpu: v.cpu_count ?? 0,
          memoryMiB: v.memory_size_MiB ?? 0, datacenter: dc.name, esxiHost: this.vmHost.get(v.vm),
        });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async listDatastores(): Promise<VcDatastore[]> {
    const list = await this.api<Array<{ datastore: string; name: string; type: string; capacity?: number; free_space?: number }>>('/api/vcenter/datastore');
    return list
      .map((d) => ({ id: d.datastore, name: d.name, type: d.type, capacityBytes: d.capacity, freeBytes: d.free_space }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async getVm(id: string): Promise<VmDetail> {
    if (!this.vmDatacenter.has(id)) await this.listVms();
    const raw = await this.api<RawVm>(`/api/vcenter/vm/${encodeURIComponent(id)}`);

    const disks: VmDisk[] = Object.entries(raw.disks ?? {}).map(([key, d]) => {
      const vmdkFile = d.backing.vmdk_file ?? '';
      const parsed = vmdkFile ? parseDatastorePath(vmdkFile) : { datastore: '', path: '' };
      return {
        key,
        label: d.label,
        capacityBytes: d.capacity ?? 0,
        vmdkFile,
        datastore: parsed.datastore,
        path: parsed.path,
        // A disk still attached through a snapshot delta looks like "web01-000001.vmdk".
        isSnapshotDelta: /-\d{6}\.vmdk$/i.test(vmdkFile),
      };
    });

    const nics: VmNic[] = Object.entries(raw.nics ?? {}).map(([key, n]) => ({
      key,
      label: n.label,
      mac: n.mac_address,
      networkId: n.backing.network ?? '',
      networkName: n.backing.network_name ?? n.backing.network ?? '',
    }));

    const cdroms: VmCdrom[] = Object.entries(raw.cdroms ?? {}).map(([key, c]) => ({
      key,
      label: c.label,
      media: c.backing.type === 'ISO_FILE' ? 'iso' : c.backing.type === 'HOST_DEVICE' ? 'host' : 'none',
      iso: c.backing.iso_file,
      connected: c.state === 'CONNECTED',
    }));

    const detail: VmDetail = {
      id,
      sourceId: this.conn.id,
      esxiHost: this.vmHost.get(id),
      name: raw.name,
      powerState: raw.power_state,
      cpu: raw.cpu.count,
      memoryMiB: raw.memory.size_MiB,
      datacenter: this.vmDatacenter.get(id) ?? '',
      guestOS: raw.guest_OS,
      firmware: raw.boot?.type === 'EFI' ? 'EFI' : 'BIOS',
      disks,
      nics,
      cdroms,
    };

    // Sharing, used space and the guest's IP settings come from the vim API; the REST API has none of them.
    try {
      const x = await this.workerOps().vmExtras(id);
      for (const d of detail.disks) {
        const e = x.disks[d.key];
        if (!e) continue;
        d.sharing = e.sharing;
        d.sharedBus = e.sharedBus;
        if (e.rdm) d.vmdkFile = '';
      }
      detail.committedBytes = x.committedBytes;
      detail.guestNet = x.guestNet;
    } catch { /* checks that need these report "not checked" */ }

    // Guest identity only answers while VMware Tools is running.
    if (raw.power_state === 'POWERED_ON') {
      try {
        const g = await this.api<{ full_name?: { default_message?: string }; host_name?: string; ip_address?: string }>(
          `/api/vcenter/vm/${encodeURIComponent(id)}/guest/identity`,
        );
        detail.guestFullName = g.full_name?.default_message;
        detail.hostName = g.host_name;
        detail.ipAddress = g.ip_address;
      } catch { /* tools not running */ }
    }
    return detail;
  }

  async getPowerState(id: string) {
    const r = await this.api<{ state: VmSummary['powerState'] }>(`/api/vcenter/vm/${encodeURIComponent(id)}/power`);
    return r.state;
  }

  async shutdownGuest(id: string) {
    await this.api(`/api/vcenter/vm/${encodeURIComponent(id)}/guest/power?action=shutdown`, 'POST');
  }

  async powerOff(id: string) {
    await this.api(`/api/vcenter/vm/${encodeURIComponent(id)}/power?action=stop`, 'POST');
  }

  async powerOn(id: string) {
    await this.api(`/api/vcenter/vm/${encodeURIComponent(id)}/power?action=start`, 'POST');
  }

  fileAccess(datacenter: string, datastore: string, path: string): FileAccess {
    const c = this.conn;
    return { url: folderUrl(c.host, datacenter, datastore, path), username: c.username, password: c.password, allowSelfSigned: c.allowSelfSigned, host: c.host };
  }

  downloadFile(datacenter: string, datastore: string, path: string, dest: string, onProgress: ProgressFn, signal: AbortSignal) {
    return downloadVia(this.fileAccess(datacenter, datastore, path), dest, onProgress, signal);
  }

  probeRange(datacenter: string, datastore: string, path: string) {
    return probeRangeVia(this.fileAccess(datacenter, datastore, path));
  }

  workerOps() {
    if (!this.vim) this.vim = new VimClient(this.conn);
    return this.vim;
  }

  guest() { return this.workerOps(); }
  warm() { return this.workerOps(); }
}
