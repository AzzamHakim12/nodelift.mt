import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import type { Converter } from './convert.js';
import { DOMAIN_NAME, toSataE1000, type HvmDisk, type HvmHostApi, type HvmTest } from './hvm.js';
import { knownHosts } from './store.js';
import { folderUrl, type FileAccess, type ProgressFn, type SourceApi } from './source.js';
import type { GuestAuth, GuestOps, ScsiSlot, SnapshotDisk, WarmOps, WorkerOps, WorkerVmInfo } from './vim.js';
import type { WarmIo } from './warmio.js';
import { buildProvisionPayload, type ProvisionRequest, type VmeApi, type VmeInstanceInfo, type VmeServer } from './vme.js';
import type { HvmHost, SourceConnection, VcDatastore, VmDetail, VmSummary, VmeCloudOptions, VmeTargetOptions } from './types.js';

// Demo data so the UI and job engine can be exercised without a lab.
// Disk sizes are real-looking; transfers are simulated with timers.

const GiB = 1024 ** 3;

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('cancelled')); }, { once: true });
  });
}

async function simulate(steps: number, stepMs: number, onStep: (i: number) => void, signal?: AbortSignal) {
  for (let i = 1; i <= steps; i++) { await sleep(stepMs, signal); onStep(i); }
}

function vm(
  id: string, name: string, guestOS: string, full: string, power: VmSummary['powerState'],
  disks: Array<[number, boolean?]>, nets: string[], opts: Partial<VmDetail> = {}, ds = 'DS-PROD-01',
): VmDetail {
  return {
    id, sourceId: '', name, guestOS, guestFullName: full, powerState: power, cpu: 4, memoryMiB: 8192, datacenter: 'DC-CIBITUNG',
    esxiHost: ds === 'LOCAL-ESX02' ? 'esx02.demo.local' : Number(id.split('-')[1]) % 2 ? 'esx01.demo.local' : 'esx02.demo.local',
    firmware: 'BIOS',
    ipAddress: power === 'POWERED_ON' ? `10.20.30.${Number(id.split('-')[1]) % 250}` : undefined,
    disks: disks.map(([gb, delta], i) => {
      const file = `${name}/${name}${i ? '_' + i : ''}${delta ? '-000001' : ''}.vmdk`;
      return {
        key: String(2000 + i), label: `Hard disk ${i + 1}`, capacityBytes: gb * GiB,
        vmdkFile: `[${ds}] ${file}`, datastore: ds, path: file, isSnapshotDelta: !!delta,
      };
    }),
    nics: nets.map((n, i) => ({
      key: String(4000 + i), label: `Network adapter ${i + 1}`, mac: `00:50:56:aa:bb:${(10 + i).toString(16)}`,
      networkId: n === 'VLAN-110-APP' ? 'dvportgroup-110' : n === 'VLAN-120-DB' ? 'dvportgroup-120' : 'dvportgroup-130', networkName: n,
    })),
    cdroms: [{ key: '3002', label: 'CD/DVD drive 1', media: 'none', connected: false }],
    committedBytes: Math.round(disks.reduce((t, [gb]) => t + gb, 0) * 0.55 * GiB),
    guestNet: power === 'POWERED_ON' ? nets.map((_n, i) => ({
      mac: `00:50:56:aa:bb:${(10 + i).toString(16)}`, dhcp: false,
      ipv4: [{ address: `10.20.${30 + i}.${Number(id.split('-')[1]) % 250}`, prefix: 24 }],
      gateway: i === 0 ? '10.20.30.1' : undefined, dns: ['10.20.30.10', '10.20.30.11'], dnsSuffix: 'mir.local',
    })) : undefined,
    ...opts,
  };
}

const iso = (file: string): Partial<VmDetail> => ({ cdroms: [{ key: '3002', label: 'CD/DVD drive 1', media: 'iso', iso: `[DS-ISO] ${file}`, connected: true }] });

const VMS: VmDetail[] = [
  vm('vm-101', 'MIR-APP01', 'WINDOWS_9_SERVER_64', 'Microsoft Windows Server 2019 (64-bit)', 'POWERED_ON', [[80]], ['VLAN-110-APP'], iso('Windows/SW_DVD9_Win_Server_STD_CORE_2019.iso')),
  vm('vm-102', 'MIR-APP02', 'WINDOWS_9_SERVER_64', 'Microsoft Windows Server 2019 (64-bit)', 'POWERED_OFF', [[60]], ['VLAN-110-APP'], {}, 'NFS-DS01'),
  vm('vm-103', 'MIR-DB01', 'WINDOWS_9_SERVER_64', 'Microsoft Windows Server 2019 (64-bit)', 'POWERED_ON', [[100], [500]], ['VLAN-120-DB']),
  vm('vm-104', 'MIR-FS2008', 'WINDOWS_LONGHORN_64', 'Microsoft Windows Server 2008 (64-bit)', 'POWERED_ON', [[120]], ['VLAN-130-MGMT']),
  vm('vm-105', 'MIR-WEB01', 'RHEL_8_64', 'Red Hat Enterprise Linux 8 (64-bit)', 'POWERED_OFF', [[40]], ['VLAN-110-APP'], iso('Linux/rhel-8.10-x86_64-dvd.iso'), 'NFS-DS01'),
  vm('vm-106', 'MIR-WEB02', 'UBUNTU_64', 'Ubuntu Linux (64-bit)', 'POWERED_ON', [[40, true]], ['VLAN-110-APP']),
  vm('vm-107', 'MIR-JUMP01', 'WINDOWS_SERVER_2021', 'Microsoft Windows Server 2022 (64-bit)', 'POWERED_ON', [[70]], ['VLAN-130-MGMT'], { firmware: 'EFI' }),
  vm('vm-108', 'MURE-AD01', 'WINDOWS_9_SERVER_64', 'Microsoft Windows Server 2016 (64-bit)', 'POWERED_ON', [[60]], ['VLAN-130-MGMT', 'VLAN-110-APP']),
  vm('vm-109', 'MIR-LOG01', 'RHEL_9_64', 'Red Hat Enterprise Linux 9 (64-bit)', 'POWERED_OFF', [[200]], ['VLAN-110-APP'], {}, 'LOCAL-ESX02'),
  vm('vm-110', 'MIR-SAP11', 'SLES_11_64', 'SUSE Linux Enterprise 11 (64-bit)', 'POWERED_ON', [[50], [120]], ['VLAN-120-DB']),
  vm('vm-111', 'MIR-APP03', 'RHEL_8_64', 'Red Hat Enterprise Linux 8 (64-bit)', 'POWERED_ON', [[40], [100], [100]], ['VLAN-110-APP']),
  // A name with spaces and _ as people type them in vCenter; the instance name gets cleaned.
  vm('vm-112', 'HA-SUSE11-TEST- NMT_Test', 'SLES_11_64', 'SUSE Linux Enterprise 11 (64-bit)', 'POWERED_OFF', [[40]], ['VLAN-120-DB']),
  // SAP on SUSE HA: both nodes see the SBD disk through multi-writer.
  vm('vm-113', 'SAP-HA-NODE1', 'SLES_15_64', 'SUSE Linux Enterprise 15 (64-bit)', 'POWERED_ON', [[60], [1]], ['VLAN-120-DB'], {}),
  vm('vm-114', 'SAP-HA-NODE2', 'SLES_15_64', 'SUSE Linux Enterprise 15 (64-bit)', 'POWERED_ON', [[60], [1]], ['VLAN-120-DB'], {}),
  vm('vm-115', 'MIR-FS2008R2', 'WINDOWS_7_SERVER_64', 'Microsoft Windows Server 2008 R2 (64-bit)', 'POWERED_ON', [[80]], ['VLAN-130-MGMT']),
  vm('vm-116', 'MIR-ADSYNC01', 'WINDOWS_9_SERVER_64', 'Microsoft Windows Server 2019 (64-bit)', 'POWERED_ON', [[90]], ['VLAN-130-MGMT']),
  // A 9 TB file server: 120 GB system disk and a 9 TB data disk.
  // VMware Tools runs, but Guest Operations are disabled in its VMX: the precheck checks over SSH instead.
  vm('vm-118', 'MIR-BATCH01', 'RHEL_8_64', 'Red Hat Enterprise Linux 8 (64-bit)', 'POWERED_ON', [[40]], ['VLAN-110-APP']),
  vm('vm-117', 'MIR-FILE9T', 'WINDOWS_9_SERVER_64', 'Microsoft Windows Server 2019 (64-bit)', 'POWERED_OFF', [[120], [9216]], ['VLAN-110-APP']),
];
for (const id of ['vm-113', 'vm-114']) {
  const v = VMS.find((x) => x.id === id)!;
  Object.assign(v.disks[1], { vmdkFile: '[DS-PROD-01] SAP-HA-SBD/SAP-HA-SBD.vmdk', path: 'SAP-HA-SBD/SAP-HA-SBD.vmdk', sharing: 'multiwriter' });
}

const ESXI_VMS: VmDetail[] = [
  vm('vm-201', 'LAB-WEB01', 'UBUNTU_64', 'Ubuntu Linux (64-bit)', 'POWERED_ON', [[30]], ['VM Network'], {}, 'datastore1'),
  vm('vm-202', 'LAB-DC01', 'WINDOWS_9_SERVER_64', 'Microsoft Windows Server 2019 (64-bit)', 'POWERED_OFF', [[60]], ['VM Network'], {}, 'datastore1'),
].map((v) => ({ ...v, id: v.id.replace('vm-', ''), datacenter: 'ha-datacenter' }));

/** Worker VM "vmm-worker01" on esx01, which sees the shared datastores but not esx02's local disk. */
export class MockWorkerOps implements WorkerOps {
  private disks: WorkerVmInfo['disks'] = [{ key: 2000, fileName: '[DS-PROD-01] vmm-worker01/vmm-worker01.vmdk', capacityBytes: 60 * GiB, controllerKey: 1000, unitNumber: 0 }];
  private next = 2001;
  constructor(private present: boolean) {}

  async findVmByBiosUuid() { await sleep(200); return this.present ? { moref: 'vm-900', name: 'vmm-worker01' } : null; }

  async workerInfo(): Promise<WorkerVmInfo> {
    await sleep(150);
    const used = new Set(this.disks.map((d) => d.unitNumber));
    const freeSlots: ScsiSlot[] = Array.from({ length: 16 }, (_, u) => u).filter((u) => u !== 7 && !used.has(u))
      .map((u) => ({ controllerKey: 1000, unitNumber: u, controller: 'SCSI controller 0', paravirtual: true }));
    return {
      name: 'vmm-worker01', host: 'esx01.demo.local', hostDatastores: ['DS-PROD-01', 'NFS-DS01'], freeSlots,
      controllers: [{ key: 1000, busNumber: 0, type: 'ParaVirtualSCSIController', label: 'SCSI controller 0' }],
      disks: this.disks, powerState: 'poweredOn',
    };
  }

  async attachExisting(_m: string, fileName: string, slot: ScsiSlot) {
    await sleep(1200);
    const key = this.next++;
    this.disks.push({ key, fileName, capacityBytes: 0, controllerKey: slot.controllerKey, unitNumber: slot.unitNumber, diskMode: 'independent_nonpersistent' });
    return key;
  }

  async createDisk(_m: string, datastore: string, capacityBytes: number, slot: ScsiSlot) {
    await sleep(1200);
    const key = this.next++;
    const fileName = `[${datastore}] vmm-worker01/vmm-worker01_${key - 2000}.vmdk`;
    this.disks.push({ key, fileName, capacityBytes, controllerKey: slot.controllerKey, unitNumber: slot.unitNumber, diskMode: 'independent_persistent' });
    return { key, fileName };
  }

  async removeDisk(_m: string, key: number, _destroy: boolean, fileName?: string) {
    await sleep(800);
    const before = this.disks.length;
    this.disks = this.disks.filter((d) => (fileName ? d.fileName !== fileName : d.key !== key));
    return this.disks.length < before;
  }

  async diskUsers(files: string[], exceptVm: string) {
    await sleep(300);
    return VMS.filter((v) => v.id !== exceptVm).flatMap((v) => v.disks.filter((d) => files.includes(d.vmdkFile)).map((d) => ({ vm: v.id, name: v.name, file: d.vmdkFile })));
  }

  nicsOff = new Set<string>();
  async setNicsConnected(vmId: string, connected: boolean) {
    await sleep(400);
    if (connected) this.nicsOff.delete(vmId); else this.nicsOff.add(vmId);
    return VMS.find((v) => v.id === vmId)?.nics.length ?? 0;
  }

  async vmExtras(): Promise<never> { throw new Error('Not used in demo mode'); }

  /** Demo: a HotAdd disk from an earlier, crashed job that the tool has no lease for. */
  addOrphan() {
    if (this.disks.some((d) => d.diskMode === 'independent_nonpersistent')) return;
    this.disks.push({ key: this.next++, fileName: '[DS-PROD-01] MIR-OLD01/MIR-OLD01.vmdk', capacityBytes: 50 * GiB, controllerKey: 1000, unitNumber: 9, diskMode: 'independent_nonpersistent' });
  }
}

/**
 * Guest side of the demo: Windows VMs start with the storage driver not boot-start
 * and pass after the kit's fixes; Linux VMs pass with one warning.
 */
export class MockGuestOps implements GuestOps {
  private fixed = new Map<string, Set<string>>();
  private runs = new Map<number, { vmId: string; fix: boolean; keys: string[]; windows: boolean; snippet?: boolean; disks?: 'before' | 'after'; legacy?: 'before' | 'after' }>();
  private nextPid = 4100;
  private rebootingUntil = new Map<string, number>();
  constructor(
    private power: (id: string) => VmSummary['powerState'],
    private isWindows: (id: string) => boolean,
    private cd: { hasMedia: (id: string) => boolean; eject: (id: string, key: string) => void },
    private isOldLinux: (id: string) => boolean = () => false,
    private nameOf: (id: string) => string = (id) => id,
  ) {}

  async ejectCdrom(vmId: string, key: string) { await sleep(800); this.cd.eject(vmId, key); }

  /** Role detection and the Entra Connect pause, answered from the VM name. */
  private snippetOutput(vmId: string) {
    const body = this.snippets.get(vmId) ?? '';
    const name = this.nameOf(vmId);
    if (/Set-ADSyncScheduler/.test(body)) return 'SyncCycleEnabled=False\r\n';
    if (/domainrole/.test(body)) {
      const dc = /AD01|ADSYNC/i.test(name);
      const st = (on: boolean) => (on ? '        STATE              : 4  RUNNING\r\n' : '');
      return `\r\n\r\nDomainRole=${dc ? 4 : 3}\r\n\r\nNTDS:\r\n${st(dc)}DNS:\r\n${st(dc)}ADSYNC:\r\n${st(/ADSYNC/i.test(name))}`;
    }
    return /SAP-HA/i.test(name) ? 'ACTIVE:pacemakerd\nACTIVE:corosync\nSBD:config\nDONE\n' : 'DONE\n';
  }

  async status(vmId: string) {
    await sleep(100);
    const on = this.power(vmId) === 'POWERED_ON' && (this.rebootingUntil.get(vmId) ?? 0) < Date.now();
    return { toolsRunning: on, opsReady: on && vmId !== 'vm-118' };
  }
  async makeTempDir(vmId: string) { await sleep(100); return this.isWindows(vmId) ? 'C:\\Windows\\Temp\\vmm-precheck-1' : '/tmp/vmm-precheck-1'; }
  private snippets = new Map<string, string>();
  async upload(vmId: string, _a: GuestAuth, guestPath: string, data: Buffer) {
    await sleep(300);
    if (/nl-snippet/.test(guestPath)) this.snippets.set(vmId, data.toString('utf8'));
  }
  async env() { return 'C:\\Windows'; }
  async removeDir() { await sleep(50); }
  async reboot(vmId: string) {
    await sleep(300);
    this.rebootingUntil.set(vmId, Date.now() + 3000);
    // Like real Windows: a boot without VirtIO hardware writes StartOverride again for vioscsi/viostor.
    if (this.isWindows(vmId)) this.fixed.get(vmId)?.delete('storage');
  }

  async start(vmId: string, auth: GuestAuth, _program: string, args: string) {
    if (auth.password === 'salah') throw new Error('Failed to authenticate with the guest operating system using the supplied credentials.');
    const pid = this.nextPid++;
    const keys = (/(?:-Fix |--fix=)([a-z0-9,]+)/.exec(args)?.[1] ?? '').split(',').filter(Boolean);
    const phase = /(?:--phase=|-Phase )(before|after)/.exec(args)?.[1] as 'before' | 'after' | undefined;
    this.runs.set(pid, { vmId, fix: keys.length > 0, keys, windows: this.isWindows(vmId), snippet: /nl-snippet/.test(args), disks: /vme-disks/.test(args) ? phase ?? 'before' : undefined,
      legacy: /vme-linux-legacy/.test(args) ? phase ?? 'before' : undefined });
    return pid;
  }

  async waitExit(_vm: string, _a: GuestAuth, pid: number, signal: AbortSignal) {
    const r = this.runs.get(pid)!;
    await simulate(r.fix ? 6 : 3, 500, () => {}, signal);
    if (r.fix) { const f = this.fixed.get(r.vmId) ?? new Set<string>(); r.keys.forEach((k) => f.add(k)); this.fixed.set(r.vmId, f); }
    return 0;
  }

  async download(vmId: string) {
    const r = [...this.runs.values()].reverse().find((x) => x.vmId === vmId)!;
    if (r.snippet) return Buffer.from(this.snippetOutput(vmId));
    if (r.legacy) return Buffer.from(mockLegacyOutput(`vm:${vmId}`, r.legacy, r.keys, vmId, this.isOldLinux(vmId)));
    if (r.disks) return Buffer.from(mockDisksOutput(`vm:${vmId}`, r.windows ? 'windows' : 'linux', r.disks, r.keys, vmId));
    const done = this.fixed.get(vmId) ?? new Set<string>();
    const cdWarn = this.cd.hasMedia(vmId);
    const cdLine = (dev: string) => cdWarn ? `   [WARN]  Media in CD-ROM (${dev}). Eject the ISO in vCenter before migrating.` : '   [OK]    CD-ROM empty';
    const now = (k: string) => r.fix && r.keys.includes(k);
    if (!r.windows) {
      const agent = done.has('agent')
        ? [now('agent') ? '   [FIXED] qemu-guest-agent installed and running' : '   [OK]    qemu-guest-agent running']
        : ['   [FIX]   agent: qemu-guest-agent missing. Install it now (needs repository access)?' + (r.fix ? ' (not selected)' : ''), '   [WARN]  qemu-guest-agent missing (does not block boot, but VME gets no IP or status info).'];
      const warn = done.has('agent') ? 1 : 2;
      return Buffer.from(['VME pre-migration check | DEMO | mode: ' + (r.fix ? 'fix' : 'check'), '== 4. VirtIO drivers in initramfs', '           5.14.0-427.el9.x86_64 : complete', '   [OK]    virtio_pci, virtio_blk, virtio_scsi, virtio_net present in every kernel',
        '== 5. QEMU guest agent', ...agent,
        '== 8. CD-ROM and disks', cdLine('sr0'), '', 'Summary', `   OK: ${(done.has('agent') ? 6 : 5) + (cdWarn ? 0 : 1)}   FIXED: ${now('agent') ? 1 : 0}   WARN: ${warn - (cdWarn ? 0 : 1)}   FAIL: 0`].join('\n'));
    }
    const ok = done.has('storage');
    const netOk = done.has('guesttools');
    const storage = ok
      ? ['           vioscsi : ok', '           viostor : ok', now('storage') ? '   [FIXED] vioscsi and viostor registered as boot-start' : '   [OK]    VirtIO storage drivers are registered as boot-start']
      : ['           vioscsi : StartOverride present', '           viostor : StartOverride present', '   [FAIL]  VirtIO storage drivers are not ready. The VM will BSOD with INACCESSIBLE_BOOT_DEVICE on VME.', '   [FIX]   storage: Install and register as boot-start?' + (r.fix ? ' (not selected)' : '')];
    const net = netOk ? [now('guesttools') ? '   [FIXED] virtio-win guest tools installed' : '   [OK]    Network driver and guest agent are installed']
      : ['   [FAIL]  Network driver/guest agent incomplete. Without netkvm the VM has no network on VME.', '   [FIX]   guesttools: Install the virtio-win guest tools package (network, balloon, guest agent)?' + (r.fix ? ' (not selected)' : '')];
    const fail = (ok ? 0 : 1) + (netOk ? 0 : 1);
    const sum = `   OK: ${4 + (ok ? 1 : 0) + (netOk ? 1 : 0) + (cdWarn ? 0 : 1)}   FIXED: ${(now('storage') ? 1 : 0) + (now('guesttools') ? 1 : 0)}   WARN: ${cdWarn ? 2 : 1}   FAIL: ${fail}`;
    return Buffer.from(['VME pre-migration check | DEMO | mode: ' + (r.fix ? 'fix' : 'check'), '== 1. Operating system', '   [WARN]  Outside the versions tested in the HPE guide (Server 2022 and later). It can work, but test first.',
      '== 4. VirtIO storage drivers (vioscsi, viostor)', ...storage, '== 5. Network driver and guest agent (netkvm, qemu-ga)', ...net, '== 8. CD-ROM and disks', cdLine('D:'), '', 'Summary', sum].join('\n'));
  }
}

// ---------------------------------------------------------------------------
// Multi-disk kit script (vme-disks-*), before and after phases. State per target so a fix sticks.

const disksFixed = new Map<string, Set<string>>();

export function mockDisksOutput(key: string, os: 'windows' | 'linux', phase: 'before' | 'after', fixKeys: string[], label = key): string {
  const done = disksFixed.get(key) ?? new Set<string>();
  const now = (k: string) => fixKeys.includes(k);
  for (const k of fixKeys) done.add(k);
  disksFixed.set(key, done);
  const was = (k: string) => done.has(k) && !now(k);
  const c = { ok: 0, fixed: 0, warn: 0, fail: 0 };
  const L: string[] = [`VME multi-disk check | ${label} (demo) | phase: ${phase} | mode: ${fixKeys.length ? 'fix' : 'check'}`];
  const head = (t: string) => L.push('', `== ${t}`);
  const ok = (t: string) => { c.ok++; L.push(`   [OK]    ${t}`); };
  const warn = (t: string) => { c.warn++; L.push(`   [WARN]  ${t}`); };
  const fail = (t: string) => { c.fail++; L.push(`   [FAIL]  ${t}`); };
  const fixed = (t: string) => { c.fixed++; L.push(`   [FIXED] ${t}`); };
  const offer = (k: string, q: string) => L.push(fixKeys.length ? `   [FIX]   ${k}: ${q} (not selected)` : `   [FIX]   ${k}: ${q}`);
  const item = (k: string, good: string, bad: () => void, q: string, fixedText: string) => {
    if (now(k)) fixed(fixedText); else if (was(k)) ok(good); else { bad(); offer(k, q); }
  };
  if (os === 'linux') {
    head('1. Disk');
    L.push(phase === 'before' ? '           sda   50 GB  (system)' : '           vda   50 GB  (system)', phase === 'before' ? '           sdb  120 GB' : '           vdb  120 GB');
    ok('2 disks found');
    head('2. Filesystems and mounts');
    L.push('           /data  xfs  120 GB');
    if (phase === 'before') {
      head('3. Disk references in fstab');
      item('fstab', 'fstab uses UUID= for every disk', () => warn('/data is mounted as /dev/sdb1 in fstab; the name changes on VME (vdb).'),
        'Switch the references above to UUID? (fstab is backed up automatically)', 'fstab switched to UUID (backup: /etc/fstab.bak-vme-demo)');
      head('4. Booting when a data disk is missing');
      if (now('nofail')) fixed('nofail added to /data'); else { L.push('           /data has no nofail: the VM stops in emergency mode if this disk is missing.'); offer('nofail', 'Add nofail to the mounts above? The VM still boots if a data disk is missing. Not for database data disks: if the disk is missing, the DB can start on an empty folder.'); }
      head('5. Disk layout record');
      item('layout', 'Layout record present: /var/lib/vme-precheck/disk-layout.txt', () => warn('No layout record yet.'),
        'Save the disk layout to /var/lib/vme-precheck/disk-layout.txt for the after-migration check?', 'Layout saved to /var/lib/vme-precheck/disk-layout.txt');
    } else {
      head('3. Disk references in fstab');
      ok('Every fstab entry resolves to a present device');
      head('4. LVM');
      item('lvm', 'All logical volumes are active', () => warn('Inactive logical volumes: vgdata/lvdata'), 'Activate the inactive logical volumes (vgdata/lvdata)?', 'vgdata/lvdata activated');
      head('5. Mount');
      item('mount', '/data is mounted', () => fail('/data is in fstab but not mounted'), 'Run mount -a now?', 'mount -a: /data mounted');
      head('6. Database');
      ok('No database service running on an unmounted path');
    }
  } else {
    head('1. Disk');
    L.push('           Disk 0   100 GB  GPT  (system)', '           Disk 1   500 GB  GPT  D: DATA');
    ok('2 disks found');
    if (phase === 'before') {
      head('2. SAN policy');
      item('sanpolicy', 'SAN policy is OnlineAll', () => warn('SAN policy OfflineShared: after migration data disks can come up Offline and drives D:, E: and so on disappear.'),
        'Set the SAN policy to OnlineAll?', 'SAN policy set to OnlineAll');
      head('3. Disk status');
      ok('Every disk is online and writable');
      head('4. Storage Spaces and dynamic disks');
      ok('No Storage Spaces pool or dynamic disk');
      head('5. Drive letters');
      L.push('           D: DATA (Disk 1)');
      head('6. Disk layout record');
      item('layout', 'Layout record present: C:\\ProgramData\\vme-precheck\\disk-layout.json', () => warn('No layout record yet.'),
        'Save the disk layout to C:\\ProgramData\\vme-precheck\\disk-layout.json for the after-migration check?', 'Layout saved to C:\\ProgramData\\vme-precheck\\disk-layout.json');
    } else {
      head('2. Disk status');
      item('online', 'Every disk is online and writable', () => fail('Disk 1 (500 GB) is Offline'), 'Bring the disks above online and clear read-only?', 'Disk 1 brought online, read-only cleared');
      head('3. Storage Spaces and dynamic disks');
      ok('No Storage Spaces pool or dynamic disk');
      head('4. Drive letters');
      item('letters', 'D: DATA is back on its letter', () => warn('DATA (Disk 1) has no drive letter; the record says D:'), 'Restore the drive letters from the record? A CD-ROM holding one of them is moved to a free letter.', 'D: assigned to DATA');
      head('5. SAN policy');
      ok('SAN policy is OnlineAll');
      head('6. Database');
      ok('No database service found');
    }
  }
  L.push('', '== Summary', `   OK: ${c.ok}   FIXED: ${c.fixed}   WARN: ${c.warn}   FAIL: ${c.fail}`);
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// Older-Linux script (vme-linux-legacy.sh). Older guests (SLES 11, RHEL 5/6) carry the VMware X driver,
// VMware Tools at boot and a pinned NIC; newer ones pass. State per target so a fix sticks.

const legacyFixed = new Map<string, Set<string>>();

export function mockLegacyOutput(key: string, phase: 'before' | 'after', fixKeys: string[], label: string, old: boolean): string {
  const done = legacyFixed.get(key) ?? new Set<string>();
  const now = (k: string) => fixKeys.includes(k);
  for (const k of fixKeys) done.add(k);
  legacyFixed.set(key, done);
  const c = { ok: 0, fixed: 0, warn: 0, fail: 0 };
  const L: string[] = [`VME older Linux | ${label} (demo) | phase: ${phase} | mode: ${fixKeys.length ? 'fix' : 'check'}`];
  const head = (t: string) => L.push('', `== ${t}`);
  const ok = (t: string) => { c.ok++; L.push(`   [OK]    ${t}`); };
  const warn = (t: string) => { c.warn++; L.push(`   [WARN]  ${t}`); };
  const fail = (t: string) => { c.fail++; L.push(`   [FAIL]  ${t}`); };
  const fixed = (t: string) => { c.fixed++; L.push(`   [FIXED] ${t}`); };
  const offer = (k: string, q: string) => L.push(fixKeys.length ? `   [FIX]   ${k}: ${q} (not selected)` : `   [FIX]   ${k}: ${q}`);
  const item = (k: string, good: string, bad: () => void, q: string, fixedText: string) => {
    if (!old || (done.has(k) && !now(k))) ok(good); else if (now(k)) fixed(fixedText); else { bad(); offer(k, q); }
  };
  head('1. Platform');
  L.push(`           OS: ${old ? 'SUSE Linux Enterprise Server 11 (x86_64)' : 'Red Hat Enterprise Linux 9.4 (Plow)'}`, `           Hardware vendor: ${phase === 'before' ? 'VMware, Inc.' : 'QEMU'}`);
  ok(`The ${phase} phase matches the platform`);
  if (phase === 'before') {
    head('2. X display and VMware Tools');
    if (old && !done.has('firstboot')) L.push('           VMware display driver in: /etc/X11/xorg.conf', '           Starts at boot: vmware-tools');
    item('firstboot', old ? 'First-boot step already installed' : 'No VMware display driver in the X config and VMware Tools does not start at boot',
      () => warn('Without this step the GUI fails on VME until fixed with --phase=after'),
      'Install a one-time step for the first boot outside VMware: X moves to a generic driver, VMware Tools stops starting at boot (nothing changes on VMware)',
      'First-boot step installed; it runs once, on the first boot outside VMware');
    head('3. NIC names (udev)');
    if (old && !done.has('netrules')) L.push('           00:50:56:9a:41:07 -> eth0');
    item('netrules', 'No MAC address pinned in 70-persistent-net.rules', () => warn('The NIC on VME gets a new name (eth1 and up); the IP config for eth0 is not used'),
      'Clear the 1 NIC entries in 70-persistent-net.rules so the NIC on VME is eth0 again (the VMware MAC does not move)',
      'NIC entries removed (original: /var/lib/vme-precheck/backup/etc_udev_rules.d_70-persistent-net.rules); udev writes new ones on the first boot on VME');
    head('4. ifcfg HWADDR');
    ok('No ifcfg file is bound to a MAC address');
  } else {
    head('2. X display driver');
    item('xorg', 'No VMware display driver in the X config', () => fail('X finds no screen on VME with the VMware driver; the GUI will not start'),
      'Replace the VMware display driver with a generic one (backup kept)', 'xorg.conf now uses the vesa driver (original: /var/lib/vme-precheck/backup/etc_X11_xorg.conf)');
    head('3. VMware Tools');
    item('vmtools', 'VMware Tools does not start at boot', () => warn('Still starts at boot: vmware-tools'),
      'Stop these from starting at boot: vmware-tools (not used on VME, and they can write xorg.conf back)', 'vmware-tools no longer starts at boot (the package stays installed)');
    head('4. NIC names (udev)');
    L.push(`           Current NICs: ${old && !done.has('netrules') ? 'eth4' : 'eth0'}`);
    item('netrules', 'No old MAC entries in 70-persistent-net.rules', () => warn('The NIC keeps its new name (for example eth4)'),
      'Remove the old entries and renumber the current NICs from eth0 (applies after a reboot)', 'Old entries removed, 1 NIC(s) named from eth0. Reboot to apply.');
    head('5. ifcfg HWADDR');
    ok('No ifcfg file is bound to a MAC that is gone');
    head('6. Network config per NIC');
    if (old && !done.has('netrules')) warn('eth4 has no network config (current IP: 192.168.28.90/24)'); else ok('Every NIC has a network config');
  }
  L.push('', '== Summary', `   OK: ${c.ok}   FIXED: ${c.fixed}   WARN: ${c.warn}   FAIL: ${c.fail}`);
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// HVM node: libvirt domains shared with MockVme, so instances created in the demo show up on the host.

interface MockDomain { name: string; state: string; disks: Array<HvmDisk & { virtualSize: number }>; nic: 'virtio' | 'e1000'; backup?: boolean; serverId: number }

export const mockDomains = new Map<string, MockDomain>();

function mockDomain(name: string, serverId: number, sizesGB: number[], bus: 'virtio' | 'scsi', state: string): MockDomain {
  const disks = sizesGB.map((gb, i) => ({
    device: 'disk', bus, format: 'qcow2',
    target: `${bus === 'virtio' ? 'vd' : 'sd'}${String.fromCharCode(97 + i)}`,
    source: `/mnt/15dafe01-ff82-48aa-b516-4144a8b0312e/${name}/hvm_${serverId}-disk-${i}-${(0x3d31943 + i * 7919).toString(16)}`,
    virtualSize: gb * GiB,
  }));
  return { name, state, disks, nic: 'virtio', serverId };
}

// A SLES 11 VM restored by Veeam (SCSI disks), the case the kit's convert tab was made for.
mockDomains.set('SAP-SLES11-RESTORE', mockDomain('SAP-SLES11-RESTORE', 171, [60, 200], 'scsi', 'shut off'));
mockDomains.set('MIR-WEB05-vme', mockDomain('MIR-WEB05-vme', 168, [40], 'virtio', 'running'));
// Created in VME with a space in the name, as people do; the domain name keeps the space.
mockDomains.set('HA-SUSE11-TEST- NMT Test', mockDomain('HA-SUSE11-TEST- NMT Test', 62, [40], 'virtio', 'running'));

function domainXml(d: MockDomain) {
  const disks = d.disks.map((x) => `    <disk type='file' device='disk'>\n      <driver name='qemu' type='${x.format}' cache='none' io='io_uring' discard='unmap'/>\n      <source file='${x.source}'/>\n      <target dev='${x.target}' bus='${x.bus}'/>\n${x.bus === 'virtio' ? "      <address type='pci' domain='0x0000' bus='0x04' slot='0x00' function='0x0'/>\n" : x.bus === 'scsi' ? "      <address type='drive' controller='0' bus='0' target='0' unit='0'/>\n" : ''}    </disk>`).join('\n');
  const nic = `    <interface type='bridge'>\n      <mac address='52:54:00:6b:3c:${(d.serverId % 256).toString(16).padStart(2, '0')}'/>\n      <model type='${d.nic}'/>\n${d.nic === 'virtio' ? "      <driver name='vhost' queues='4'/>\n      <address type='pci' domain='0x0000' bus='0x01' slot='0x00' function='0x0'/>\n" : ''}    </interface>`;
  return `<domain type='kvm'>\n  <name>${d.name}</name>\n  <devices>\n${disks}\n${nic}\n  </devices>\n</domain>`;
}

export class MockHvmHost implements HvmHostApi {
  constructor(readonly conn: HvmHost) {}

  private dom(name: string) {
    const d = mockDomains.get(name);
    if (!d) throw new Error(`virsh failed on ${this.conn.host}: error: failed to get domain '${name}'`);
    return d;
  }

  /** Tests only: hosts listed in VMM_MOCK_HVM_DOWN refuse every connection, like a node whose host key changed. */
  private down() {
    if ((process.env.VMM_MOCK_HVM_DOWN ?? '').split(',').includes(this.conn.host)) {
      throw new Error(`The SSH host key of ${this.conn.host} changed: it now presents SHA256:demo-new, but SHA256:demo-old was pinned.`);
    }
  }

  async test(): Promise<HvmTest> {
    await sleep(500);
    this.down();
    if (this.conn.password === 'salah') throw new Error(`Login to ${this.conn.host} failed.`);
    const fingerprint = 'SHA256:q3Vb7c0nNhL1xY2uFQk9mZcP4dEw8rTt6sGa5hJ1oKs';
    // Same as a real first login: the key is pinned.
    if (!knownHosts.get(this.conn.host, this.conn.port)) knownHosts.pin(this.conn.host, this.conn.port, fingerprint);
    return {
      hostname: 'hvm01', user: this.conn.username, root: this.conn.username === 'root', fingerprint,
      virsh: true, qemuImg: 'qemu-img version 8.2.2 (Debian 1:8.2.2+ds-0ubuntu1)', forwarding: true, domains: mockDomains.size, problems: [],
    };
  }

  async listDomains() { await sleep(300); this.down(); return [...mockDomains.values()].map((d) => ({ name: d.name, state: d.state })); }
  async domState(name: string) { await sleep(150); return this.dom(name).state; }
  async domainDisks(name: string) { await sleep(200); return this.dom(name).disks.map(({ virtualSize: _v, ...x }) => x); }
  async imageInfo(file: string) {
    await sleep(100);
    const disk = [...mockDomains.values()].flatMap((d) => d.disks).find((x) => x.source === file);
    if (!disk) throw new Error(`qemu-img info ${file} failed: Could not open '${file}': No such file or directory`);
    return { format: disk.format, virtualSize: disk.virtualSize };
  }
  async domainFirmware(name: string) { await sleep(100); return /UEFI|EFI/i.test(this.dom(name).name) ? 'EFI' as const : 'BIOS' as const; }
  async readDisk(remoteFile: string, localFile: string, onBytes: (done: number, total: number) => void, signal: AbortSignal) {
    const disk = [...mockDomains.values()].flatMap((d) => d.disks).find((x) => x.source === remoteFile);
    if (!disk) throw new Error(`Cannot read the size of ${remoteFile} on ${this.conn.host}: No such file or directory`);
    // A qcow2 volume holds only the used part of the disk.
    const total = Math.round(disk.virtualSize * 0.35);
    await simulate(8, 250, (i) => onBytes((total * i) / 8, total), signal);
    fs.writeFileSync(localFile, 'mock volume copy');
    return total;
  }
  async destroy(name: string) { await sleep(400); this.dom(name).state = 'shut off'; }
  async start(name: string) { await sleep(400); this.dom(name).state = 'running'; }

  async convertSataE1000(name: string) {
    await sleep(600);
    const d = this.dom(name);
    if (d.state !== 'shut off') throw new Error(`${name} is "${d.state}" on ${this.conn.host}; it must be shut off before its definition changes.`);
    const { changes } = toSataE1000(domainXml(d));
    d.disks = d.disks.map((x) => ({ ...x, bus: 'sata', target: x.target.replace(/^vd/, 'sd') }));
    d.nic = 'e1000';
    d.backup = true;
    return { changes, backup: `/home/${this.conn.username}/vm-xml/${name}.xml.bak` };
  }

  async probeDelta(volume: string) {
    await sleep(100);
    // Tests: a node where the volume folder does not take new files.
    if (fs.existsSync(path.join(config.dataDir, 'mock-delta-denied'))) throw new Error(`${this.conn.host} cannot create a file next to ${volume}: Permission denied`);
  }

  async applyDelta(_local: string, volume: string, _format: string, onProgress: (pct: number) => void, signal: AbortSignal) {
    const d = [...mockDomains.values()].find((x) => x.disks.some((k) => k.source === volume));
    if (!d) throw new Error(`No domain on ${this.conn.host} uses ${volume}.`);
    if (d.state !== 'shut off') throw new Error(`${d.name} is "${d.state}" on ${this.conn.host}; changes are merged only while it is shut off.`);
    await simulate(5, 200, (i) => onProgress(i * 20), signal);
  }

  async writeDisk(_local: string, _file: string, _format: string, onProgress: (pct: number) => void, signal: AbortSignal, _timeoutMs?: number) {
    await simulate(10, 300, (i) => onProgress(i * 10), signal);
  }

  /** The kit's hvm-sles11-rhellold-convert.sh, simulated against the domain registry. */
  async runKitScript(_name: string, _content: Buffer, args: string, onOutput: (chunk: string) => void, signal: AbortSignal) {
    const name = /'([^']+)'/.exec(args)?.[1] ?? '';
    const mode = /--rollback/.test(args) ? 'rollback' : /--dry-run/.test(args) ? 'dry-run' : 'apply';
    const c = { ok: 0, fixed: 0, warn: 0, fail: 0 };
    const out: string[] = [];
    const say = (l: string) => { out.push(l); onOutput(l + '\n'); };
    const finish = async (msg: string, code: number) => {
      say(''); say('== Summary'); say(`   OK: ${c.ok}   FIXED: ${c.fixed}   WARN: ${c.warn}   FAIL: ${c.fail}`); say(`   ${msg}`);
      return { code, output: out.join('\n') };
    };
    say(`VME convert (SATA + e1000) | hvm01 | ${new Date().toISOString().slice(0, 19).replace('T', ' ')} | VM: ${name} | mode: ${mode}`);
    await sleep(400, signal);
    say(''); say('== 1. VM');
    const d = DOMAIN_NAME.test(name) ? mockDomains.get(name) : undefined;
    if (!d) { c.fail++; say(`   [FAIL]  VM '${name}' not found. The name must match the Name column of virsh list --all exactly.`); return finish('Nothing was changed.', 1); }
    say(`           State: ${d.state}`);
    if (mode === 'rollback') {
      say(''); say('== 2. Rollback');
      if (!d.backup) { c.fail++; say(`   [FAIL]  Backup /home/${this.conn.username}/vm-xml/${name}.xml.bak not found.`); return finish('Nothing was changed.', 1); }
      d.disks = d.disks.map((x) => ({ ...x, bus: x.source.includes('RESTORE') ? 'scsi' : 'virtio', target: x.source.includes('RESTORE') ? x.target : x.target.replace(/^sd/, 'vd') }));
      d.nic = 'virtio';
      c.fixed++; say('   [FIXED] Original definition restored from the backup');
      return finish('Rollback complete.', 0);
    }
    if (d.state === 'shut off') { c.ok++; say('   [OK]    The VM is powered off'); }
    else if (mode === 'apply') {
      c.warn++; say('   [WARN]  The VM is still running. Definition changes only take effect after power off.');
      if (!/--force-off/.test(args)) { c.fail++; say('   [FAIL]  The VM must be powered off before it is changed.'); return finish('Nothing was changed.', 1); }
      await sleep(500, signal); d.state = 'shut off'; c.fixed++; say('   [FIXED] VM powered off (virsh destroy)');
    } else say('           The VM is running; the preview is still safe to run.');
    say(''); say('== 2. Backup');
    c.ok++; say(d.backup ? '   [OK]    Original backup from a previous run is kept' : '   [OK]    Backup of the original definition created');
    say(`           Backup: /home/${this.conn.username}/vm-xml/${name}.xml.bak`);
    say(''); say('== 3. Changes');
    const scsi = d.disks.filter((x) => x.bus === 'scsi');
    if (!scsi.length && d.nic === 'e1000') {
      c.ok++; say('   [OK]    Nothing to change. The disk is already SATA and the NIC already e1000.');
      return finish('The VM is already converted.', 0);
    }
    say('           Lines with < are current, > are after');
    for (const x of scsi) {
      say(`           < <target dev='${x.target}' bus='scsi'/>`); say(`           > <target dev='${x.target}' bus='sata'/>`);
      say("           < <address type='drive' controller='0' bus='0' target='0' unit='0'/>");
    }
    if (d.nic === 'virtio') {
      say("           < <model type='virtio'/>"); say("           > <model type='e1000'/>");
      say("           < <driver name='vhost' queues='4'/>");
    }
    c.ok++; say('   [OK]    Only the SATA disk and e1000 NIC changes');
    if (mode === 'dry-run') return finish('Preview only: nothing was applied.', 0);
    say(''); say('== 4. Apply');
    await sleep(600, signal);
    d.disks = d.disks.map((x) => (x.bus === 'scsi' ? { ...x, bus: 'sata' } : x));
    d.nic = 'e1000'; d.backup = true;
    c.fixed++; say('   [FIXED] VM definition updated (SATA disk, e1000 NIC)');
    say(''); say('== 5. Verify');
    for (const x of d.disks) say(`           <target dev='${x.target}' bus='${x.bus}'/>`);
    say("           <model type='e1000'/>");
    c.ok++; say('   [OK]    SATA disk and e1000 NIC in place, no queues');
    say(''); say('== 6. Start');
    say('           Before starting: power off the source VM or disconnect its NIC on VMware (avoid an IP conflict).');
    if (/--start/.test(args)) { d.state = 'running'; c.fixed++; say('   [FIXED] VM started'); } else say('           The VM was not started.');
    return finish(`Done. Roll back if needed with --rollback. Delete /home/${this.conn.username}/vm-xml/${name}.xml and ${name}.xml.bak once the VM is confirmed working.`, 0);
  }
}

/** Snapshots and CBT in the demo: each sync reports a few hundred MB changed. VMM_MOCK_NO_CBT=1 leaves change ids empty. */
export class MockWarmOps implements WarmOps {
  private cbt = new Set<string>();
  private snaps = new Map<string, { vm: string; name: string; n: number }>();
  private next = 1;
  constructor(private disksOf: (vmId: string) => VmDetail['disks']) {}

  async cbtEnabled(vmId: string) { await sleep(100); return this.cbt.has(vmId); }
  async enableCbt(vmId: string) { await sleep(400); this.cbt.add(vmId); }
  async createSnapshot(vmId: string, name: string) {
    await sleep(500);
    const id = `snapshot-${this.next++}`;
    this.snaps.set(id, { vm: vmId, name, n: this.next });
    return id;
  }
  async snapshotDisks(snapshot: string): Promise<SnapshotDisk[]> {
    await sleep(150);
    const s = this.snaps.get(snapshot);
    if (!s) throw new Error(`Snapshot ${snapshot} not found`);
    return this.disksOf(s.vm).map((d) => ({
      key: d.key, capacityBytes: d.capacityBytes,
      fileName: d.vmdkFile,
      changeId: process.env.VMM_MOCK_NO_CBT === '1' || !this.cbt.has(s.vm) ? '' : `52 aa bb cc dd ee ff 00-${s.n}/${d.key}`,
    }));
  }
  async changedAreas(_vm: string, _snap: string, _key: string, capacityBytes: number) {
    await sleep(200);
    const mb = 1024 * 1024;
    return [{ start: 0, length: 64 * mb }, { start: Math.floor(capacityBytes / 2 / mb) * mb, length: 192 * mb }];
  }
  async removeSnapshot(snapshot: string) { await sleep(400); this.snaps.delete(snapshot); }
  async snapshotsNamed(vmId: string, prefix: string) {
    return [...this.snaps.entries()].filter(([, v]) => v.vm === vmId && v.name.startsWith(prefix)).map(([id, v]) => ({ id, name: v.name }));
  }
  async snapshotCount(vmId: string) { return [...this.snaps.values()].filter((v) => v.vm === vmId).length; }
  /** Tests: how many snapshots are left on any VM. */
  get left() { return this.snaps.size; }
}

/** Local file work of a warm job in the demo: no qemu-img, only small files and progress. */
export const mockWarmIo: WarmIo = {
  async blank(file) { fs.writeFileSync(file, 'mock blank qcow2'); },
  async buildDelta(_dev, _size, areas, out, onBytes, signal) {
    const total = areas.reduce((t, a) => t + a.length, 0);
    await simulate(4, 200, (i) => onBytes((total * i) / 4, total), signal);
    fs.writeFileSync(out, 'mock delta');
    return total;
  },
  async applyLocal() { await sleep(200); },
  async overlay(_base, out) { fs.writeFileSync(out, 'mock overlay'); },
};

export class MockSource implements SourceApi {
  private power: Map<string, VmSummary['powerState']>;
  private vms: VmDetail[];
  private ops: MockWorkerOps;
  private guestOps: MockGuestOps;
  readonly warmOps: MockWarmOps;

  constructor(public readonly conn: SourceConnection) {
    this.vms = (conn.kind === 'esxi' ? ESXI_VMS : VMS).map((v) => ({ ...v, sourceId: conn.id, esxiHost: conn.kind === 'esxi' ? conn.host : v.esxiHost }));
    this.power = new Map(this.vms.map((v) => [v.id, v.powerState]));
    this.ops = new MockWorkerOps(conn.kind === 'vcenter');
    if (conn.kind === 'vcenter') this.ops.addOrphan();
    this.warmOps = new MockWarmOps((id) => this.vms.find((v) => v.id === id)?.disks ?? []);
    this.guestOps = new MockGuestOps((id) => this.power.get(id)!, (id) => /WIN/i.test(this.vms.find((v) => v.id === id)?.guestOS ?? ''), {
      hasMedia: (id) => !!this.vms.find((v) => v.id === id)?.cdroms?.some((c) => c.media !== 'none'),
      eject: (id, key) => {
        const c = this.vms.find((v) => v.id === id)?.cdroms?.find((x) => x.key === key);
        if (c) Object.assign(c, { media: 'none', iso: undefined, connected: false });
      },
    }, (id) => /SLES_11|SLES_10|RHEL_[56]|CENTOS_[56]/i.test(this.vms.find((v) => v.id === id)?.guestOS ?? ''), (id) => this.vms.find((v) => v.id === id)?.name ?? id);
  }

  async test() {
    await sleep(300);
    return this.conn.kind === 'esxi' ? 'Login OK (demo). VMware ESXi 8.0.3' : 'Login OK (demo). Datacenter: DC-CIBITUNG';
  }

  async listVms(): Promise<VmSummary[]> {
    await sleep(200);
    return this.vms.map(({ id, sourceId, name, cpu, memoryMiB, datacenter, esxiHost }) => ({ id, sourceId, name, cpu, memoryMiB, datacenter, esxiHost, powerState: this.power.get(id)! }));
  }

  async getVm(id: string): Promise<VmDetail> {
    await sleep(150);
    const v = this.vms.find((x) => x.id === id);
    if (!v) throw new Error(`VM ${id} not found`);
    return structuredClone({ ...v, powerState: this.power.get(id)! });
  }

  async listDatastores(): Promise<VcDatastore[]> {
    await sleep(150);
    if (this.conn.kind === 'esxi') return [{ id: 'ds-1', name: 'datastore1', type: 'VMFS', capacityBytes: 1800 * GiB, freeBytes: 900 * GiB }];
    return [
      { id: 'datastore-11', name: 'DS-PROD-01', type: 'VMFS', capacityBytes: 8192 * GiB, freeBytes: 3100 * GiB },
      { id: 'datastore-12', name: 'NFS-DS01', type: 'NFS', capacityBytes: 4096 * GiB, freeBytes: 2500 * GiB },
      { id: 'datastore-14', name: 'LOCAL-ESX02', type: 'VMFS', capacityBytes: 900 * GiB, freeBytes: 400 * GiB },
      { id: 'datastore-13', name: 'vsanDatastore', type: 'VSAN', capacityBytes: 20480 * GiB, freeBytes: 9000 * GiB },
    ];
  }

  async getPowerState(id: string) { return this.power.get(id)!; }
  async shutdownGuest(id: string) { await sleep(1500); this.power.set(id, 'POWERED_OFF'); }
  async powerOff(id: string) { await sleep(500); this.power.set(id, 'POWERED_OFF'); }
  async powerOn(id: string) { await sleep(800); this.power.set(id, 'POWERED_ON'); }

  fileAccess(dc: string, ds: string, path: string): FileAccess {
    return { url: folderUrl(this.conn.host, dc, ds, path), username: this.conn.username, password: '', allowSelfSigned: true, host: this.conn.host };
  }

  async probeRange() { await sleep(100); return { ok: true, size: 40 * GiB }; }

  workerOps() { return this.ops; }
  guest() { return this.guestOps; }
  warm() { return this.warmOps; }

  async downloadFile(_dc: string, _ds: string, path: string, dest: string, onProgress: ProgressFn, signal: AbortSignal) {
    if (path.endsWith('.vmdk') && !path.endsWith('-flat.vmdk')) {
      const v = this.vms.flatMap((x) => x.disks).find((d) => d.path === path);
      const sectors = Math.round((v?.capacityBytes ?? 10 * GiB) / 512);
      const flat = path.split('/').pop()!.replace(/\.vmdk$/, '-flat.vmdk');
      fs.writeFileSync(dest, `# Disk DescriptorFile\nversion=1\ncreateType="vmfs"\n\n# Extent description\nRW ${sectors} VMFS "${flat}"\n`);
      return fs.statSync(dest).size;
    }
    const total = 40 * GiB;
    await simulate(10, 400, (i) => onProgress((total * i) / 10, total), signal);
    fs.writeFileSync(dest, 'mock flat extent');
    return total;
  }
}

export class MockConverter implements Converter {
  async check() { return 'qemu-img (mock)'; }
  async toQcow2(_src: string, dst: string, onProgress: (pct: number) => void, signal: AbortSignal) {
    await simulate(10, 300, (i) => onProgress(i * 10), signal);
    fs.writeFileSync(dst, 'mock qcow2');
  }
  async fromHttp(_fa: FileAccess, dst: string, onProgress: (pct: number) => void, signal: AbortSignal) {
    await simulate(12, 350, (i) => onProgress((i / 12) * 100), signal);
    fs.writeFileSync(dst, 'mock qcow2');
  }
  async info() { return { virtualSize: 40 * GiB, actualSize: 18 * GiB, format: 'qcow2' }; }
}

export class MockVme implements VmeApi {
  private nextId: number;
  /** firstId: a second demo VME numbers its instances elsewhere, so ids never clash between Managers. */
  constructor(firstId = 500) { this.nextId = firstId; }
  private instances = new Map<number, number>();
  private stopped = new Set<number>();
  private images = new Map<number, { id: number; name: string; sizeBytes: number; createdAt: string }>();

  async test() { await sleep(300); return 'Login OK as admin (mock)'; }

  async targetOptions(): Promise<VmeTargetOptions> {
    await sleep(200);
    return {
      clouds: [{ id: 1, name: 'HVM-CLUSTER-CBT', extra: { type: 'HPE VM' } }, { id: 2, name: 'vCenter-Legacy', extra: { type: 'VMware vCenter' } }],
      groups: [{ id: 1, name: 'MIR-PROD' }, { id: 2, name: 'MIR-DEV' }],
      instanceTypes: [
        { id: 10, name: 'HPE VM', code: 'mvm', layouts: [{ id: 101, name: 'HPE VM (Single)', provisionTypeCode: 'mvm' }] },
        { id: 11, name: 'VMware', code: 'vmware', layouts: [{ id: 111, name: 'VMware VM', provisionTypeCode: 'vmware' }] },
      ],
    };
  }

  async cloudOptions(_cloudId: number, layoutId?: number): Promise<VmeCloudOptions> {
    await sleep(200);
    return {
      networks: [{ id: 21, name: 'HVM-VLAN110-APP' }, { id: 22, name: 'HVM-VLAN120-DB' }, { id: 23, name: 'HVM-VLAN130-MGMT' }],
      datastores: [{ id: 31, name: 'GFS2-PROD-01', extra: { freeBytes: 4096 * GiB } }, { id: 32, name: 'GFS2-PROD-02', extra: { freeBytes: 2048 * GiB } }],
      plans: layoutId === 101 ? [
        { id: 40, name: 'Custom HVM', extra: { cores: 1, memoryBytes: GiB, customCores: true, customMemory: true } },
        { id: 41, name: '2 vCPU / 4 GB', extra: { cores: 2, memoryBytes: 4 * GiB } },
        { id: 42, name: '4 vCPU / 8 GB', extra: { cores: 4, memoryBytes: 8 * GiB } },
        { id: 43, name: '8 vCPU / 16 GB', extra: { cores: 8, memoryBytes: 16 * GiB } },
      ] : [],
    };
  }

  async debugCloud(cloudId: number) { return { [`/api/zones/${cloudId}`]: { zone: { id: cloudId, name: 'HVM-CLUSTER-CBT' } } }; }

  async createVirtualImage(name: string) {
    await sleep(300);
    const id = this.nextId++;
    this.images.set(id, { id, name, sizeBytes: 18 * GiB, createdAt: new Date().toISOString() });
    return id;
  }

  private stored = new Set<number>();
  async uploadVirtualImage(id: number, _file: string, onProgress: ProgressFn, signal: AbortSignal) {
    const total = 18 * GiB;
    await simulate(10, 350, (i) => onProgress((total * i) / 10, total), signal);
    // Like a large image: VME keeps the request open while it stores the file, but the image turns Active first.
    setTimeout(() => this.stored.add(id), 1500);
    if (/FILE9T/i.test(this.images.get(id)?.name ?? '')) await sleep(60_000, signal);
  }

  async getVirtualImage(id: number) { await sleep(100); return { status: this.stored.has(id) ? 'Active' : 'Saving' }; }

  async deleteVirtualImage(id: number) { await sleep(100); this.images.delete(id); }

  async listVirtualImages(phrase: string) { await sleep(150); return [...this.images.values()].filter((i) => i.name.includes(phrase)); }

  private names = new Map<number, string>();
  private osOf = new Map<number, 'windows' | 'linux'>();

  async stopInstance(id: number) {
    await sleep(600);
    this.stopped.add(id);
    const d = mockDomains.get(this.names.get(id) ?? '');
    if (d) d.state = 'shut off';
  }

  async startInstance(id: number) {
    await sleep(600);
    // Tests: VME whose status still says running for a domain powered off with virsh, so its start does nothing (lab).
    if (fs.existsSync(path.join(config.dataDir, 'mock-vme-stale'))) { this.stopped.delete(id); return; }
    this.stopped.delete(id);
    // Demo of the network check: after the stop, the network counts as fixed in VME Manager.
    const want = this.wantNets.get(id);
    if (want) this.nets.set(id, want);
    const d = mockDomains.get(this.names.get(id) ?? '');
    if (d) d.state = 'running';
    // Tests only: VME writing its own definition again on start, as seen in the lab.
    if (d && process.env.VMM_MOCK_VME_REDEFINE === '1') {
      d.disks = d.disks.map((x) => ({ ...x, bus: 'virtio', target: x.target.replace(/^sd/, 'vd') }));
      d.nic = 'virtio';
    }
  }

  private failedOnce = new Set<string>();
  private nets = new Map<number, Array<{ id: number; name?: string }>>();
  private wantNets = new Map<number, Array<{ id: number; name?: string }>>();
  async provision(req: ProvisionRequest) {
    await sleep(500);
    // Demo of Resume: the first provisioning of the 9 TB VM fails like a VME API hiccup.
    if (/FILE9T/i.test(req.name) && !this.failedOnce.has(req.name)) {
      this.failedOnce.add(req.name);
      throw new Error('VME API 500: Internal Server Error (demo failure, click Resume)');
    }
    const id = this.nextId++;
    this.instances.set(id, 0);
    this.names.set(id, req.name);
    this.osOf.set(id, /windows/i.test(`${req.vm.guestOS} ${req.vm.guestFullName ?? ''}`) ? 'windows' : 'linux');
    const netName: Record<number, string> = { 21: 'HVM-VLAN110-APP', 22: 'HVM-VLAN120-DB', 23: 'HVM-VLAN130-MGMT' };
    const want = req.vm.nics.map((n) => Number(req.target.networkMap[n.networkId])).map((n) => ({ id: n, name: netName[n] }));
    this.wantNets.set(id, want);
    // Demo: VME puts MIR-WEB01 on the management network instead of the chosen one.
    this.nets.set(id, /WEB01/i.test(req.name) ? want.map(() => ({ id: 23, name: netName[23] })) : want);
    const dom = mockDomain(req.name, id + 1, [req.rootSizeGB, ...(req.dataVolumes ?? []).map((v) => v.sizeGB)], 'virtio', 'running');
    const body = buildProvisionPayload(req);
    if (body.volumes.every((v) => 'controllerMountPoint' in v)) dom.disks = dom.disks.map((x) => ({ ...x, bus: 'sata', target: x.target.replace(/^vd/, 'sd') }));
    if (body.networkInterfaces.length && body.networkInterfaces.every((n) => 'networkInterfaceTypeId' in n)) dom.nic = 'e1000';
    mockDomains.set(req.name, dom);
    return { id, name: req.name };
  }

  // Agent page demo: a few VMs that exist in VME, plus every instance created by a demo job (server id = instance id + 1000).
  private servers = new Map<number, VmeServer>([
    [801, { id: 801, name: 'MIR-APP01', os: 'windows', osName: 'windows server 2019', ips: ['10.20.40.11'], powerState: 'on', status: 'provisioned', agentInstalled: false, guestAgent: 'connected', host: 'hvm01', cloud: 'VME DC' }],
    [802, { id: 802, name: 'MIR-DB01', os: 'linux', osName: 'rocky 9', ips: ['10.20.40.12'], powerState: 'on', status: 'provisioned', agentInstalled: false, guestAgent: 'connected', host: 'hvm01', cloud: 'VME DC' }],
    [803, { id: 803, name: 'RA-Win2025', os: 'windows', osName: 'windows server 2025', ips: [], powerState: 'on', status: 'provisioned', agentInstalled: false, guestAgent: 'disconnected', host: 'hvm01', cloud: 'VME DC' }],
    [804, { id: 804, name: 'MIR-WEB02', os: 'linux', osName: 'ubuntu 22.04', ips: ['10.20.40.14'], powerState: 'on', status: 'provisioned', agentInstalled: true, agentVersion: '5.4.2', guestAgent: 'connected', host: 'hvm02', cloud: 'VME DC' }],
    [805, { id: 805, name: 'MIR-LEGACY08', os: 'windows', osName: 'windows server 2008 r2', ips: ['10.20.40.15'], powerState: 'on', status: 'provisioned', agentInstalled: false, guestAgent: 'disconnected', host: 'hvm01', cloud: 'VME DC' }],
    [806, { id: 806, name: 'MIR-FILE02', os: 'windows', osName: 'windows server 2016', ips: ['10.20.40.19'], powerState: 'on', status: 'provisioned', agentInstalled: false, guestAgent: 'connected', host: 'hvm01', cloud: 'VME DC' }],
    [807, { id: 807, name: 'MIR-TEST03', os: 'linux', osName: 'debian 12', ips: ['10.20.40.20'], powerState: 'off', status: 'stopped', agentInstalled: false, host: 'hvm02', cloud: 'VME DC' }],
  ]);

  private serverFor(id: number): VmeServer | undefined {
    const known = this.servers.get(id);
    if (known) return known;
    const inst = id - 1000;
    const name = this.names.get(inst);
    if (!name) return undefined;
    const s: VmeServer = { id, name, os: this.osOf.get(inst) ?? 'linux', ips: ['10.20.40.' + (inst % 250)], powerState: this.stopped.has(inst) ? 'off' : 'on', status: 'provisioned', agentInstalled: false, instanceId: inst, guestAgent: 'connected', host: 'hvm01', cloud: 'VME DC' };
    this.servers.set(id, s);
    return s;
  }

  async listServers() {
    await sleep(300);
    for (const id of this.names.keys()) this.serverFor(id + 1000);
    return [...this.servers.values()].map((s) => ({ ...s }));
  }

  async getServer(id: number) {
    await sleep(150);
    const s = this.serverFor(id);
    if (!s) throw new Error(`VME API 404: server ${id} not found`);
    return { ...s, apiKey: 'demo-api-key-0000' };
  }

  async serverOfInstance(instanceId: number) { await sleep(100); return this.names.has(instanceId) ? instanceId + 1000 : undefined; }
  async setServerLogin() { await sleep(200); }
  async requestAgentInstall(id: number) { await sleep(300); throw new Error(`VME API 500: WinRMAuthorizationError on server ${id} (demo)`); }
  async applianceUrl() { return 'https://vme-manager.demo.local'; }
  /** Demo values only: there is no Manager to read a certificate from. */
  async managerKeys() { return { sha1: '0F'.repeat(20), spkiSha256: Buffer.alloc(32, 7).toString('base64') }; }
  /** Called by the demo install: the agent registers with VME. */
  markAgent(id: number) { const s = this.serverFor(id); if (s) { s.agentInstalled = true; s.agentVersion = '5.4.2'; } }

  // VME as a source: the demo servers above are instances too (instance id = server id + 8000), each with a domain.
  private demoReady = false;
  private demoInstances() {
    if (this.demoReady) return;
    this.demoReady = true;
    for (const s of [...this.servers.values()].filter((x) => x.id < 1000)) {
      const id = s.id + 8000;
      s.instanceId = id;
      this.names.set(id, s.name);
      this.osOf.set(id, s.os === 'windows' ? 'windows' : 'linux');
      if (s.powerState === 'off') this.stopped.add(id);
      if (!mockDomains.has(s.name)) mockDomains.set(s.name, mockDomain(s.name, s.id, /DB01/.test(s.name) ? [40, 100] : [40], 'virtio', s.powerState === 'off' ? 'shut off' : 'running'));
    }
  }

  private infoOf(id: number): VmeInstanceInfo {
    const name = this.names.get(id)!;
    const d = mockDomains.get(name);
    const srv = [...this.servers.values()].find((x) => x.instanceId === id) ?? this.serverFor(id + 1000);
    const running = !this.stopped.has(id) && d?.state !== 'shut off';
    return {
      id, name, status: running ? 'running' : 'stopped', cores: /DB01|LEGACY/.test(name) ? 4 : 2, memoryMiB: /DB01/.test(name) ? 16384 : 8192,
      os: this.osOf.get(id) ?? 'linux', osName: srv?.osName ?? (this.osOf.get(id) === 'windows' ? 'windows server 2019' : 'rocky 9'), host: srv?.host ?? 'hvm01', serverId: srv?.id,
      networks: [{ id: 21, name: 'HVM-VLAN110-APP' }],
      volumes: (d?.disks ?? []).map((x, i) => ({ name: i === 0 ? 'root' : `data-${i}`, sizeBytes: x.virtualSize, root: i === 0 })),
    };
  }

  async listInstances() {
    await sleep(300);
    this.demoInstances();
    return [...this.names.keys()].map((id) => this.infoOf(id));
  }

  async getInstanceInfo(id: number) {
    await sleep(150);
    this.demoInstances();
    if (!this.names.has(id)) throw new Error(`VME API 404: instance ${id} not found`);
    return this.infoOf(id);
  }

  async findInstancesByName(name: string) {
    await sleep(100);
    this.demoInstances();
    return [...this.names.entries()].filter(([, n]) => n.toLowerCase() === name.toLowerCase()).map(([id, n]) => ({ id, name: n, status: this.infoOf(id).status }));
  }

  async legacyDevices(_cloudId: number, _layoutId: number) {
    await sleep(100);
    // Tests only: a VME build whose API offers neither, so the job falls back to the virsh switch.
    if (process.env.VMM_MOCK_NO_API_DEVICES === '1') return { notes: ['provision type kvm offers no SATA controller', 'no e1000 NIC type offered'] };
    return { sataControllerTypeId: 6, nicTypeId: 4, notes: ['disk controller "SATA" (type 6) of provision type kvm', 'NIC type "E1000" (type 4)'] };
  }

  async deviceRecord(instanceId: number) {
    await sleep(100);
    const d = mockDomains.get(this.names.get(instanceId) ?? '');
    if (!d) return ['VME did not return the server behind the instance.'];
    return [
      ...d.disks.map((x, i) => `volume ${i === 0 ? 'root' : `data-${i}`}: controllerMountPoint=${x.bus === 'sata' ? '1:0:3:' : '2:0:1:'}${i}, type=${x.bus}`),
      `interface 1: type={"code":"${d.nic}"}`,
    ];
  }

  async getInstance(id: number) {
    const n = (this.instances.get(id) ?? 0) + 1;
    this.instances.set(id, n);
    // Test hook: one lost API call while the job waits, with the text VME Manager gave in the lab.
    if (n === 2 && process.env.VMM_MOCK_VME_TIMEOUT === '1') throw new Error('Could not connect to 10.12.130.169: Connect Timeout Error (attempted address: 10.12.130.169:443, timeout: 15000ms)');
    const d = mockDomains.get(this.names.get(id) ?? '');
    const networks = n > 1 ? this.nets.get(id) ?? [] : [];
    if (fs.existsSync(path.join(config.dataDir, 'mock-vme-stale')) && !this.stopped.has(id)) return { status: 'running', ips: [], networks };
    if (this.stopped.has(id) || d?.state === 'shut off') return { status: 'stopped', ips: [], networks };
    // Seen on VME 8.x: the guest runs while the instance stays in "Provisioning - Finalizing".
    if (/ADSYNC|FILE9T/i.test(this.names.get(id) ?? '')) return { status: 'provisioning', ips: n > 4 ? ['10.20.40.' + (id % 250)] : [], networks };
    return n < 3 ? { status: 'provisioning', ips: [], networks } : { status: 'running', ips: ['10.20.40.' + (id % 250)], networks };
  }
}
