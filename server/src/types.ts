// Shared domain types. The web app keeps a copy of the API-facing ones in web/src/types.ts.

// 'vme': a saved VME Manager read as a source (VME to VME, cold). Its id is "vme:<VME connection id>" and it is never stored as a source.
export type SourceKind = 'vcenter' | 'esxi' | 'vme';

/** A VMware endpoint VMs are migrated from: a vCenter, or a standalone/managed ESXi host. */
export interface SourceConnection {
  id: string;
  kind: SourceKind;
  host: string;           // vcenter.example.local / 10.1.1.21 (no scheme)
  username: string;
  password: string;       // stored encrypted at rest
  allowSelfSigned: boolean;
  // ESXi only: the name vCenter shows for this host, when it differs from `host`.
  // Lets a vCenter job read disks straight from this host.
  hostAlias?: string;
}

export type VCenterConnection = Omit<SourceConnection, 'id' | 'kind'>;

export interface VmeConnection {
  id?: string;            // set by the store; the first VME saved before 0.9.15 becomes "vme"
  name?: string;          // label in the UI, e.g. "VME DC"
  url: string;            // https://vme-manager.example.local
  authMode: 'token' | 'password';
  token?: string;         // API access token from VME Manager (User Settings > API Access)
  username?: string;
  password?: string;
  allowSelfSigned: boolean;
}

export interface VmDisk {
  key: string;
  label: string;
  capacityBytes: number;
  vmdkFile: string;       // "[datastore1] web01/web01.vmdk"
  datastore: string;      // datastore1
  path: string;           // web01/web01.vmdk
  isSnapshotDelta: boolean;
  sharing?: 'none' | 'multiwriter';                        // backing.sharing (vSphere 6.0+)
  sharedBus?: 'noSharing' | 'virtualSharing' | 'physicalSharing'; // SCSI controller the disk sits on
}

/** IPv4 settings of one guest NIC as VMware Tools reports them (guest.net and guest.ipStack). */
export interface GuestNic {
  mac: string;
  dhcp?: boolean;                                   // undefined: Tools did not say
  ipv4: Array<{ address: string; prefix: number }>;
  gateway?: string;
  dns: string[];
  dnsSuffix?: string;
}

export interface VmNic {
  key: string;
  label: string;
  mac: string;
  networkId: string;      // vCenter network moref, e.g. network-12 / dvportgroup-34
  networkName: string;
}

export interface VmCdrom {
  key: string;
  label: string;
  media: 'iso' | 'host' | 'none'; // none: client device or empty drive
  iso?: string;                    // "[datastore] path/file.iso", kept in the job log for re-mounting
  connected: boolean;
}

export interface VmSummary {
  id: string;             // vm-123 (vCenter) or 12 (ESXi)
  sourceId: string;
  name: string;
  powerState: 'POWERED_ON' | 'POWERED_OFF' | 'SUSPENDED';
  cpu: number;
  memoryMiB: number;
  datacenter: string;     // datacenter display name (needed for /folder downloads)
  esxiHost?: string;      // host the VM is registered on
}

export interface VmDetail extends VmSummary {
  guestOS: string;        // vCenter guest_OS enum, e.g. WINDOWS_9_SERVER_64
  guestFullName?: string; // from guest identity (needs VMware Tools)
  ipAddress?: string;
  hostName?: string;
  firmware: 'BIOS' | 'EFI';
  disks: VmDisk[];
  nics: VmNic[];
  cdroms?: VmCdrom[];
  committedBytes?: number; // space the VM's files use on their datastores (summary.storage.committed)
  guestNet?: GuestNic[];   // static or DHCP settings per NIC, read while the VM runs with VMware Tools
}

export interface VmeOption { id: number | string; name: string; extra?: Record<string, unknown> }

export interface VmeTargetOptions {
  clouds: VmeOption[];
  groups: VmeOption[];
  instanceTypes: Array<VmeOption & { code: string; layouts: Array<VmeOption & { provisionTypeCode?: string }> }>;
}

export interface VmeCloudOptions {
  networks: VmeOption[];
  datastores: VmeOption[];
  plans: VmeOption[];
}

/**
 * How the new instance gets its vCPU/RAM.
 *  source: copy from the VMware VM (like a Veeam restore)
 *  custom: one vCPU/RAM value for every VM in the batch
 *  plan:   use a VME service plan as-is
 * source/custom need a plan with custom cores/memory enabled; without one the
 * closest plan that is at least as large is used instead.
 */
export interface SizingSpec {
  mode: 'source' | 'custom' | 'plan';
  cores?: number;
  memoryGiB?: number;
}

export interface ResolvedSizing {
  planId: number;
  planName: string;
  cores?: number;        // set when the plan is overridden through servicePlanOptions
  memoryMiB?: number;
  note: string;
}

export interface TargetSpec {
  cloudId: number;
  groupId: number;
  instanceTypeCode: string;
  layoutId: number;
  planId: number;            // 0 = pick automatically (source/custom sizing)
  sizing: SizingSpec;
  datastoreId: number | 'auto';
  vmeId?: string;            // VME Manager the instance is created in; missing on jobs before 0.9.15 = the first saved VME
  // vCenter networkId -> VME network id
  networkMap: Record<string, number | string>;
  // Name of the config key that carries the virtual image id in POST /api/instances.
  // Varies by layout/provision type; see README "Verifikasi payload provisioning".
  imageConfigKey: string;
}

/**
 * How the disk gets from VMware to the worker.
 *  hotadd: the source VMDK is attached to the worker VM (non-persistent) and read as a local disk
 *  stream: read over HTTPS with nbdkit and converted on the fly, no raw copy on disk
 *  export: the flat VMDK is downloaded to the work folder first, then converted
 *  auto:   best available, in that order (a datastore set to "mount" is always read in place)
 */
export type TransferMode = 'auto' | 'hotadd' | 'stream' | 'export';
// 'file': an imported OVA, OVF or VMDK, read in place from the import library.
// 'ssh': a VME instance's disks copied from its HVM node over SSH (VME as a source).
export type ResolvedTransfer = 'hotadd' | 'stream' | 'export' | 'mount' | 'file' | 'ssh';

/** Where the qcow2 (and the raw copy for export) is written. */
export type WorkTarget = 'auto' | 'folder' | 'tempdisk';

export interface JobOptions {
  allowShutdown: boolean;     // guest shutdown of a running source VM is allowed
  allowHardStop: boolean;     // power off if graceful shutdown times out
  ejectCdrom?: boolean;       // remove ISO/host media from the source VM's CD-ROM before shutdown
  shutdownTimeoutSec: number;
  keepWorkFiles: boolean;     // keep downloaded vmdk + qcow2 after success
  dryRun: boolean;            // run preflight only, touch nothing
  nameSuffix: string;         // appended to the VM name for the new instance, may be ''
  namePrefix?: string;        // put in front of the name; letters, digits and - only (naming.ts)
  instanceName?: string;      // per VM: the name typed in the wizard instead of the VM name
  instanceNames?: Record<string, string>; // wizard only, by VM id; split into instanceName per job
  transfer?: TransferMode;    // missing on jobs created before 0.3: treated as 'auto'
  workTarget?: WorkTarget;
  directHost?: boolean;       // read from the ESXi host itself when its credentials are saved
  compress?: Compression;     // qcow2 compression; missing = off
  precheckMode?: PrecheckMode;
  precheckFix?: boolean;      // apply the kit's fixes, reboot once on VMware, check again
  precheckFixKeys?: string[]; // which kit fixes may run (fixkeys.ts); absent = all
  guestAccountWindows?: string;
  guestAccountLinux?: string;
  powerAfter?: 'on' | 'off';  // 'off': stop the instance once provisioning reports running
  offlineFix?: boolean;       // Windows: inject VirtIO drivers into the converted disk with virt-v2v (default on)
  slesConvert?: boolean;      // SLES 11: switch the instance to SATA disks and an e1000 NIC on the HVM host (default on)
  disksPrep?: boolean;        // multi-disk VMs: run the kit's vme-disks script (before phase) during precheck (default on)
  legacyPrep?: boolean;       // Linux VMs: run vme-linux-legacy.sh (before phase) during precheck and apply its fixes (default on)
  keepStaticIp?: boolean;     // put the source VM's static IPv4 settings back on the new NIC (default on)
  windowsLegacy?: 'auto' | 'on' | 'off'; // SATA disks + e1000 NIC instead of VirtIO; auto = Windows older than Server 2012
  pauseEntraSync?: boolean;   // Entra Connect server: pause the sync scheduler before the shutdown (default on)
  vmeAgent?: 'auto' | 'script' | 'off'; // VME agent after provisioning: install from the worker, only prepare the script, or nothing (missing = off)
  warm?: boolean;             // warm migration: copy while the source runs, sync the changes, cut over on request (VMware sources, HotAdd)
  syncMinutes?: number;       // warm: minutes between two syncs (default 60)
}

/** Choices for the time between two warm syncs, in minutes. */
export const SYNC_MINUTES = [15, 30, 60, 120, 240] as const;
export const DEFAULT_SYNC_MINUTES = 60;

/** Limits the engine works with; editable on the Worker page. */
export interface EngineSettings {
  stallMinutes: number;           // fail a wait when nothing changed for this long
  provisionBaseMinutes: number;   // upper bound for provisioning: base ...
  provisionPer100GBMinutes: number; // ... plus this per 100 GB of OS disk
  hostRunningGraceMinutes: number;  // VME still provisioning while the domain runs on the host: continue after this
  dataCopyHours: number;          // limit for writing one data disk on the HVM host
  datastoreFloorPercent: number;  // the temp disk must leave at least this much of its datastore free
  datastoreStopPercent: number;   // stop the convert when free space drops below this
  keepTempDiskOnFailure: boolean; // keep the converted files on a failed job so it can resume
}

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = {
  stallMinutes: 30, provisionBaseMinutes: 30, provisionPer100GBMinutes: 10, hostRunningGraceMinutes: 5,
  dataCopyHours: 48, datastoreFloorPercent: 10, datastoreStopPercent: 5, keepTempDiskOnFailure: true,
};

export type Compression = 'off' | 'zlib' | 'zstd';

/**
 * Guest precheck with the VME migration kit, run through VMware Tools.
 *  required: a FAIL (or a precheck that cannot run) stops the job before shutdown
 *  warn:     results are logged, the job continues
 *  skip:     not run
 */
export type PrecheckMode = 'required' | 'warn' | 'skip';

/** Guest OS login used for the precheck. Password stored encrypted. */
/**
 * A VME (HVM) cluster node reached over SSH. Used to write data disks into the volumes VME created
 * and to switch old guests (SLES 11) to SATA disks and an e1000 NIC.
 */
export interface HvmHost {
  id: string;
  host: string;               // IP or name of the HVM node
  port: number;
  username: string;           // root, or a user with sudo
  password: string;           // stored encrypted at rest
  vmeId?: string;             // VME Manager whose cluster this node belongs to; missing = the first saved VME
}

/** Result of the last Test (or Test and save) of a connection, kept so the Connections page can show it later. */
export interface ConnTest { at: string; ok: boolean; message: string }

/** SSH host keys pinned on first use, keyed by "host:port". */
export type KnownHosts = Record<string, { fingerprint: string; firstSeen: string }>;

export interface GuestAccount {
  id: string;
  name: string;
  os: 'windows' | 'linux';
  username: string;
  password: string;
}

export interface GuestPrecheckResult {
  status: 'pass' | 'warn' | 'fail';
  counts: { ok: number; fixed: number; warn: number; fail: number };
  lines: string[];            // [FAIL] / [WARN] / [FIXED] / [FIX] lines, for the job log
  output: string;             // raw output, trimmed
  script: string;
  fixed?: boolean;            // fixes were applied in this job
  fixable?: Array<{ key: string; text: string }>; // [FIX] items the kit offered in check mode
}

export type StepId = 'preflight' | 'precheck' | 'shutdown' | 'download' | 'convert' | 'upload' | 'provision' | 'sync' | 'hvm' | 'agent' | 'cleanup';
export type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'warning';
/** 'syncing': a warm job between two syncs, waiting for the next one or for the cutover. It holds no job slot. */
export type JobStatus = 'queued' | 'running' | 'syncing' | 'done' | 'failed' | 'cancelled';

/** A job that still owns its source VM, its instance or its files: not to be deleted, nor its connections removed. */
export const jobActive = (j: Pick<MigrationJob, 'status'>) => j.status === 'running' || j.status === 'queued' || j.status === 'syncing';

/** One copy of a warm job: the base copy, a sync while the source runs, or the final sync after its shutdown. */
export interface WarmRound { at: string; kind: 'base' | 'delta' | 'final'; bytes: number; seconds: number }

export interface WarmState {
  phase: 'base' | 'syncing' | 'cutover' | 'done';
  /** CBT change id per source disk key after the last copy that reached the HVM node. */
  changeIds?: Record<string, string>;
  /** Instance volume per source disk, on the HVM node. */
  volumes?: Array<{ index: number; file: string; format: string }>;
  /** Local qcow2 of the system disk, kept equal to the instance's root volume for the cutover fixes. */
  base?: string;
  rounds: WarmRound[];
  nextSyncAt?: string;
  busy?: boolean;
  lastError?: string;
  failures?: number;
  cutoverAt?: string;
  /** The server stopped during this job's cutover: its snapshots are removed at the next start. */
  cleanup?: boolean;
}

export interface JobStep {
  id: StepId;
  status: StepStatus;
  progress?: number;          // 0..100
  detail?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface LogLine { t: string; level: 'info' | 'warn' | 'error'; msg: string }

export interface MigrationJob {
  id: string;
  sourceId?: string;          // missing on jobs created before 0.3: the original vCenter
  vmId: string;
  vmName: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  status: JobStatus;
  target: TargetSpec;
  options: JobOptions;
  steps: JobStep[];
  log: LogLine[];
  snapshot?: VmDetail;        // source VM as seen at preflight, used for the report
  sizing?: ResolvedSizing;    // plan + vCPU/RAM decided at preflight
  result?: {
    virtualImageId?: number;
    instanceId?: number;
    instanceName?: string;
    instanceStatus?: string;
    instanceIps?: string[];
    sourcePoweredOff?: boolean;
    transfer?: ResolvedTransfer;
    workTarget?: 'folder' | 'tempdisk';
    readFrom?: string;        // host the disk was read from
    precheck?: GuestPrecheckResult;
    powerAfter?: 'on' | 'off';
    offlineFix?: { status: 'ok' | 'fixed' | 'fail'; method?: 'virt-v2v'; changes: string[]; warnings: string[]; ready?: string[]; error?: string; virtio?: string };
    disksPrep?: GuestPrecheckResult;  // vme-disks before phase, multi-disk VMs
    kit?: { kit: string; virtio: string }; // kit and virtio-win versions active when the job ran
    legacyPrep?: GuestPrecheckResult; // vme-linux-legacy before phase, Linux VMs
    hvmHost?: string;                 // HVM node the instance was found on
    sourceHost?: string;              // VME source: HVM node the source instance's disks were read from
    domain?: string;                  // libvirt domain name on that node
    dataDisks?: Array<{ index: number; sizeBytes: number; target?: string; file?: string; written?: boolean }>;
    slesConverted?: boolean;
    /** SATA controller and e1000 NIC set through the VME API when the instance was created (0.9.16). */
    apiDevices?: { sata: boolean; nic: boolean };
    legacyBus?: boolean;              // Windows legacy mode: SATA disks and e1000 NIC
    hostDone?: boolean;               // data disks and bus switch finished on the HVM host
    networkHeld?: boolean;            // instance stopped because VME put a NIC on another network than chosen
    network?: GuestNic[];             // static settings captured before the shutdown
    networkApplied?: string;          // what was done with them on the converted disk
    roles?: { dc?: boolean; dns?: boolean; adsync?: boolean; cluster?: boolean };
    entraPaused?: boolean;
    sourceNicsDisconnected?: boolean;
    resumable?: boolean;              // converted files kept after a failure
    leftoverDisks?: string[];         // disks still attached to the worker when the job ended
    estimate?: { seconds: number; basis: string };
    agent?: { serverId?: number; status: 'installed' | 'failed' | 'script' | 'skipped'; reason?: string; host?: string };
    warm?: WarmState;
  };
  error?: string;
}

export interface PrecheckResult {
  status: 'pass' | 'fail' | 'warn' | 'not-integrated';
  detail: string;
}

/** How the worker reads disks that live on one vCenter datastore. */
export interface DatastoreAccess {
  datastore: string;          // vCenter datastore name, e.g. NFS-DS01
  mode: 'vcenter' | 'mount';  // vcenter = HTTPS download through /folder; mount = read files from mountPath
  mountPath: string;          // where the datastore root is mounted on the worker, e.g. /mnt/nfs-ds01
  nfsSource?: string;         // server:/export, used by the "Mount" button
  mountOptions?: string;      // default "ro,vers=3,nolock"
}

export interface VcDatastore {
  id: string;
  name: string;
  type: string;               // VMFS, NFS, NFS41, VSAN, VVOL
  capacityBytes?: number;
  freeBytes?: number;
}

/**
 * A disk the tool attached to the worker VM. Persisted so it can be detached
 * after a crash: a source disk left attached blocks powering the source VM on.
 */
export interface DiskLease {
  id: string;
  jobId: string;
  kind: 'hotadd' | 'tempdisk';
  sourceId: string;
  workerMoref: string;
  deviceKey: number;
  fileName: string;           // "[ds] folder/file.vmdk"
  linuxDev?: string;          // sdb
  scsiAddr?: string;          // H:C:T:L where the disk shows up in Linux; used to drop it even when linuxDev is unknown
  mountPath?: string;         // tempdisk only
  bootId?: string;            // linuxDev is only meaningful within the same boot
  keep?: boolean;             // tempdisk kept after a failed job for Resume; not released on restart
  createdAt: string;
}

/** The VM this tool runs in, as seen from one source connection. */
export interface WorkerRef {
  sourceId: string;
  moref: string;
  name: string;
}

export interface SpaceCheck {
  where: string;              // "Temp disk on DS-PROD-01", "VME datastore GFS2-PROD-01"
  needBytes?: number;
  freeBytes?: number;
  capacityBytes?: number;
  verdict: 'ok' | 'tight' | 'blocked' | 'not-checked';
  note: string;
}

export interface TransferPlan {
  vmId: string;
  transfer: ResolvedTransfer | null;
  workTarget: 'folder' | 'tempdisk' | null;
  readFrom: string;           // host name the data comes from
  needBytes: number;          // space needed in the work location (upper bound)
  available: Record<'hotadd' | 'stream' | 'export' | 'mount', { ok: boolean; reason: string }> & { file?: { ok: boolean; reason: string }; ssh?: { ok: boolean; reason: string } };
  tempdisk: { ok: boolean; reason: string };
  folder: { ok: boolean; reason: string; freeBytes?: number };
  space?: SpaceCheck[];       // free space where the job writes, checked before it starts
  estimate?: { seconds: number; basis: string };
  error?: string;
  notes: string[];
}

/** VM settings for a VMDK imported on its own (an OVA or OVF carries its own). */
export interface ImportSpec {
  name: string;
  os: 'windows' | 'linux';
  guestFullName: string;      // what the OS is, e.g. "Microsoft Windows Server 2019"; drives the OS-specific steps
  cpu: number;
  memoryMiB: number;
  firmware: 'BIOS' | 'EFI';
  network: string;            // label of the one NIC, mapped to a VME network in the wizard
}

/** An OVA, OVF or VMDK in the import library (uploaded, or on an import share). */
export interface ImportItem {
  id: string;
  kind: 'ova' | 'ovf' | 'vmdk';
  name: string;               // VM name from the OVF, or the file name
  file: string;               // path relative to its folder
  where: string;              // "Uploads" or the share name
  shareId?: string;
  sizeBytes: number;
  modified: string;
  sha256?: string;            // uploads only; 'pending' while it is computed
  problem?: string;           // why it cannot be migrated as it is
  summary?: { os: string; cpu: number; memoryMiB: number; disks: number; capacityBytes: number; nics: number; firmware: 'BIOS' | 'EFI' };
  spec?: ImportSpec;          // VMDK only: the settings given on the Import page (defaults until changed)
  specSet?: boolean;
}

/** An NFS or SMB share mounted read-only so its OVA, OVF and VMDK files can be imported. */
export interface ImportShare {
  id: string;
  name: string;
  kind: 'nfs' | 'smb';
  source: string;             // server:/export or //server/share
  mountPath: string;          // /mnt/nodelift-import/<id>
  mountOptions?: string;
  username?: string;          // SMB
  domain?: string;            // SMB
  password?: string;          // SMB; only in memory, stored encrypted
}
