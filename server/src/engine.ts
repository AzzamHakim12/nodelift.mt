import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { parseVmdkDescriptor, SUPPORTED_EXTENT_TYPES, type Converter } from './convert.js';
import { ALL_FIX_KEYS } from './fixkeys.js';
import { describeVirtio, runV2v, v2vStatus, type V2vResult } from './v2v.js';
import { runWinFix, winfixAvailable, type WinFixResult } from './winfix.js';
import { detectGuestRoles, guestOsOf, guestOsWarning, isOldWindows, pauseEntraSync, runGuestDisks, runGuestLegacy, runGuestPrecheck, runNetworkPrecheck, ToolsNotReady, type PrecheckProvider } from './precheck.js';
import { describeNic, runGuestNet, staticNics } from './netfix.js';
import { activeLabels } from './kit.js';
import { cleanName, instanceNameFor, instanceNameProblem, type NameOptions } from './naming.js';
import { looseName, matchDataVolumes, type HvmHostApi } from './hvm.js';
import { resolveSizing, toPlanInfo } from './sizing.js';
import type { FileAccess, SourceApi } from './source.js';
import { datastoreAccess, engineSettings, getWorkDir, guestAccounts, jobs, leases, saveSoon, worker } from './store.js';
import { parseDatastorePath, type ScsiSlot, type WorkerVmInfo } from './vim.js';
import { fmtRate } from './units.js';
import { agentInstall } from './agent.js';
import { diskInput, FILES_SOURCE_ID, findItem } from './imports.js';
import { isVmeSourceId, type VmeSource } from './vmesource.js';
import { guestIpProblem, usableGuestIps } from './guestip.js';
import net from 'node:net';
import { buildProvisionPayload, buildVirtualImagePayload, SATA_PORTS, type InstanceState, type LegacyDevices, type VmeApi } from './vme.js';
import {
  bootId, deleteScsiDevice, detectTools, diskInUse, dropDisk, formatAndMount, listScsiDisks, planAttach, scsiAddr, setReadOnly, unmountPath,
  vmwareScsiHosts, waitForDiskAt, waitForNewDisk,
} from './worker.js';
import { mergeAreas, type WarmIo } from './warmio.js';
import { DEFAULT_SYNC_MINUTES, jobActive } from './types.js';
import type {
  DiskLease, GuestAccount, GuestPrecheckResult, JobOptions, JobStep, MigrationJob, ResolvedTransfer, SourceConnection, SpaceCheck, StepId, StepStatus, TargetSpec, TransferPlan, VmDetail,
  WarmState,
} from './types.js';

const GiB = 1024 ** 3;
const STEP_ORDER: StepId[] = ['preflight', 'precheck', 'shutdown', 'download', 'convert', 'upload', 'provision', 'hvm', 'agent', 'cleanup'];
// Warm: the instance is made first from an empty image, the disks are copied and synced while the source runs, and the
// shutdown comes only at the cutover. 'hvm' then holds the final sync, the fixes and the start.
const WARM_ORDER: StepId[] = ['preflight', 'precheck', 'upload', 'provision', 'sync', 'shutdown', 'hvm', 'agent', 'cleanup'];
const orderOf = (job: Pick<MigrationJob, 'options'>) => (job.options.warm ? WARM_ORDER : STEP_ORDER);
/** Name prefix of the snapshots a warm job makes; a leftover one is removed before the next sync. */
const snapPrefix = (job: Pick<MigrationJob, 'id'>) => `nodelift-${job.id}`;
// Settings are in minutes; the demo runs them as seconds so its waits stay short.
const MINUTE = () => (config.mock ? 1000 : 60_000);
const TiB = 1024 ** 4;

// Demo mode keeps scratch files in the local folder even if the UI pointed the work dir at a share.
const workRootDir = () => (config.mock ? config.workDir : getWorkDir());

const fmtGiB = (b: number) => `${(b / GiB).toFixed(1)} GiB`;
/** Local time of an ISO stamp, HH:MM, for the job log and step details. */
const clock = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '?');
const now = () => new Date().toISOString();

export const TRANSFER_LABEL: Record<ResolvedTransfer, string> = {
  hotadd: 'HotAdd', stream: 'Stream', export: 'Export', mount: 'Read from NFS mount', file: 'Read from the import library', ssh: 'Copy from the HVM node over SSH',
};

/** A job whose source is the import library (OVA, OVF, VMDK): no source VM to check, stop or start. */
const fromFiles = (job: Pick<MigrationJob, 'sourceId'>) => job.sourceId === FILES_SOURCE_ID;
/** A job whose source is an instance in a saved VME Manager: stopped through VME, disks copied from its HVM node. */
const fromVme = (job: Pick<MigrationJob, 'sourceId'>) => isVmeSourceId(job.sourceId);

class StepFailure extends Error {}
class Cancelled extends Error {}

/**
 * SLES 11 has no virtio_scsi; it boots on VME with SATA disks and an e1000 NIC (kit runbook phase 3).
 * The OS VMware Tools reports wins over the guest type set in vCenter, which is often left at an older release:
 * FM-TestSUSE was set to SLES 11 but runs SLES 15, and got the SATA/e1000 switch it did not need.
 */
export function isSles11(vm: Pick<VmDetail, 'guestOS' | 'guestFullName'>) {
  const full = vm.guestFullName ?? '';
  if (/SUSE|SLES/i.test(full)) return /SUSE Linux Enterprise( Server| Desktop)? 11\b|\bSLES ?11\b/i.test(full);
  return /^SLES_?11/i.test(vm.guestOS);
}

/** Windows legacy mode: SATA disks and an e1000 NIC instead of VirtIO (auto: Windows older than Server 2012). */
export function isWindowsLegacy(vm: Pick<VmDetail, 'guestOS' | 'guestFullName'>, options: Pick<JobOptions, 'windowsLegacy'>) {
  if (!/WIN/i.test(vm.guestOS) && !/windows/i.test(vm.guestFullName ?? '')) return false;
  const o = options.windowsLegacy ?? 'auto';
  return o === 'on' || (o === 'auto' && isOldWindows(vm));
}

/** Work that needs SSH to an HVM node after provisioning: data disks, or the SATA/e1000 switch (SLES 11, Windows legacy). */
export function hostWork(vm: VmDetail, options: JobOptions) {
  return {
    dataDisks: Math.max(0, vm.disks.length - 1),
    sles: isSles11(vm) && options.slesConvert !== false,
    legacy: isWindowsLegacy(vm, options),
  };
}

const needsHost = (w: ReturnType<typeof hostWork>) => w.dataDisks > 0 || w.sles || w.legacy;
/** SATA and e1000 both set by VME at creation, and no data disk to write: the instance need not be stopped. */
const devicesSetByVme = (job: MigrationJob, w: ReturnType<typeof hostWork>) =>
  !w.dataDisks && (w.sles || w.legacy) && !!job.result?.apiDevices?.sata && !!job.result.apiDevices.nic;
const qcowName = (job: Pick<MigrationJob, 'vmName'>, idx: number) => `${job.vmName.replace(/[^\w.-]+/g, '_')}${idx ? `-disk${idx + 1}` : ''}.qcow2`;
const fmtDuration = (s: number) => (s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : `${(s / 3600).toFixed(1)} h`);

/** Data a job moves: the space the VM uses on its datastore when vCenter reports it, otherwise the disk size. */
const movedBytes = (vm: VmDetail) => {
  const size = vm.disks.reduce((t, d) => t + d.capacityBytes, 0);
  return vm.committedBytes ? Math.min(size, vm.committedBytes) : size;
};

/** Throughput of finished jobs on this worker (bytes of used data per second, start to end), newest first. */
function learnedSpeed(): { bps: number; jobs: number } | null {
  // A warm job's duration includes the hours it waited between syncs, so it says nothing about copy speed.
  const done = jobs.all().filter((j) => j.status === 'done' && j.startedAt && j.endedAt && j.snapshot && !j.options.dryRun && !j.options.warm).slice(0, 5);
  // Under 1 MB/s is a job that waited (held, resumed days later), not a copy speed.
  const rates = done.map((j) => movedBytes(j.snapshot!) / Math.max(60, (Date.parse(j.endedAt!) - Date.parse(j.startedAt!)) / 1000)).filter((r) => r >= 1024 * 1024);
  if (!rates.length) return null;
  rates.sort((a, b) => a - b);
  return { bps: rates[Math.floor(rates.length / 2)], jobs: rates.length };
}

const dataVolumesOf = (vm: VmDetail) => vm.disks.slice(1).map((d, i) => ({ name: `data-${i + 1}`, sizeGB: Math.ceil(d.capacityBytes / GiB) }));

/** Where the convert step reads the disk from. */
type DiskSource =
  | { kind: 'file'; path: string; format?: 'vmdk' | 'json' | 'qcow2' | 'raw' }
  | { kind: 'device'; dev: string }
  | { kind: 'http'; fa: FileAccess };

interface RunCtx { leaseIds: string[]; workDir: string; tempdisk?: string; spaceStop?: string; converted?: boolean }

export interface EngineDeps {
  source: (id: string) => SourceApi;
  sources: () => SourceConnection[];
  /** A saved VME Manager; without an id, the first one. */
  vme: (vmeId?: string) => VmeApi;
  converter: Converter;
  precheck: PrecheckProvider;
  /** Saved HVM nodes of one VME Manager's cluster, reached over SSH. */
  hvm: (vmeId?: string) => HvmHostApi[];
  /** Local file work of a warm migration (qemu-img, qemu-nbd). */
  warmIo: WarmIo;
  emit: (job: MigrationJob) => void;
}

/** Average throughput since the first sample. */
function rateMeter() {
  const t0 = Date.now();
  return (bytes: number) => {
    const s = (Date.now() - t0) / 1000;
    return s > 3 ? bytes / s : 0;
  };
}

export class Engine {
  private controllers = new Map<string, AbortController>();
  private emitTimers = new Map<string, NodeJS.Timeout>();

  constructor(private deps: EngineDeps) {
    // Warm jobs: start the next sync or the cutover when it is due.
    const t = setInterval(() => this.warmTick(), config.mock ? 1000 : 30_000);
    t.unref();
  }

  /** The VME Manager a job creates its instance in, and the HVM nodes of that cluster. */
  private vmeOf(job: MigrationJob) { return this.deps.vme(job.target.vmeId); }
  private hvmOf(job: MigrationJob) { return this.deps.hvm(job.target.vmeId); }

  create(sourceId: string, vmId: string, vmName: string, target: TargetSpec, options: JobOptions): MigrationJob {
    const job: MigrationJob = {
      id: crypto.randomUUID().slice(0, 8),
      sourceId,
      vmId,
      vmName,
      createdAt: now(),
      status: 'queued',
      target,
      options,
      steps: orderOf({ options }).map((id) => ({ id, status: 'pending' })),
      log: [],
    };
    jobs.add(job);
    this.emitNow(job);
    this.pump();
    return job;
  }

  retry(id: string) {
    const old = jobs.get(id);
    if (!old) throw new Error('Job not found');
    if (jobActive(old)) throw new Error(old.status === 'syncing' ? 'The job is syncing: cancel it first.' : 'The job is still running');
    return this.create(old.sourceId ?? 'vc', old.vmId, old.vmName, old.target, old.options);
  }

  cancel(id: string) {
    const job = jobs.get(id);
    if (!job) throw new Error('Job not found');
    if (job.status === 'syncing' && !this.controllers.has(id)) {
      void this.cancelWarm(job);
      return;
    }
    if (job.status === 'queued') {
      job.status = 'cancelled';
      job.endedAt = now();
      this.emitNow(job);
      return;
    }
    this.controllers.get(id)?.abort();
  }

  /**
   * Where a failed job can pick up again without reading the source VM a second time: the upload (converted
   * files still on the worker), the provisioning wait (instance already created), or the HVM host step.
   */
  canResume(job: MigrationJob): { ok: boolean; from?: 'upload' | 'provision' | 'hvm'; reason?: string; files: string[]; workDir?: string; lease?: DiskLease } {
    const files: string[] = [];
    if (job.status !== 'failed') return { ok: false, reason: 'Only a failed job can resume.', files };
    if (job.options.warm) return { ok: false, reason: 'A warm job does not resume; run it again.', files };
    if (!job.snapshot) return { ok: false, reason: 'The job has no record of the source VM.', files };
    const failed = job.steps.find((s) => s.status === 'failed')?.id;
    const order: StepId[] = ['upload', 'provision', 'hvm'];
    if (!failed || !order.includes(failed)) return { ok: false, reason: 'The job did not get past the convert step; run it again.', files };
    const vm = job.snapshot;
    let from = failed as 'upload' | 'provision' | 'hvm';
    if (from === 'provision' && !job.result?.instanceId && !job.result?.virtualImageId) from = 'upload';
    if (from === 'hvm' && (!job.result?.instanceId || !job.result.instanceName)) return { ok: false, reason: 'The job has no VME instance to finish.', files };
    // Converted files: in the work folder, or on a temporary vdisk kept for this job.
    const lease = leases.all().find((l) => l.jobId === job.id && l.kind === 'tempdisk' && l.keep);
    const dir = lease?.mountPath ?? path.join(workRootDir(), job.id);
    const need = from === 'upload' ? vm.disks.map((_d, i) => i) : job.result?.hostDone || !hostWork(vm, job.options).dataDisks ? [] : vm.disks.map((_d, i) => i).filter((i) => i > 0);
    for (const i of need) files.push(path.join(dir, qcowName(job, i)));
    const missing = config.mock ? [] : files.filter((f) => !fs.existsSync(f));
    if (missing.length) {
      const where = lease ? `the kept temporary vdisk (${lease.fileName}${lease.bootId !== bootId() ? ', not mounted since the worker restarted' : ''})` : 'the work folder';
      return { ok: false, reason: `The converted files are no longer in ${where}: ${missing.map((f) => path.basename(f)).join(', ')}. ${job.result?.instanceId ? 'Delete the instance in VME and run' : 'Run'} the migration again.`, files };
    }
    return { ok: true, from, files, workDir: dir, lease };
  }

  /** Kept for the API name used by 0.6 to 0.8. */
  resumeHost(id: string) { return this.resume(id); }

  resume(id: string) {
    const job = jobs.get(id);
    if (!job) throw new Error('Job not found');
    const can = this.canResume(job);
    if (!can.ok) throw new Error(can.reason);
    const vm = job.snapshot!;
    const from = can.from!;
    const ac = new AbortController();
    this.controllers.set(job.id, ac);
    job.status = 'running';
    job.error = undefined;
    job.endedAt = undefined;
    const reset = STEP_ORDER.slice(STEP_ORDER.indexOf(from));
    for (const st of job.steps) if (reset.includes(st.id)) Object.assign(st, { status: 'pending', detail: undefined, progress: undefined, startedAt: undefined, endedAt: undefined });
    const what = {
      upload: 'the upload (the converted files are reused)',
      provision: job.result?.instanceId ? 'the provisioning wait (the instance in VME is reused)' : `provisioning (virtual image #${job.result?.virtualImageId} is reused)`,
      hvm: 'the HVM host step (the instance in VME is reused)',
    }[from];
    this.log(job, 'info', `Resuming at ${what}.`);
    this.emitNow(job);
    const ctx: RunCtx = { leaseIds: can.lease ? [can.lease.id] : [], workDir: can.workDir!, tempdisk: can.lease?.id, converted: true };
    if (can.lease) leases.update(can.lease.id, { keep: false });
    const qcow2s = vm.disks.map((_d, i) => path.join(ctx.workDir, qcowName(job, i)));
    void (async () => {
      try {
        await this.finishFrom(job, vm, qcow2s, ctx, ac.signal, from);
      } catch (e) {
        this.failJob(job, e, ac.signal, ctx);
      } finally {
        await this.endJob(job, ctx);
      }
    })();
    return job;
  }

  /**
   * Rollback helper: start the source VM again (explicit user action only). Once the copy exists in VME the two share
   * an IP; a domain controller that ran in both places needs more than that (USN rollback), so it asks for a second confirmation.
   */
  async powerOnSource(id: string, confirm: { ipConflict?: boolean; dcCopyGone?: boolean } = {}) {
    const job = jobs.get(id);
    if (!job) throw new Error('Job not found');
    if (jobActive(job)) throw new Error('Wait for the job to finish, or cancel it first');
    if (fromFiles(job)) throw new Error('This job migrated imported files: there is no source VM to start.');
    if (job.result?.instanceId && job.result.roles?.dc && !confirm.dcCopyGone) {
      throw new Error(`This is a domain controller and instance #${job.result.instanceId} exists in VME. Delete that instance, or make sure it never started, before the source runs again.`);
    }
    if (job.result?.instanceId && !confirm.ipConflict) {
      throw new Error(`Instance #${job.result.instanceId} in VME has the same IP address. Stop or delete it first, then confirm.`);
    }
    if (job.result?.sourceNicsDisconnected) {
      await this.deps.source(job.sourceId ?? 'vc').workerOps().setNicsConnected(job.vmId, true);
      job.result.sourceNicsDisconnected = false;
      this.log(job, 'info', 'Source VM NICs connected again.');
    }
    // A source disk still attached to the worker keeps the VMDK locked.
    for (const l of leases.all().filter((x) => x.jobId === job.id && x.kind === 'hotadd')) {
      await this.releaseLease(l, job);
    }
    await this.deps.source(job.sourceId ?? 'vc').powerOn(job.vmId);
    this.log(job, 'warn', 'Source VM powered on again from the rollback button.');
    if (job.result) job.result.sourcePoweredOff = false;
    this.emitNow(job);
  }

  /** What the job would send to VME, for review before running. */
  async preview(sourceId: string, vmId: string, target: TargetSpec, names: NameOptions = {}) {
    const vm = await this.deps.source(sourceId).getVm(vmId);
    const rootSizeGB = Math.ceil((vm.disks[0]?.capacityBytes ?? 0) / GiB);
    const plans = (await this.deps.vme(target.vmeId).cloudOptions(target.cloudId, target.layoutId)).plans.map(toPlanInfo);
    const sizing = resolveSizing(target, vm, plans);
    return {
      sizing: sizing.note,
      virtualImage: buildVirtualImagePayload(`${vm.name}-migrated`, vm),
      instance: buildProvisionPayload({ name: instanceNameFor(vm.name, names), vm, target, virtualImageId: 0, rootSizeGB, dataVolumes: dataVolumesOf(vm), sizing }),
    };
  }

  /** ESXi connection that serves this vCenter VM's host, when one is saved. */
  private directHostFor(vm: VmDetail): SourceApi | null {
    if (!vm.esxiHost) return null;
    const h = vm.esxiHost.toLowerCase();
    const c = this.deps.sources().find((s) => s.kind === 'esxi' && (s.host.toLowerCase() === h || s.hostAlias?.toLowerCase() === h));
    return c ? this.deps.source(c.id) : null;
  }

  /** Decide how this VM's disks travel and where they are staged. Read-only: nothing is attached or created. */
  async plan(sourceId: string, vm: VmDetail, options: JobOptions): Promise<TransferPlan> {
    const src = this.deps.source(sourceId);
    const disk = vm.disks[0];
    const total = vm.disks.reduce((t, d) => t + d.capacityBytes, 0);
    const largest = Math.max(0, ...vm.disks.map((d) => d.capacityBytes));
    const stores = [...new Set(vm.disks.map((d) => d.datastore))];
    const notes: string[] = [];
    const no = (reason: string) => ({ ok: false, reason });
    const yes = (reason: string) => ({ ok: true, reason });
    const plan: TransferPlan = {
      vmId: vm.id, transfer: null, workTarget: null, readFrom: src.conn.host, needBytes: 0, notes,
      available: { hotadd: no(''), stream: no(''), export: no(''), mount: no('') },
      tempdisk: no(''), folder: no(''),
    };
    if (!disk) { plan.error = 'The VM has no disks.'; return plan; }
    if (sourceId === FILES_SOURCE_ID) return this.planFiles(vm, options, plan);
    if (isVmeSourceId(sourceId)) return this.planVme(vm, options, plan);

    const tools = await detectTools();
    const acc = datastoreAccess.get(disk.datastore);
    const unmounted = stores.filter((ds) => datastoreAccess.get(ds)?.mode !== 'mount');
    plan.available.mount = !unmounted.length
      ? yes(`Datastore mounted at ${acc!.mountPath}, read in place with no download.`)
      : no(stores.length > 1
        ? `Not every disk's datastore is set to "Read from an NFS mount" on the Storage page (${unmounted.join(', ')}).`
        : 'This datastore is not set to "Read from an NFS mount" on the Storage page.');

    const w = worker.get(sourceId);
    let info: WorkerVmInfo | null = null;
    let infoErr = '';
    if (w) {
      try { info = await src.workerOps().workerInfo(w.moref); } catch (e) { infoErr = (e as Error).message; }
    }
    const workerReason = !w ? `The worker VM has not been detected through ${src.conn.host}. Open the Worker page and click Detect.` : infoErr;

    if (!info) plan.available.hotadd = no(workerReason);
    else if (!tools.root) plan.available.hotadd = no('The server is not running as root, so it cannot read attached disks.');
    else if (stores.some((ds) => !info!.hostDatastores.includes(ds))) plan.available.hotadd = no(`The worker host (${info.host}) cannot see datastore ${stores.filter((ds) => !info!.hostDatastores.includes(ds)).join(', ')}.`);
    else if (!info.freeSlots.length) plan.available.hotadd = no('No free SCSI slot on the worker VM.');
    else plan.available.hotadd = yes(`The disk is attached to the worker on ${info.host} (non-persistent) and read straight from storage.`);

    const direct = options.directHost !== false && src.conn.kind === 'vcenter' ? this.directHostFor(vm) : null;
    const reader = direct ?? src;
    plan.readFrom = reader.conn.host;

    if (!tools.nbdkit || !tools.nbdkitCurl) plan.available.stream = no('nbdkit (curl plugin) is not installed on the worker. Run: sudo apt install nbdkit');
    else {
      let bad: string | undefined;
      for (const d of vm.disks) {
        const r = await reader.probeRange(vm.datacenter, d.datastore, d.path.replace(/\.vmdk$/i, '-flat.vmdk'));
        if (!r.ok) { bad = r.reason ?? 'Range requests not supported.'; break; }
      }
      plan.available.stream = !bad ? yes(`Read over HTTPS from ${reader.conn.host} and converted on the fly, with no raw copy.`) : no(bad);
    }
    plan.available.export = yes(`Full download from ${reader.conn.host} to the work location, then convert.`);

    const want = options.transfer ?? 'auto';
    if (want === 'auto' || want === 'export') {
      const order: Array<keyof TransferPlan['available'] & ResolvedTransfer> = want === 'auto' ? ['mount', 'hotadd', 'stream', 'export'] : ['mount', 'export'];
      plan.transfer = order.find((m) => plan.available[m]?.ok) ?? null;
    } else if (plan.available[want].ok) {
      plan.transfer = want;
    } else {
      plan.error = `${TRANSFER_LABEL[want]} is not available for this VM: ${plan.available[want].reason}`;
      return plan;
    }
    if (direct && (plan.transfer === 'stream' || plan.transfer === 'export')) notes.push(`Data is read straight from host ${direct.conn.host}, not through vCenter.`);
    if (plan.transfer === 'hotadd') plan.readFrom = info!.host;
    if (plan.transfer === 'mount') plan.readFrom = acc!.mountPath;

    // Every qcow2 stays until it is uploaded or written to its volume; Export also needs one raw copy at a time.
    plan.needBytes = plan.transfer === 'export' ? total + largest : total;
    if (vm.disks.length > 1) notes.push(`${vm.disks.length} disks: the first becomes the VME image, the other ${vm.disks.length - 1} are written into the instance's data volumes through the HVM host.`);
    let free = 0;
    try { const st = fs.statfsSync(workRootDir()); free = config.mock ? 300 * GiB : st.bavail * st.bsize; } catch { /* reported below */ }
    plan.folder = free >= plan.needBytes
      ? { ok: true, reason: `${fmtGiB(free)} free in ${getWorkDir()}.`, freeBytes: free }
      : { ok: false, reason: `Needs ~${fmtGiB(plan.needBytes)}, ${fmtGiB(free)} free in ${getWorkDir()}.`, freeBytes: free };

    const tds = worker.tempDiskDatastore();
    const slotsNeeded = plan.transfer === 'hotadd' ? 2 : 1;
    if (!info) plan.tempdisk = no(workerReason);
    else if (!tds) plan.tempdisk = no('No datastore picked for the temporary vdisk on the Storage page.');
    else if (!info.hostDatastores.includes(tds)) plan.tempdisk = no(`The worker host (${info.host}) cannot see datastore ${tds}.`);
    else if (info.freeSlots.length < slotsNeeded) plan.tempdisk = no('Not enough free SCSI slots on the worker VM.');
    else if (!tools.root || !tools.mkfs) plan.tempdisk = no('Needs root and mkfs.ext4 on the worker.');
    else plan.tempdisk = yes(`Thin vdisk of ${fmtGiB(plan.needBytes)} on ${tds}, deleted after the job.`);

    // Space: a thin temp disk fills with the converted data; a VMFS datastore that reaches 100% pauses every VM on it.
    const set = engineSettings.get();
    plan.space = [];
    const used = vm.committedBytes ? Math.min(total, vm.committedBytes) : undefined;
    const estimate = plan.transfer === 'export' ? plan.needBytes : Math.ceil((used ?? total) * 1.05) + 2 * GiB;
    if (tds && plan.tempdisk.ok) {
      const ds = await src.listDatastores().then((l) => l.find((d) => d.name === tds), () => undefined);
      const check: SpaceCheck = { where: `Temp disk on ${tds}`, needBytes: estimate, freeBytes: ds?.freeBytes, capacityBytes: ds?.capacityBytes, verdict: 'not-checked', note: '' };
      if (!ds?.freeBytes || !ds.capacityBytes) check.note = 'vCenter did not report free space for this datastore.';
      else {
        const left = ds.freeBytes - estimate;
        const floor = ds.capacityBytes * (set.datastoreFloorPercent / 100);
        const basis = used ? `the VM uses ${fmtGiB(used)}` : 'used space unknown, full disk size assumed';
        if (left < floor) {
          check.verdict = 'blocked';
          check.note = `Needs up to ~${fmtGiB(estimate)} (${basis}), ${fmtGiB(ds.freeBytes)} free. That would leave less than ${set.datastoreFloorPercent}% of ${tds} free, and other VMs on it could pause.`;
          plan.tempdisk = no(`${check.where}: ${check.note}`);
        } else if (left < floor * 2) {
          check.verdict = 'tight';
          check.note = `Needs up to ~${fmtGiB(estimate)} (${basis}), ${fmtGiB(ds.freeBytes)} free. Tight: the job stops if free space drops below ${set.datastoreStopPercent}%.`;
        } else {
          check.verdict = 'ok';
          check.note = `Needs up to ~${fmtGiB(estimate)} (${basis}), ${fmtGiB(ds.freeBytes)} free.`;
        }
      }
      plan.space.push(check);
    }
    const sp = learnedSpeed();
    if (sp) plan.estimate = { seconds: Math.round(movedBytes(vm) / sp.bps), basis: `speed of the last ${sp.jobs} finished job(s) on this worker, by ${vm.committedBytes ? 'used data' : 'disk size'}` };
    if (total >= TiB && (options.compress ?? 'off') !== 'off') {
      notes.push(`The disks add up to ${fmtGiB(total)}: qcow2 compression costs CPU on every byte and saves little on data disks. Consider compression off.`);
    }

    const wantWork = options.workTarget ?? 'auto';
    if (wantWork === 'tempdisk') {
      if (plan.tempdisk.ok) plan.workTarget = 'tempdisk';
      else plan.error = `The temporary vdisk cannot be used: ${plan.tempdisk.reason}`;
    } else if (wantWork === 'folder' || plan.folder.ok || !plan.tempdisk.ok) {
      plan.workTarget = 'folder';
      if (!plan.folder.ok) {
        if (plan.transfer === 'export') plan.error = `Not enough work space for Export: ${plan.folder.reason}`;
        else notes.push(`The qcow2 files can grow to ${fmtGiB(total)} if the disks are full; ${plan.folder.reason} The job fails midway if the used data exceeds the free space.`);
      }
    } else {
      plan.workTarget = 'tempdisk';
      notes.push('The work folder is too small, using the temporary vdisk.');
    }
    return plan;
  }

  /** Import library: the disks are read where they are, so only the work folder (or temp vdisk) needs room for the qcow2. */
  private planFiles(vm: VmDetail, options: JobOptions, plan: TransferPlan): TransferPlan {
    const total = vm.disks.reduce((t, d) => t + d.capacityBytes, 0);
    const no = { ok: false, reason: 'Not for imported files.' };
    plan.available = { hotadd: no, stream: no, export: no, mount: no, file: { ok: true, reason: 'Read in place from the import library, with no copy.' } };
    plan.transfer = 'file';
    plan.readFrom = vm.disks[0]?.datastore ?? 'Import library';
    plan.tempdisk = { ok: false, reason: 'The temporary vdisk needs a worker VM in vCenter; imported files use the work folder.' };
    if ((options.transfer ?? 'auto') !== 'auto') plan.notes.push('Imported files are always read in place; the transfer choice does not apply.');
    if (options.workTarget === 'tempdisk') { plan.error = 'The temporary vdisk is not available for imported files. Pick the work folder.'; return plan; }
    plan.needBytes = total;
    let free = 0;
    try { const st = fs.statfsSync(workRootDir()); free = config.mock ? 300 * GiB : st.bavail * st.bsize; } catch { /* reported below */ }
    plan.folder = free >= total
      ? { ok: true, reason: `${fmtGiB(free)} free in ${getWorkDir()}.`, freeBytes: free }
      : { ok: false, reason: `Needs up to ~${fmtGiB(total)}, ${fmtGiB(free)} free in ${getWorkDir()}.`, freeBytes: free };
    plan.workTarget = 'folder';
    if (!plan.folder.ok) plan.notes.push(`The qcow2 files can grow to ${fmtGiB(total)} if the disks are full; ${plan.folder.reason} The job fails midway if the used data exceeds the free space.`);
    if (vm.disks.length > 1) plan.notes.push(`${vm.disks.length} disks: the first becomes the VME image, the other ${vm.disks.length - 1} are written into the instance's data volumes through the HVM host.`);
    if (total >= TiB && (options.compress ?? 'off') !== 'off') plan.notes.push(`The disks add up to ${fmtGiB(total)}: qcow2 compression costs CPU on every byte and saves little on data disks. Consider compression off.`);
    plan.space = [];
    return plan;
  }

  /**
   * VME source: each volume is copied from the HVM node into the work folder, converted, and the copy removed. Peak use
   * is the largest copy plus every qcow2 written so far.
   */
  private planVme(vm: VmDetail, options: JobOptions, plan: TransferPlan): TransferPlan {
    const total = vm.disks.reduce((t, d) => t + d.capacityBytes, 0);
    const largest = Math.max(0, ...vm.disks.map((d) => d.capacityBytes));
    const no = { ok: false, reason: 'Not for a VME source.' };
    plan.available = { hotadd: no, stream: no, export: no, mount: no, ssh: { ok: true, reason: `Copied from HVM node ${vm.esxiHost ?? '?'} over SSH while the instance is stopped.` } };
    plan.transfer = 'ssh';
    plan.readFrom = vm.esxiHost ?? 'HVM node';
    plan.tempdisk = { ok: false, reason: 'The temporary vdisk needs a worker VM in vCenter; a VME source uses the work folder.' };
    if ((options.transfer ?? 'auto') !== 'auto') plan.notes.push('A VME instance is always copied from its HVM node over SSH; the transfer choice does not apply.');
    if (options.workTarget === 'tempdisk') { plan.error = 'The temporary vdisk is not available for a VME source. Pick the work folder.'; return plan; }
    plan.needBytes = total + largest;
    let free = 0;
    try { const st = fs.statfsSync(workRootDir()); free = config.mock ? 300 * GiB : st.bavail * st.bsize; } catch { /* reported below */ }
    plan.folder = free >= plan.needBytes
      ? { ok: true, reason: `${fmtGiB(free)} free in ${getWorkDir()}.`, freeBytes: free }
      : { ok: false, reason: `Needs up to ~${fmtGiB(plan.needBytes)} (a copy of the largest disk plus the qcow2 files), ${fmtGiB(free)} free in ${getWorkDir()}.`, freeBytes: free };
    plan.workTarget = 'folder';
    if (!plan.folder.ok) plan.notes.push(`The qcow2 files can grow to ${fmtGiB(total)} if the disks are full; ${plan.folder.reason} The job fails midway if the used data exceeds the free space.`);
    if (vm.disks.length > 1) plan.notes.push(`${vm.disks.length} disks: the first becomes the VME image, the other ${vm.disks.length - 1} are written into the instance's data volumes through the HVM host.`);
    plan.space = [];
    return plan;
  }

  private running() { return jobs.all().filter((j) => j.status === 'running').length; }

  private pump() {
    while (this.running() < config.maxParallelJobs) {
      // Oldest queued first (jobs are stored newest-first).
      const next = [...jobs.all()].reverse().find((j) => j.status === 'queued');
      if (!next) return;
      void this.run(next);
    }
  }

  private async run(job: MigrationJob) {
    const ac = new AbortController();
    const signal = ac.signal;
    this.controllers.set(job.id, ac);
    job.status = 'running';
    job.startedAt = now();
    job.error = undefined;
    job.result = {};
    this.emitNow(job);

    const ctx: RunCtx = { leaseIds: [], workDir: path.join(workRootDir(), job.id) };
    try {
      job.result.kit = activeLabels();
      this.log(job, 'info', `Precheck kit: ${job.result.kit.kit}. Windows drivers: ${job.result.kit.virtio}.`);
      const { vm, plan } = await this.step(job, 'preflight', () => this.preflight(job));
      await this.step(job, 'precheck', () => this.runPrecheck(job, vm, signal));

      if (job.options.dryRun) {
        for (const s of job.steps) if (s.status === 'pending') s.status = 'skipped';
        this.log(job, 'info', 'Dry run finished: the source VM was not touched.');
        job.status = 'done';
        return;
      }

      if (job.options.warm) {
        await this.warmStart(job, vm, ctx, signal);
        return;
      }

      await this.step(job, 'shutdown', () => this.shutdown(job, vm, signal));
      const qcow2s = await this.readDisks(job, vm, plan, ctx, signal);
      await this.finishFrom(job, vm, qcow2s, ctx, signal, 'upload');
    } catch (e) {
      this.failJob(job, e, signal, ctx);
    } finally {
      await this.endJob(job, ctx);
    }
  }

  /** Upload, provision, host step and cleanup: the part of a job that Resume can repeat. */
  private async finishFrom(job: MigrationJob, vm: VmDetail, qcow2s: string[], ctx: RunCtx, signal: AbortSignal, from: 'upload' | 'provision' | 'hvm') {
    if (from === 'upload') await this.step(job, 'upload', () => this.upload(job, vm, qcow2s[0], signal));
    if (from === 'upload') await this.step(job, 'provision', () => this.provision(job, vm, signal));
    else if (from === 'provision') {
      await this.step(job, 'provision', () => (job.result!.instanceId
        ? this.afterProvision(job, vm, job.result!.instanceId, job.result!.instanceName!, signal)
        : this.provision(job, vm, signal)));
    }
    const work = hostWork(vm, job.options);
    if (needsHost(work)) await this.step(job, 'hvm', () => this.finishOnHost(job, vm, qcow2s.slice(1), signal));
    else this.setStep(job, 'hvm', { status: 'skipped', detail: 'Not needed: one disk, no SATA switch' });
    await this.step(job, 'agent', () => this.agentStep(job, vm, signal));
    await this.step(job, 'cleanup', async () => {
      if (ctx.tempdisk) {
        await this.releaseJobLeases(job, ctx, 'tempdisk');
        this.setStep(job, 'cleanup', { detail: 'Temporary vdisk detached and deleted' });
        return;
      }
      if (job.options.keepWorkFiles || !fs.existsSync(ctx.workDir)) { this.setStep(job, 'cleanup', { detail: fs.existsSync(ctx.workDir) ? `Work files kept in ${ctx.workDir}` : 'Nothing left to delete' }); return; }
      fs.rmSync(ctx.workDir, { recursive: true, force: true });
      this.setStep(job, 'cleanup', { detail: 'Work files deleted' });
    });
    job.status = 'done';
    job.result!.resumable = false;
    this.log(job, 'info', `Done. VME instance #${job.result!.instanceId} (${job.result!.instanceStatus}).`);
  }

  private failJob(job: MigrationJob, e: unknown, signal: AbortSignal, ctx: RunCtx) {
    const cancelled = e instanceof Cancelled || signal.aborted;
    job.status = cancelled ? 'cancelled' : 'failed';
    job.error = cancelled ? 'Cancelled by the user' : (e as Error).message;
    for (const s of job.steps) if (s.status === 'pending') s.status = 'skipped';
    this.log(job, cancelled ? 'warn' : 'error', job.error);
    if (job.result?.sourcePoweredOff) {
      this.log(job, 'warn', 'The source VM is powered off. Use "Power on source VM" to roll back.');
    }
    // The converted files are the expensive part of a big VM: keep them so the job can resume.
    const keep = !cancelled && ctx.converted && engineSettings.get().keepTempDiskOnFailure && !job.options.warm;
    if (ctx.tempdisk && keep) {
      leases.update(ctx.tempdisk, { keep: true });
      ctx.leaseIds = ctx.leaseIds.filter((x) => x !== ctx.tempdisk);
      job.result!.resumable = true;
      this.log(job, 'info', 'The temporary vdisk with the converted files is kept, so this job can resume. If you will not resume it, detach it on the Worker page.');
    } else if (!ctx.tempdisk && fs.existsSync(ctx.workDir)) {
      if (ctx.converted) job.result!.resumable = true;
      this.log(job, 'info', `Work files kept${ctx.converted ? ' for Resume' : ' for troubleshooting'}: ${ctx.workDir}`);
    }
  }

  private async endJob(job: MigrationJob, ctx: RunCtx) {
    // Attached disks never outlive the job: a source disk left on the worker locks the source VM.
    await this.releaseJobLeases(job, ctx);
    // A warm job that ends without its cutover leaves no snapshot behind on the source VM.
    if (job.options.warm && (job.status === 'failed' || job.status === 'cancelled')) await this.removeWarmSnapshots(job);
    const left = leases.all().filter((l) => l.jobId === job.id && !l.keep);
    if (left.length) {
      job.result = { ...(job.result ?? {}), leftoverDisks: left.map((l) => l.fileName) };
      this.log(job, 'warn', `Still attached to the worker: ${left.map((l) => l.fileName).join(', ')}. Detach on the Worker page (the source VM stays locked while its disk is attached).`);
    }
    if (job.status !== 'syncing') job.endedAt = now();
    this.controllers.delete(job.id);
    this.emitNow(job);
    this.pump();
  }

  private async step<T>(job: MigrationJob, id: StepId, fn: () => Promise<T>): Promise<T> {
    this.setStep(job, id, { status: 'running', startedAt: now(), progress: undefined });
    try {
      const r = await fn();
      const s = this.getStep(job, id);
      if (s.status === 'running') this.setStep(job, id, { status: 'done', endedAt: now() });
      else this.setStep(job, id, { endedAt: now() });
      return r;
    } catch (e) {
      const aborted = (e as Error).name === 'AbortError' || (e as Error).message === 'cancelled' || e instanceof Cancelled;
      this.setStep(job, id, { status: 'failed', endedAt: now(), detail: aborted ? 'Cancelled' : (e as Error).message });
      throw aborted ? new Cancelled() : e;
    }
  }

  private async preflight(job: MigrationJob): Promise<{ vm: VmDetail; plan: TransferPlan }> {
    const vm = await this.deps.source(job.sourceId ?? 'vc').getVm(job.vmId);
    job.snapshot = vm;
    const errors: string[] = [];
    const warns: string[] = [];
    const t = job.target;

    if (!t.cloudId || !t.groupId || !t.layoutId || !t.datastoreId || !t.instanceTypeCode) errors.push('The VME target is incomplete (cloud, group, layout, datastore).');
    else {
      try {
        const plans = (await this.vmeOf(job).cloudOptions(t.cloudId, t.layoutId)).plans.map(toPlanInfo);
        job.sizing = resolveSizing(t, vm, plans);
        if (job.sizing.note.startsWith('No custom plan')) warns.push(job.sizing.note);
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    const nameErr = instanceNameProblem(vm.name, job.options);
    if (nameErr) errors.push(`Instance name: ${nameErr}`);
    else {
      const n = instanceNameFor(vm.name, job.options);
      this.log(job, 'info', `The instance will be named "${n}"${!job.options.instanceName?.trim() && cleanName(vm.name) !== vm.name ? ' (spaces and symbols in the VM name replaced by -)' : ''}.`);
      // VME refuses a second instance with the same name, but only after the convert and the upload (lab, 2026-12-23).
      try {
        const same = await this.vmeOf(job).findInstancesByName(n);
        if (same.length) {
          const msg = `VME Manager already has an instance named "${same[0].name}" (#${same[0].id}${same[0].status ? `, ${same[0].status}` : ''}). Delete it in VME Manager, or change the name (prefix, suffix or the name per VM), then run again.`;
          if (job.options.dryRun) warns.push(msg); else errors.push(msg);
        }
      } catch (e) {
        warns.push(`Could not check whether the name "${n}" is free in VME: ${(e as Error).message}`);
      }
    }
    if (vm.disks.length === 0) errors.push('The VM has no disks.');
    if (fromFiles(job)) this.log(job, 'info', `Source: ${vm.disks.map((d) => d.vmdkFile).join(', ')} in the import library.`);
    if (fromVme(job)) this.log(job, 'info', `Source: instance "${vm.name}" in ${vm.datacenter}, domain on HVM node ${vm.esxiHost ?? '?'} (${vm.disks.map((d) => d.path).join(', ')}).`);
    if (vm.disks.some((d) => d.isSnapshotDelta)) {
      errors.push(fromVme(job)
        ? `${vm.disks.filter((d) => d.isSnapshotDelta).map((d) => d.label).join(', ')} has a backing file (a snapshot or a linked clone): the volume holds only changes. Remove the snapshots in VME Manager first.`
        : 'The VM still has snapshots. Delete or consolidate them in vCenter first.');
    }
    if (vm.disks.some((d) => !d.vmdkFile)) errors.push('A disk has no VMDK file (RDM or raw?). Not supported.');
    // Shared disks (SAP on SUSE HA, SBD, cluster data): the partner keeps writing, and VME gets two private copies.
    const shared = vm.disks.filter((d) => d.vmdkFile && (d.sharing === 'multiwriter' || (d.sharedBus && d.sharedBus !== 'noSharing')));
    if (shared.length) {
      const users = await this.deps.source(job.sourceId ?? 'vc').workerOps().diskUsers(shared.map((d) => d.vmdkFile), vm.id).catch(() => []);
      for (const d of shared) {
        const how = d.sharing === 'multiwriter' ? 'multi-writer' : `SCSI bus sharing (${d.sharedBus})`;
        const with_ = [...new Set(users.filter((u) => u.file === d.vmdkFile).map((u) => u.name))];
        errors.push(`${d.label} is shared (${how})${with_.length ? ` with ${with_.join(', ')}` : ''}. Shared disks are not migrated by this tool: move the cluster as a project (see the Guide, Clusters and shared disks).`);
      }
    }
    if (vm.powerState === 'SUSPENDED') errors.push('The VM is suspended. Resume it and shut it down first.');
    if (vm.powerState === 'POWERED_ON' && !job.options.allowShutdown) {
      const msg = 'The VM is powered on and "Allow shutdown" is not ticked.';
      if (job.options.dryRun) warns.push(`${msg} For the real migration, tick that option or shut the VM down yourself.`);
      else errors.push(msg);
    }
    for (const n of vm.nics) {
      if (t.networkMap[n.networkId] === undefined || t.networkMap[n.networkId] === '') errors.push(`Port group "${n.networkName}" is not mapped to a VME network.`);
    }

    if (job.options.compress === 'zstd' && !(await detectTools()).qemuZstd) errors.push('qemu-img on the worker does not support zstd. Pick zlib or turn compression off.');
    if (fromVme(job) && guestOsOf(vm) === 'windows' && !isWindowsLegacy(vm, job.options)) {
      this.log(job, 'info', 'The guest already runs on VME with VirtIO drivers: no drivers are injected.');
    }
    if (!fromVme(job) && guestOsOf(vm) === 'windows' && job.options.offlineFix !== false && !isWindowsLegacy(vm, job.options)) {
      const [vs, wf] = await Promise.all([v2vStatus(), winfixAvailable()]);
      const missing = !vs.ok ? vs.reason : !wf.ok ? wf.reason : null;
      if (missing) {
        const msg = `VirtIO driver injection cannot run: ${missing}. Run install.sh on the worker again, or turn off "Inject VirtIO drivers into the converted disk".`;
        // A dry run only reports it; the real run stops here, before the source VM is shut down.
        if (job.options.dryRun) this.log(job, 'warn', msg); else errors.push(msg);
      } else if (job.options.dryRun) {
        this.log(job, 'info', `VirtIO drivers will be injected into the converted disk with virt-v2v, driver source: ${describeVirtio(vs)}.`);
      }
    }
    const work = hostWork(vm, job.options);
    if (job.options.warm) await this.warmPreflight(job, vm, errors, warns);
    if (needsHost(work) || job.options.warm) {
      const why = [job.options.warm ? 'a warm migration writes every disk into the instance\'s volumes' : work.dataDisks ? `${work.dataDisks} data disk(s) are written into the instance's volumes` : '', work.sles ? 'SLES 11 needs SATA disks and an e1000 NIC' : '',
        work.legacy ? 'Windows legacy mode needs SATA disks and an e1000 NIC' : ''].filter(Boolean).join(', and ');
      const hosts = this.hvmOf(job);
      if (!hosts.length) {
        const msg = `This VM needs an HVM host: ${why}, both over SSH to a VME node. Add one under Connections, HVM hosts.`;
        if (job.options.dryRun) warns.push(msg); else errors.push(msg);
      } else {
        const tests = await Promise.all(hosts.map((h) => h.test().then((t) => ({ h, t, e: '' }), (e: Error) => ({ h, t: null, e: e.message }))));
        const good = tests.filter((x) => x.t && !x.t.problems.length);
        for (const x of tests) {
          if (!x.t) this.log(job, 'warn', `HVM host ${x.h.conn.host}: ${x.e}`);
          else if (x.t.problems.length) this.log(job, 'warn', `HVM host ${x.h.conn.host} (${x.t.hostname}): ${x.t.problems.join(' ')}`);
        }
        // VME can start the instance on any node and the bus switch is checked where it runs, so every node must answer.
        const down = tests.filter((x) => !x.t);
        if (!good.length) {
          const msg = `No HVM host is ready (${why}). See the warnings above, then check Connections, HVM hosts.`;
          if (job.options.dryRun) warns.push(msg); else errors.push(msg);
        } else if ((work.legacy || work.sles) && down.length) {
          const msg = `${work.legacy ? 'Windows legacy mode' : 'SLES 11'} needs every node of the cluster reachable, because VME may start the instance on any of them. Not reachable: ${down.map((x) => `${x.h.conn.host} (${x.e.replace(/\.$/, '')})`).join('; ')}. Fix or remove that host under Connections, HVM hosts, then run again.`;
          if (job.options.dryRun) warns.push(msg); else errors.push(msg);
        } else {
          this.log(job, 'info', `HVM host ready: ${good.map((x) => `${x.h.conn.host} (${x.t!.hostname})`).join(', ')}. After provisioning, ${why} there.`);
        }
      }
    }
    if (work.legacy) {
      this.log(job, 'info', `Windows legacy mode: ${isOldWindows(vm) ? 'this Windows is older than Server 2012, so ' : ''}the instance gets SATA disks and an e1000 NIC instead of VirtIO, and no VirtIO drivers are injected.`);
    } else if (guestOsOf(vm) === 'windows' && isOldWindows(vm)) {
      warns.push('Windows older than Server 2012 with legacy mode off: current virtio-win has no drivers for it and the precheck needs PowerShell 3.0. Expect a boot failure on VME.');
    }
    // Static addresses are read now, while VMware Tools still answers; the convert step puts them back.
    const fixed = staticNics(vm.guestNet);
    if (job.options.keepStaticIp !== false) {
      if (fixed.length) {
        job.result!.network = fixed;
        this.log(job, 'info', `Static IP to carry over: ${fixed.map((n, i) => `NIC ${i + 1} ${describeNic(n)}`).join('; ')}.`);
      } else if (fromFiles(job)) {
        this.log(job, 'info', 'Imported files carry no IP settings: the new NIC starts as the guest has it configured. Set a static address by hand after the first boot if needed.');
      } else if (fromVme(job)) {
        const msg = 'IP settings are not read from a VME source. The new NIC gets another MAC address: Windows treats it as a new adapter without the old static address, so set it again after the first boot; Linux keeps its configuration when it is not bound to the MAC.';
        if (guestOsOf(vm) === 'windows') warns.push(msg); else this.log(job, 'info', msg);
      } else if (vm.powerState !== 'POWERED_ON') {
        warns.push('The VM is powered off, so its IP settings could not be read. Set the address on the new NIC by hand after the first boot.');
      } else if (!vm.guestNet?.length) {
        warns.push('VMware Tools did not report the IP settings. Set the address on the new NIC by hand after the first boot.');
      } else {
        this.log(job, 'info', 'The guest uses DHCP: nothing to carry over.');
      }
    }
    if (isSles11(vm) && job.options.slesConvert === false) warns.push('SLES 11 without the SATA/e1000 switch: the instance will most likely not boot on VirtIO. Switch it later from Toolkit, SLES 11 convert.');

    const plan = await this.plan(job.sourceId ?? 'vc', vm, job.options);
    // VME side: the datastore that holds the new volumes.
    if (typeof t.datastoreId === 'number' && t.cloudId) {
      const dsList = await this.vmeOf(job).cloudOptions(t.cloudId).then((o) => o.datastores, () => []);
      const ds = dsList.find((d) => d.id === t.datastoreId);
      const free = Number((ds?.extra as { freeBytes?: number } | undefined)?.freeBytes ?? NaN);
      const need = vm.committedBytes ?? vm.disks.reduce((x, d) => x + d.capacityBytes, 0);
      const check: SpaceCheck = { where: `VME datastore ${ds?.name ?? t.datastoreId}`, needBytes: need, freeBytes: Number.isFinite(free) ? free : undefined, verdict: 'not-checked', note: 'VME did not report free space for this datastore.' };
      if (Number.isFinite(free)) {
        check.verdict = free < need ? 'tight' : 'ok';
        check.note = `The VM uses about ${fmtGiB(need)}, ${fmtGiB(free)} free.${free < need ? ' Possibly not enough: volumes grow as the data is written.' : ''}`;
        if (free < need) warns.push(`${check.where}: ${check.note}`);
      }
      plan.space = [...(plan.space ?? []), check];
    }
    for (const c of plan.space ?? []) if (c.verdict === 'tight' && c.where.startsWith('Temp disk') && plan.workTarget === 'tempdisk') warns.push(`${c.where}: ${c.note}`);
    if (plan.estimate && !job.options.warm) {
      job.result!.estimate = plan.estimate;
      this.log(job, 'info', `Estimated duration: about ${fmtDuration(plan.estimate.seconds)} (${plan.estimate.basis}). The source VM is off for most of it.`);
    }
    if (plan.error) errors.push(plan.error);
    else if (job.options.warm && plan.transfer !== 'hotadd') {
      errors.push(plan.available.hotadd.ok
        ? 'A warm migration reads the running VM\'s snapshots with HotAdd: set the read method to Automatic or HotAdd.'
        : `A warm migration reads the running VM's snapshots with HotAdd, which is not available here: ${plan.available.hotadd.reason.replace(/\.$/, '')}. Run it as a cold migration, or fix HotAdd on the Worker page.`);
    } else {
      job.result!.transfer = plan.transfer!;
      job.result!.workTarget = plan.workTarget!;
      job.result!.readFrom = plan.readFrom;
      const where = plan.workTarget === 'tempdisk' ? 'the temporary vdisk' : `work folder ${getWorkDir()}`;
      this.log(job, 'info', `Transfer: ${TRANSFER_LABEL[plan.transfer!]} from ${plan.readFrom}, staged in ${where}.`);
      // A warm job writes every disk through the HVM host; the note about the VME image is for cold jobs.
      plan.notes.filter((n) => !(job.options.warm && /becomes the VME image/.test(n)))
        .forEach((n) => (/^The qcow2 files can grow|compression costs CPU/.test(n) ? warns.push(n) : this.log(job, 'info', n)));
      for (const c of plan.space ?? []) if (c.verdict === 'blocked') this.log(job, 'warn', `${c.where}: ${c.note}`);
    }

    const osWarn = guestOsWarning(vm);
    if (osWarn) warns.push(osWarn);
    if (vm.firmware === 'EFI') warns.push('The VM boots with EFI: make sure the VME layout or image is set to UEFI.');
    // True for every VM with a NIC, so it is a note rather than a warning.
    if (vm.nics.length) this.log(job, 'info', 'The MAC address changes on HVM. Check MAC-bound applications or licenses and static IP configuration.');

    this.log(job, 'info', `VM ${vm.name}: ${vm.guestFullName ?? vm.guestOS}, ${vm.cpu} vCPU, ${vm.memoryMiB} MiB, ${vm.disks.length} disk(s) (${vm.disks.map((d) => fmtGiB(d.capacityBytes)).join(', ')}), ${vm.nics.length} NIC, ${vm.firmware}.`);
    if (job.sizing) this.log(job, 'info', `Sizing target: ${job.sizing.note}.`);
    warns.forEach((w) => this.log(job, 'warn', w));
    if (errors.length) {
      if (errors.length > 1) errors.forEach((e) => this.log(job, 'error', e));
      throw new StepFailure(errors.join(' '));
    }
    this.setStep(job, 'preflight', { status: warns.length ? 'warning' : 'done', detail: warns.length ? `${warns.length} warning(s)` : 'OK' });
    return { vm, plan };
  }

  private async runPrecheck(job: MigrationJob, vm: VmDetail, signal: AbortSignal) {
    if (fromVme(job)) {
      this.setStep(job, 'precheck', { status: 'skipped', detail: 'VME source: the guest already runs on VME' });
      this.log(job, 'info', `No guest precheck for a VME source: the guest already boots on VME${guestOsOf(vm) === 'windows' && isWindowsLegacy(vm, job.options) ? '; Windows legacy mode still gets SATA disks and an e1000 NIC on the new instance' : ''}.`);
      return;
    }
    if (fromFiles(job)) {
      // No running VM: nothing to check in a guest. Windows still gets the VirtIO drivers injected at convert.
      const win = guestOsOf(vm) === 'windows';
      this.setStep(job, 'precheck', { status: 'skipped', detail: 'Imported files: no running VM to check' });
      this.log(job, 'warn', `No guest precheck for imported files. ${win && isWindowsLegacy(vm, job.options)
        ? 'Windows legacy mode: no VirtIO drivers; the SATA drivers are made boot-start on the converted disk and the instance gets SATA disks and an e1000 NIC.'
        : win ? 'The VirtIO drivers are injected into the converted disk (unless that option is off).'
        : 'The VirtIO modules must already be in the initramfs: run the kit in the VM before exporting it, or run Toolkit, Precheck by address on the source VM.'}`);
      return;
    }
    await this.runKitPrecheck(job, vm, signal);
    await this.checkRoles(job, vm, signal);
    const os = guestOsOf(vm);
    const run = (fn: typeof runGuestDisks) => (account: GuestAccount, fixKeys?: string[]) =>
      fn({ guest: this.deps.source(job.sourceId ?? 'vc').guest(), vm, account, fixKeys, signal });
    // Multi-disk: records the layout for the after check, and switches fstab to UUID (Linux) or the SAN policy
    // to OnlineAll (Windows) with auto-fix. nofail is never automatic: with a missing disk a database could
    // start on an empty folder.
    if (vm.disks.length > 1 && job.options.disksPrep !== false) {
      await this.runGuestPrep(job, vm, signal, {
        name: 'Multi-disk', word: 'multi-disk', toolkit: 'Toolkit, Multi-disk check', run: run(runGuestDisks),
        auto: os === 'windows' ? ['sanpolicy', 'layout'] : ['fstab', 'layout'],
        apply: !!job.options.precheckFix, offReason: 'auto-fix is off',
        keep: (res) => { job.result!.disksPrep = res; },
      });
    }
    // Older Linux: every before-phase fix leaves the VM working on VMware (the X driver and VMware Tools are
    // switched by a one-time step on the first boot outside VMware), so it does not wait for auto-fix.
    if (os === 'linux' && job.options.legacyPrep !== false) {
      await this.runGuestPrep(job, vm, signal, {
        name: 'Older Linux', word: 'older Linux', toolkit: 'Toolkit, Older Linux', run: run(runGuestLegacy),
        auto: ['firstboot', 'netrules', 'hwaddr'], apply: true, offReason: '',
        keep: (res) => { job.result!.legacyPrep = res; },
      });
    }
  }

  /** A kit script's before phase in the source VM: check, apply the automatic fixes, check again. */
  private async runGuestPrep(job: MigrationJob, vm: VmDetail, signal: AbortSignal, spec: {
    name: string; word: string; toolkit: string;
    run: (account: GuestAccount, fixKeys?: string[]) => Promise<GuestPrecheckResult>;
    auto: string[]; apply: boolean; offReason: string; keep: (res: GuestPrecheckResult) => void;
  }) {
    const mode = job.options.precheckMode ?? 'skip';
    if (mode === 'skip' || process.env.VMM_PRECHECK_CMD) return;
    const os = guestOsOf(vm);
    const account = guestAccounts.get((os === 'windows' ? job.options.guestAccountWindows : job.options.guestAccountLinux) ?? '');
    if (!account || vm.powerState !== 'POWERED_ON') {
      this.log(job, 'warn', `${spec.name} check skipped (needs the guest account and a running VM, like the precheck). Run it from ${spec.toolkit}.`);
      return;
    }
    const prior = this.getStep(job, 'precheck').detail ?? '';
    const logRun = (res: GuestPrecheckResult, fix: boolean) => {
      this.log(job, 'info', `${spec.name} ${fix ? 'fix' : 'check'} (${res.script}): OK ${res.counts.ok}, FIXED ${res.counts.fixed}, WARN ${res.counts.warn}, FAIL ${res.counts.fail}.`);
      for (const l of res.lines) {
        if (fix && l.startsWith('[FIX]')) continue;
        this.log(job, l.startsWith('[FAIL]') ? 'error' : l.startsWith('[WARN]') ? 'warn' : 'info', l);
      }
    };
    try {
      this.setStep(job, 'precheck', { detail: `${spec.name} check inside the VM...` });
      let res = await spec.run(account);
      logRun(res, false);
      const offered = (res.fixable ?? []).map((f) => f.key);
      const pick = offered.filter((k) => spec.auto.includes(k));
      if (pick.length && spec.apply && !job.options.dryRun) {
        this.setStep(job, 'precheck', { detail: `${spec.name} fixes: ${pick.join(', ')}...` });
        const fixRun = await spec.run(account, pick);
        logRun(fixRun, true);
        res = { ...(await spec.run(account)), fixed: fixRun.counts.fixed > 0 };
        logRun(res, false);
      } else if (pick.length) {
        this.log(job, 'info', `${spec.name} fixes ${job.options.dryRun ? 'a real migration would apply' : `offered (${spec.offReason})`}: ${pick.join(', ')}.`);
      }
      const rest = offered.filter((k) => !spec.auto.includes(k));
      if (rest.length) this.log(job, 'info', `${spec.name} items left for you (${spec.toolkit}): ${rest.join(', ')}.`);
      spec.keep(res);
      if (res.status === 'fail') {
        const first = res.lines.find((l) => l.startsWith('[FAIL]'))?.replace(/^\[FAIL\]\s*/, '') ?? '';
        const msg = `${spec.name} check: ${res.counts.fail} item(s) FAIL${first ? `: ${first}` : ''}`;
        if (mode === 'required') throw new StepFailure(`Precheck: ${msg}`);
        this.setStep(job, 'precheck', { status: 'warning', detail: `${prior}${prior ? '; ' : ''}${msg}` });
      } else {
        const s = this.getStep(job, 'precheck');
        this.setStep(job, 'precheck', { status: s.status === 'running' || s.status === 'done' ? (res.status === 'warn' ? 'warning' : 'done') : s.status, detail: `${prior}${prior ? '; ' : ''}${spec.word} ${res.fixed ? 'fixed, ' : ''}OK ${res.counts.ok}${res.counts.warn ? `, ${res.counts.warn} warning(s)` : ''}` });
      }
    } catch (e) {
      if (e instanceof StepFailure) throw e;
      if (signal.aborted || (e as Error).message === 'cancelled') throw new Cancelled();
      const why = e instanceof ToolsNotReady ? `${e.message} This check has no SSH or WinRM path yet: run the kit script in the VM by hand.` : (e as Error).message;
      if (mode === 'required') throw new StepFailure(`Precheck: ${spec.word} check could not run: ${why}`);
      this.log(job, 'warn', `${spec.name} check could not run (warn-only mode, job continues): ${why}`);
      this.setStep(job, 'precheck', { detail: `${prior}${prior ? '; ' : ''}${spec.word} check not run` });
    }
  }

  private async runKitPrecheck(job: MigrationJob, vm: VmDetail, signal: AbortSignal) {
    // A command set through VMM_PRECHECK_CMD keeps working as before.
    if (process.env.VMM_PRECHECK_CMD) {
      const r = await this.deps.precheck.run(vm, signal);
      if (r.status === 'fail') throw new StepFailure(`Precheck failed: ${r.detail}`);
      const status: StepStatus = r.status === 'pass' ? 'done' : 'warning';
      this.setStep(job, 'precheck', { status, detail: r.detail });
      this.log(job, status === 'done' ? 'info' : 'warn', `Precheck: ${r.detail}`);
      return;
    }

    const mode = job.options.precheckMode ?? 'skip';
    if (mode === 'skip') {
      this.setStep(job, 'precheck', { status: 'skipped', detail: 'Skipped (chosen when the job was created)' });
      this.log(job, 'warn', 'Guest precheck skipped. Make sure the VirtIO drivers were prepared by hand.');
      return;
    }
    const problem = (msg: string) => {
      if (mode === 'required') throw new StepFailure(`Precheck: ${msg}`);
      this.setStep(job, 'precheck', { status: 'warning', detail: msg });
      this.log(job, 'warn', `Precheck incomplete (warn-only mode, job continues): ${msg}`);
    };

    const os = guestOsOf(vm);
    // PowerShell 2.0 cannot run the kit, and an old Windows on legacy mode does not need its VirtIO checks.
    if (os === 'windows' && isOldWindows(vm)) {
      if (isWindowsLegacy(vm, job.options)) {
        this.setStep(job, 'precheck', { status: 'skipped', detail: 'Windows legacy mode: no VirtIO precheck needed' });
        this.log(job, 'info', 'Kit precheck not run: it needs PowerShell 3.0, and legacy mode boots on SATA and e1000, which this Windows already has drivers for.');
        return;
      }
      return problem('This Windows is older than Server 2012: the precheck needs PowerShell 3.0 or later. Turn on Windows legacy mode, or install SP1, KB4474419 and WMF 5.1 first.');
    }
    const accountId = os === 'windows' ? job.options.guestAccountWindows : job.options.guestAccountLinux;
    const account = accountId ? guestAccounts.get(accountId) : undefined;
    if (!account) return problem(`No ${os === 'windows' ? 'Windows' : 'Linux'} guest account picked. Add one on the Connections page, under Guest accounts.`);
    if (vm.powerState !== 'POWERED_ON') return problem('The source VM is powered off. Precheck runs inside the VM through VMware Tools, so the VM must be on.');

    const guest = this.deps.source(job.sourceId ?? 'vc').guest();
    const run = async (fixKeys?: string[], script?: string) => {
      const fix = !!fixKeys?.length;
      const res = await runGuestPrecheck({ guest, vm, account, fixKeys, script, signal, log: (m) => this.log(job, 'info', m) });
      this.log(job, 'info', `Precheck ${fix ? `fix [${fixKeys!.join(', ')}]` : 'check'} (${res.script}): OK ${res.counts.ok}, FIXED ${res.counts.fixed}, WARN ${res.counts.warn}, FAIL ${res.counts.fail}.`);
      for (const l of res.lines) {
        if (fix && l.startsWith('[FIX]')) continue; // items not selected; already listed after the check
        this.log(job, l.startsWith('[FAIL]') ? 'error' : l.startsWith('[WARN]') ? 'warn' : 'info', l);
      }
      return res;
    };

    let res: GuestPrecheckResult;
    let overNetwork = false;
    try {
      this.setStep(job, 'precheck', { detail: `Running precheck inside the VM as ${account.username}...` });
      try {
        res = await run();
      } catch (e) {
        if (!(e instanceof ToolsNotReady)) throw e;
        res = await this.networkPrecheck(job, vm, account, os, e.message, signal);
        overNetwork = true;
      }
      const allowed = job.options.precheckFixKeys ?? ALL_FIX_KEYS;
      const offered = (res.fixable ?? []).map((f) => f.key);
      const pick = offered.filter((k) => allowed.includes(k));
      const notPicked = offered.filter((k) => !allowed.includes(k));
      if (offered.length && overNetwork) {
        this.log(job, 'warn', `Fixes offered (${offered.join(', ')}) are not applied over ${os === 'windows' ? 'WinRM' : 'SSH'}: they run only through VMware Tools. Run the kit in the VM by hand, or make VMware Tools Guest Operations available and start the job again.`);
      } else if (offered.length) {
        if (!job.options.precheckFix) this.log(job, 'info', `The kit offers fixes: ${offered.join(', ')}. Auto-fix is off, so none were applied.`);
        else if (job.options.dryRun) this.log(job, 'info', `Dry run: fixes that a real migration would apply: ${pick.join(', ') || 'none'}${notPicked.length ? `; not picked: ${notPicked.join(', ')}` : ''}.`);
        else if (notPicked.length) this.log(job, 'info', `Fixes not picked, skipped: ${notPicked.join(', ')}.`);
      }
      if (pick.length && job.options.precheckFix && !job.options.dryRun && !overNetwork) {
        this.setStep(job, 'precheck', { detail: `Applying fixes: ${pick.join(', ')}...` });
        this.log(job, 'warn', `Applying fixes from the precheck kit: ${pick.join(', ')}.`);
        const fixRun = await run(pick, res.script);
        if (fixRun.counts.fixed > 0 && os === 'windows') {
          // Windows re-evaluates boot-start drivers at every boot: with no VirtIO controller present it writes
          // StartOverride again and the fix is undone. So no reboot here; the shutdown step follows directly.
          this.log(job, 'info', job.options.warm
            ? 'Windows is not rebooted. If it reboots on VMware before the cutover, it writes StartOverride again; the cutover clears it on the disk.'
            : 'Windows is not rebooted: booting on VMware without a VirtIO controller makes Windows write StartOverride again. The VM is shut down for migration right after the recheck.');
          res = await run();
          res.fixed = true;
        } else if (fixRun.counts.fixed > 0 && job.options.warm) {
          // A warm migration exists to keep the VM up until the cutover; the drivers take effect at the first boot on VME.
          this.log(job, 'info', 'Warm migration: the source is not rebooted after the fixes. The changed initramfs is copied by the syncs and used at the first boot on VME.');
          res = await run();
          res.fixed = true;
        } else if (fixRun.counts.fixed > 0) {
          this.setStep(job, 'precheck', { detail: 'Rebooting the VM once on VMware to confirm the fixes stick...' });
          this.log(job, 'warn', 'Rebooting the source guest (as the kit advises: after changes, reboot once and check again).');
          await this.rebootAndWait(job, guest, vm.id, signal);
          res = await run();
          res.fixed = true;
        } else {
          this.log(job, 'warn', 'The kit changed nothing (see the fix output). Reboot skipped.');
          res = { ...fixRun, output: `${res.output}\n\n==== Fix run ====\n${fixRun.output}` };
        }
      }
    } catch (e) {
      if (signal.aborted || (e as Error).message === 'cancelled') throw new Cancelled();
      return problem((e as Error).message);
    }
    job.result!.precheck = res;
    const firstFail = res.lines.find((l) => l.startsWith('[FAIL]'))?.replace(/^\[FAIL\]\s*/, '').replace(/\.$/, '');
    if (res.status === 'fail') return problem(`${res.counts.fail} item(s) FAIL${firstFail ? `: ${firstFail}` : ''}. Open the precheck output on the Jobs page.`);
    this.setStep(job, 'precheck', {
      status: res.status === 'warn' ? 'warning' : 'done',
      detail: `${res.fixed ? 'Fixed, ' : ''}OK ${res.counts.ok}${res.counts.warn ? `, ${res.counts.warn} warning(s)` : ''}${overNetwork ? ` (over ${os === 'windows' ? 'WinRM' : 'SSH'})` : ''}`,
    });
  }

  /**
   * Roles that change how a VM may move: a domain controller (USN rollback if the source comes back), Entra Connect
   * (two sync servers overwrite each other) and Pacemaker cluster nodes (shared disks, fencing).
   */
  private async checkRoles(job: MigrationJob, vm: VmDetail, signal: AbortSignal) {
    if ((job.options.precheckMode ?? 'skip') === 'skip' || process.env.VMM_PRECHECK_CMD) return;
    const os = guestOsOf(vm);
    const account = guestAccounts.get((os === 'windows' ? job.options.guestAccountWindows : job.options.guestAccountLinux) ?? '');
    if (!account || vm.powerState !== 'POWERED_ON') return;
    let roles;
    try {
      roles = await detectGuestRoles(this.deps.source(job.sourceId ?? 'vc').guest(), vm, account, signal);
    } catch (e) {
      if (signal.aborted) throw new Cancelled();
      this.log(job, 'warn', `Role check could not run: ${(e as Error).message.replace(/\.$/, '')}. If this VM is a domain controller, Entra Connect server or cluster node, stop here and read the Guide first.`);
      return;
    }
    job.result!.roles = { dc: roles.dc, dns: roles.dns, adsync: roles.adsync, cluster: roles.cluster };
    if (roles.detail.length) this.log(job, 'info', `Roles found in the guest: ${roles.detail.join(', ')}.`);
    if (roles.cluster) {
      throw new StepFailure('This VM is a Pacemaker/SBD cluster node. Moving one node while the other keeps running breaks the cluster and its shared disks. Move the cluster as a project (see the Guide, Clusters and shared disks).');
    }
    if (roles.dc) {
      if (!staticNics(vm.guestNet).length) this.log(job, 'warn', 'Domain controller without a static address read from VMware Tools: clients find it by IP. Check the address before the first boot.');
      if (job.options.keepStaticIp === false) {
        throw new StepFailure('Domain controller: "Keep the static IP" is off. Clients and DNS depend on its address; turn the option on.');
      }
      this.log(job, 'warn', 'Domain controller: after the shutdown its NICs are disconnected in vSphere, and the source must never run again next to the copy (USN rollback). For production, adding a new DC on VME and demoting this one is the safer path.');
    }
    if (roles.adsync) this.log(job, 'warn', 'Entra Connect: only one sync server may run per tenant. The sync scheduler is paused before the shutdown; turn it back on in the new VM once it is checked (Set-ADSyncScheduler -SyncCycleEnabled $true).');
  }

  private async ejectCdroms(job: MigrationJob, vm: VmDetail) {
    // Read again: the drive may have changed since the job was created.
    const fresh = await this.deps.source(job.sourceId ?? 'vc').getVm(vm.id).catch(() => vm);
    const loaded = (fresh.cdroms ?? []).filter((c) => c.media !== 'none');
    if (!loaded.length) { this.log(job, 'info', 'CD-ROM drives are already empty, nothing to eject.'); return; }
    for (const c of loaded) {
      this.setStep(job, 'shutdown', { detail: `Ejecting media from ${c.label}...` });
      try {
        await this.deps.source(job.sourceId ?? 'vc').guest().ejectCdrom(vm.id, c.key);
        this.log(job, 'info', `${c.label} ejected in VMware${c.iso ? `. Previous ISO: ${c.iso}` : ' (host drive)'}.`);
      } catch (e) {
        // A drive that stays loaded does not affect the migrated disk, so the job goes on.
        this.log(job, 'warn', `Could not eject ${c.label}: ${(e as Error).message}. Eject it in the vSphere Client if needed.`);
      }
    }
  }

  /**
   * Inject the VirtIO drivers into the converted disk with virt-v2v-in-place, then read the registry back
   * as an independent check. Only the qcow2 copy is touched. Setting Start=0 alone proved not enough:
   * Windows also needs a driver package configured for the VirtIO device, which virt-v2v provides.
   */
  private async offlineWinFix(job: MigrationJob, qcow2: string, signal: AbortSignal, sanOnline = false, at: StepId = 'convert') {
    const vs = await v2vStatus();
    if (!vs.ok) throw new StepFailure(`VirtIO driver injection cannot run: ${vs.reason}.`);
    this.setStep(job, at, { detail: 'Injecting VirtIO drivers into the converted disk (virt-v2v, 2 to 5 minutes)...' });
    this.log(job, 'info', `Injecting VirtIO drivers into the converted disk with virt-v2v. Driver source: ${describeVirtio(vs)}. The source VM is not touched.`);
    let r: V2vResult;
    try {
      r = await runV2v(qcow2, vs.source!, signal, (l) => this.log(job, 'info', `virt-v2v: ${l}`));
    } catch (e) {
      if (signal.aborted) throw new Cancelled();
      throw new StepFailure(`virt-v2v failed: ${(e as Error).message}`);
    }
    if (!r.ok) {
      job.result!.offlineFix = { status: 'fail', method: 'virt-v2v', changes: [], warnings: [], error: r.error, virtio: describeVirtio(vs) };
      throw new StepFailure(`virt-v2v could not inject the VirtIO drivers: ${r.error}. ${at === 'convert' ? 'The image was not uploaded' : 'Nothing was sent to the instance'}; power the source VM back on with the rollback button.`);
    }

    // virt-v2v sets Start=0 but leaves StartOverride, which Windows honors: a VM that booted on VMware after
    // the driver install keeps the driver disabled at boot. The registry pass removes it and reads the hive back.
    this.setStep(job, at, { detail: 'Aligning boot registry settings on the converted disk...' });
    let fix: WinFixResult;
    try {
      // With data disks, the SAN policy also goes to OnlineAll, so they do not come up Offline on VME.
      fix = await runWinFix(qcow2, signal, () => {}, false, sanOnline);
    } catch (e) {
      if (signal.aborted) throw new Cancelled();
      throw new StepFailure(`Boot registry alignment failed: ${(e as Error).message}`);
    }
    for (const c of fix.changes ?? []) this.log(job, 'info', `Registry fixed: ${c}.`);
    for (const w of fix.warnings ?? []) this.log(job, 'warn', w);
    const ready = fix.ready ?? [];
    job.result!.offlineFix = { status: fix.status, method: 'virt-v2v', changes: fix.changes ?? [], warnings: fix.warnings ?? [], ready, error: fix.error, virtio: describeVirtio(vs) };
    if (fix.status === 'fail' || !ready.includes('viostor')) {
      throw new StepFailure(`viostor is not boot-start on the converted disk${fix.error ? `: ${fix.error}` : ''}. ${at === 'convert' ? 'The image was not uploaded' : 'Nothing was sent to the instance'}; power the source VM back on with the rollback button.`);
    }
    this.log(job, 'info', `VirtIO drivers injected, ${ready.join(', ')} boot-start (read back from the disk). On first boot in VME, Windows installs the other drivers and qemu-guest-agent and may restart a few times.`);
    if (r.uefi && job.result) this.log(job, 'info', 'virt-v2v: this disk needs UEFI in VME.');
  }

  /**
   * On the converted system disk: inbox SATA drivers boot-start (Windows legacy mode), and the static IP of the source
   * VM put back for the new NIC. A failed IP step is a warning: the address can be set by hand; a failed legacy step is not.
   */
  private async prepareGuest(job: MigrationJob, vm: VmDetail, qcow2: string, legacy: boolean, signal: AbortSignal, at: StepId = 'convert') {
    const nics = job.options.keepStaticIp !== false ? job.result?.network ?? [] : [];
    if (!legacy && !nics.length) return;
    const avail = await winfixAvailable();
    if (!avail.ok) {
      if (legacy) throw new StepFailure(`Windows legacy mode cannot prepare the disk: ${avail.reason}.`);
      this.log(job, 'warn', `Static IP not carried over: ${avail.reason}. Set the address by hand after the first boot.`);
      return;
    }
    this.setStep(job, at, { detail: `${legacy ? 'Making the SATA drivers boot-start' : ''}${legacy && nics.length ? ' and ' : ''}${nics.length ? 'carrying over the static IP' : ''}...` });
    try {
      const r = await runGuestNet(qcow2, { nics, legacy, os: guestOsOf(vm) }, signal, () => {});
      for (const c of r.changes) this.log(job, 'info', `Converted disk: ${c}.`);
      for (const w of r.warnings) this.log(job, 'warn', w);
      if (r.status === 'fail') throw new Error(r.error ?? 'unknown error');
      if (legacy) job.result!.legacyBus = true;
      if (nics.length) {
        job.result!.networkApplied = r.changes.length ? (guestOsOf(vm) === 'windows' ? 'Set by a first-boot service in Windows' : 'Linux configuration adjusted on the disk') : 'Nothing needed changing';
        this.log(job, 'info', 'After the first boot, check the address on the new NIC. If it is wrong, the source settings are in this log.');
      }
    } catch (e) {
      if (signal.aborted) throw new Cancelled();
      if (legacy) throw new StepFailure(`Windows legacy mode: preparing the disk failed: ${(e as Error).message}. ${at === 'convert' ? 'The image was not uploaded' : 'Nothing was sent to the instance'}; power the source VM back on with the rollback button.`);
      this.log(job, 'warn', `Static IP not carried over: ${(e as Error).message}. Set it by hand after the first boot.`);
    }
  }

  /** Reboot through VMware Tools and wait until Guest Operations answer again. */
  private async rebootAndWait(job: MigrationJob, guest: ReturnType<SourceApi['guest']>, vmId: string, signal: AbortSignal) {
    await guest.reboot(vmId);
    const wait = async (want: boolean, ms: number) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (signal.aborted) throw new Cancelled();
        const st = await guest.status(vmId).catch(() => ({ toolsRunning: false, opsReady: false }));
        if ((st.toolsRunning && st.opsReady) === want) return true;
        await new Promise((r) => setTimeout(r, config.mock ? 300 : want ? 5000 : 2000));
      }
      return false;
    };
    await wait(false, 3 * 60_000);
    if (!(await wait(true, 20 * 60_000))) throw new StepFailure('The VM did not come back (VMware Tools) within 20 minutes of the reboot. Check the VM console in vCenter.');
    this.log(job, 'info', 'The source VM is back up after the reboot.');
  }

  private async shutdown(job: MigrationJob, vm: VmDetail, signal: AbortSignal) {
    if (fromFiles(job)) {
      this.setStep(job, 'shutdown', { status: 'skipped', detail: 'Imported files: no source VM to shut down' });
      return;
    }
    if (fromVme(job)) return this.shutdownVme(job, vm, signal);
    const src = this.deps.source(job.sourceId ?? 'vc');
    if (job.result?.roles?.adsync && job.options.pauseEntraSync !== false) {
      const account = guestAccounts.get(job.options.guestAccountWindows ?? '');
      this.setStep(job, 'shutdown', { detail: 'Pausing the Entra Connect sync scheduler...' });
      try {
        if (!account) throw new Error('no Windows guest account picked');
        job.result.entraPaused = await pauseEntraSync(src.guest(), vm, account, signal);
        this.log(job, job.result.entraPaused ? 'info' : 'warn', job.result.entraPaused ? 'Entra Connect sync scheduler paused (SyncCycleEnabled False).' : 'Entra Connect still reports SyncCycleEnabled True.');
      } catch (e) {
        if (signal.aborted) throw new Cancelled();
        throw new StepFailure(`Could not pause the Entra Connect sync scheduler: ${(e as Error).message}. Pause it by hand (Set-ADSyncScheduler -SyncCycleEnabled $false), or untick that option, then Retry.`);
      }
    }
    // The ISO is ejected only once the VM is off: a running Linux guest can lock the CD-ROM, and vSphere then
    // pauses the whole VM on an "override the lock?" question (FM-TestSUSE, 2026-11-28).
    let state = await src.getPowerState(vm.id);
    if (state === 'POWERED_OFF') {
      if (job.options.ejectCdrom) await this.ejectCdroms(job, vm);
      this.setStep(job, 'shutdown', { status: 'skipped', detail: 'VM already powered off' });
      return;
    }
    this.log(job, 'info', 'Sending a guest shutdown to the source VM...');
    try {
      await src.shutdownGuest(vm.id);
    } catch (e) {
      this.log(job, 'warn', `Guest shutdown refused (${(e as Error).message}). VMware Tools may not be running.`);
    }
    const deadline = Date.now() + job.options.shutdownTimeoutSec * 1000;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Cancelled();
      state = await src.getPowerState(vm.id);
      if (state === 'POWERED_OFF') break;
      const left = Math.round((deadline - Date.now()) / 1000);
      this.setStep(job, 'shutdown', { detail: `Waiting for the VM to power off... (${left} s)` });
      await new Promise((r) => setTimeout(r, config.mock ? 500 : 5000));
    }
    if (state !== 'POWERED_OFF') {
      if (!job.options.allowHardStop) throw new StepFailure(`The VM is still on after ${job.options.shutdownTimeoutSec} seconds. Shut it down yourself, then Retry.`);
      this.log(job, 'warn', 'Guest shutdown timed out, forcing power off.');
      await src.powerOff(vm.id);
    }
    job.result!.sourcePoweredOff = true;
    this.setStep(job, 'shutdown', { detail: 'Source VM powered off' });
    this.log(job, 'info', 'The source VM is powered off.');
    if (job.options.ejectCdrom) await this.ejectCdroms(job, vm);
    if (job.result!.roles?.dc) {
      try {
        const n = await src.workerOps().setNicsConnected(vm.id, false);
        job.result!.sourceNicsDisconnected = true;
        this.log(job, 'info', `Domain controller: ${n} NIC(s) of the source VM disconnected in vSphere (also at power-on).`);
      } catch (e) {
        this.log(job, 'warn', `Could not disconnect the source VM's NICs: ${(e as Error).message}. Untick "Connected" and "Connect at power on" in vSphere yourself.`);
      }
    }
  }

  private workerRef(job: MigrationJob) {
    const sourceId = job.sourceId ?? 'vc';
    const w = worker.get(sourceId);
    if (!w) throw new StepFailure('The worker VM has not been detected for this connection.');
    return { sourceId, w, ops: this.deps.source(sourceId).workerOps() };
  }

  private newLease(job: MigrationJob, l: Omit<DiskLease, 'id' | 'jobId' | 'createdAt' | 'bootId'>, ctx: RunCtx): DiskLease {
    const lease: DiskLease = { ...l, id: crypto.randomUUID().slice(0, 8), jobId: job.id, createdAt: now(), bootId: bootId() };
    leases.add(lease);
    ctx.leaseIds.push(lease.id);
    return lease;
  }

  private workerLocks = new Map<string, Promise<unknown>>();

  /** One attach at a time per worker: slot choice, attach and detection must not interleave between jobs. */
  private withWorkerLock<T>(moref: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.workerLocks.get(moref) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    this.workerLocks.set(moref, run.catch(() => {}));
    return run;
  }

  /**
   * Attach a disk to the worker and find it in Linux by its SCSI address (vSphere unit = Linux target).
   * Matching by address instead of size means two disks of the same size cannot be confused, and a stale
   * device left on that address (LSI Logic never reports removals) is cleared first.
   */
  /** VME source: stop through VME, wait for the domain to be shut off on its node, power it off there if allowed. */
  private async shutdownVme(job: MigrationJob, vm: VmDetail, signal: AbortSignal) {
    const src = this.deps.source(job.sourceId!) as VmeSource;
    const dom = await src.findDomain(vm.name);
    const off = async () => (await dom.api.domState(dom.name)) === 'shut off';
    if (await off()) {
      this.setStep(job, 'shutdown', { status: 'skipped', detail: 'Instance already stopped' });
      return;
    }
    if (!job.options.allowShutdown) throw new StepFailure('The source instance is running and "Allow shutdown" is not ticked. Stop it in VME Manager, or tick that option, then Retry.');
    this.setStep(job, 'shutdown', { detail: `Stopping instance "${vm.name}" through VME...` });
    this.log(job, 'info', `Stopping source instance "${vm.name}" through VME (domain "${dom.name}" on ${dom.api.conn.host}).`);
    await src.shutdownGuest(vm.id);
    const until = Date.now() + (config.mock ? 5000 : job.options.shutdownTimeoutSec * 1000);
    while (Date.now() < until) {
      if (signal.aborted) throw new Cancelled();
      if (await off().catch(() => false)) {
        job.result!.sourcePoweredOff = true;
        this.setStep(job, 'shutdown', { status: 'done', detail: 'Instance stopped' });
        this.log(job, 'info', 'Source instance stopped.');
        return;
      }
      await new Promise((r) => setTimeout(r, config.mock ? 500 : 5000));
    }
    if (!job.options.allowHardStop) throw new StepFailure(`The source instance did not stop within ${job.options.shutdownTimeoutSec} s. Stop it in VME Manager, or allow power off, then Retry.`);
    this.log(job, 'warn', `The source instance did not stop within ${job.options.shutdownTimeoutSec} s; powering off domain "${dom.name}" on ${dom.api.conn.host} (virsh destroy).`);
    await dom.api.destroy(dom.name);
    if (!(await off())) throw new StepFailure(`Domain "${dom.name}" on ${dom.api.conn.host} is still not shut off. Stop it in VME Manager, then Retry.`);
    job.result!.sourcePoweredOff = true;
    this.setStep(job, 'shutdown', { status: 'done', detail: 'Instance powered off' });
  }

  private async attachToWorker(
    job: MigrationJob, kind: DiskLease['kind'], sizeBytes: number, ctx: RunCtx, signal: AbortSignal,
    attach: (slot: ScsiSlot, info: WorkerVmInfo) => Promise<{ key: number; fileName: string }>,
  ): Promise<{ dev: string; lease: DiskLease; fileName: string }> {
    const { sourceId, w, ops } = this.workerRef(job);
    return this.withWorkerLock(w.moref, async () => {
      const info = await ops.workerInfo(w.moref);
      const pick = config.mock ? (info.freeSlots[0] ? { slot: info.freeSlots[0], host: null } : null) : await this.pickSlot(job, info);
      if (!pick) throw new StepFailure('No free SCSI slot on the worker VM.');
      const before = config.mock || pick.host !== null ? [] : await listScsiDisks();
      const created = await attach(pick.slot, info);
      const addr = pick.host !== null ? `${pick.host}:0:${pick.slot.unitNumber}:0` : undefined;
      const lease = this.newLease(job, { kind, sourceId, workerMoref: w.moref, deviceKey: created.key, fileName: created.fileName, scsiAddr: addr }, ctx);
      let dev: string;
      if (pick.host !== null) {
        dev = await waitForDiskAt(pick.host, pick.slot.unitNumber, sizeBytes, signal);
      } else {
        const found = await waitForNewDisk(before, pick.slot.unitNumber, sizeBytes, signal);
        dev = found.name;
        leases.update(lease.id, { scsiAddr: found.addr });
      }
      leases.update(lease.id, { linuxDev: dev });
      this.log(job, 'info', `The disk shows up in Linux as /dev/${dev}${addr ? ` (${addr})` : ''}.`);
      return { dev, lease, fileName: created.fileName };
    });
  }

  /** Free slot whose Linux address is empty, after dropping stale devices the mapping is sure about. */
  private async pickSlot(job: MigrationJob, info: WorkerVmInfo): Promise<{ slot: ScsiSlot; host: number | null } | null> {
    const plan = planAttach(info, await listScsiDisks(), vmwareScsiHosts(), diskInUse);
    if (!plan) return null;
    for (const d of plan.staleInUse) {
      this.log(job, 'warn', `/dev/${d.name} (${scsiAddr(d)}) is not in vSphere but Linux still uses it (mount or LVM). Left alone; that slot is skipped.`);
    }
    for (const d of plan.stale) {
      await deleteScsiDevice(scsiAddr(d));
      this.log(job, 'warn', `/dev/${d.name} (${scsiAddr(d)}) is gone from vSphere (stale device from a detached disk). Removed from Linux.`);
    }
    const slot = info.freeSlots.find((x) => x.controllerKey === plan.slot.controllerKey && x.unitNumber === plan.slot.unitNumber)!;
    if (plan.host === null) this.log(job, 'warn', `${slot.controller} cannot be mapped to a Linux SCSI host. Looking for a new disk at target ${slot.unitNumber}.`);
    else if (plan.guess) this.log(job, 'warn', `${slot.controller} mapped to SCSI host ${plan.host} by bus order (best guess).`);
    return { slot, host: plan.host };
  }

  private async createTempDisk(job: MigrationJob, plan: TransferPlan, ctx: RunCtx, signal: AbortSignal): Promise<string> {
    const { w, ops } = this.workerRef(job);
    const ds = worker.tempDiskDatastore();
    if (!ds) throw new StepFailure('No datastore picked for the temporary vdisk.');
    // Room for ext4 metadata on top of the planned need; thin, so unused space costs nothing.
    const size = Math.ceil((plan.needBytes + 2 * GiB) / (1024 * 1024)) * 1024 * 1024;
    this.setStep(job, 'download', { detail: `Creating a ${fmtGiB(size)} temporary vdisk on ${ds}...` });
    const { dev, lease, fileName } = await this.attachToWorker(job, 'tempdisk', size, ctx, signal, async (slot, info) => {
      this.log(job, 'info', `Creating a ${fmtGiB(size)} thin vdisk on ${ds} for worker ${info.name} (${slot.controller}, unit ${slot.unitNumber}).`);
      return ops.createDisk(w.moref, ds, size, slot);
    });
    const created = { fileName };
    const mountPath = path.join(config.dataDir, 'scratch', job.id);
    leases.update(lease.id, { mountPath });
    this.setStep(job, 'download', { detail: `Formatting and mounting /dev/${dev}...` });
    await formatAndMount(dev, mountPath);
    ctx.tempdisk = lease.id;
    job.result!.workTarget = 'tempdisk';
    this.log(job, 'info', `Temporary vdisk ${created.fileName} ready at ${mountPath} (/dev/${dev}).`);
    return mountPath;
  }

  /**
   * Read and convert every disk, one at a time: the download and convert steps stay open until the last disk.
   * A HotAdd source disk is detached right after its convert, so the source VM is unlocked as early as possible.
   */
  private async readDisks(job: MigrationJob, vm: VmDetail, plan: TransferPlan, ctx: RunCtx, outer: AbortSignal): Promise<string[]> {
    let signal = outer;
    let phase: StepId = 'download';
    // The space watch aborts only the disk work, so the job fails with its reason instead of "cancelled".
    const inner = new AbortController();
    const onOuter = () => inner.abort();
    outer.addEventListener('abort', onOuter, { once: true });
    const fail = (e: unknown) => {
      if (ctx.spaceStop) {
        this.setStep(job, phase, { status: 'failed', endedAt: now(), detail: ctx.spaceStop });
        return new StepFailure(ctx.spaceStop);
      }
      const aborted = (e as Error).name === 'AbortError' || (e as Error).message === 'cancelled' || e instanceof Cancelled;
      this.setStep(job, phase, { status: 'failed', endedAt: now(), detail: aborted ? 'Cancelled' : (e as Error).message });
      return aborted ? new Cancelled() : e;
    };
    let watch: NodeJS.Timeout | undefined;
    this.setStep(job, 'download', { status: 'running', startedAt: now(), progress: undefined });
    try {
      if (plan.workTarget === 'tempdisk') {
        ctx.workDir = await this.createTempDisk(job, plan, ctx, inner.signal);
        watch = this.watchDatastore(job, ctx, inner);
      }
      signal = inner.signal;
      fs.mkdirSync(ctx.workDir, { recursive: true });
      const out: string[] = [];
      const n = vm.disks.length;
      for (let i = 0; i < n; i++) {
        const tag = n > 1 ? `Disk ${i + 1} of ${n}: ` : '';
        if (n > 1) this.log(job, 'info', `${tag}${vm.disks[i].label}, ${fmtGiB(vm.disks[i].capacityBytes)}, ${vm.disks[i].vmdkFile}.`);
        phase = 'download';
        const dl = this.getStep(job, 'download');
        if (dl.status !== 'skipped') this.setStep(job, 'download', { status: 'running', progress: undefined });
        const source = await this.acquire(job, vm, i, plan, ctx, signal, tag);
        phase = 'convert';
        if (i === 0) this.setStep(job, 'convert', { status: 'running', startedAt: now(), progress: undefined });
        out.push(await this.convert(job, vm, i, source, ctx, signal, tag));
        await this.releaseJobLeases(job, ctx, 'hotadd');
      }
      for (const id of ['download', 'convert'] as const) {
        const st = this.getStep(job, id);
        this.setStep(job, id, { status: st.status === 'running' ? 'done' : st.status, endedAt: now() });
      }
      ctx.converted = true;
      return out;
    } catch (e) {
      throw fail(e);
    } finally {
      if (watch) clearInterval(watch);
      outer.removeEventListener('abort', onOuter);
    }
  }

  /** Stop the convert before the temp disk's datastore fills up: at 100%, ESXi pauses every VM on it that writes. */
  private watchDatastore(job: MigrationJob, ctx: RunCtx, inner: AbortController) {
    const ds = worker.tempDiskDatastore();
    const src = this.deps.source(job.sourceId ?? 'vc');
    const stopAt = engineSettings.get().datastoreStopPercent;
    let warned = false;
    return setInterval(() => {
      void src.listDatastores().then((list) => {
        const d = list.find((x) => x.name === ds);
        if (!d?.freeBytes || !d.capacityBytes || inner.signal.aborted) return;
        const pct = (d.freeBytes / d.capacityBytes) * 100;
        if (pct < stopAt) {
          ctx.spaceStop = `Datastore ${ds} is down to ${pct.toFixed(1)}% free (${fmtGiB(d.freeBytes)}). The job stopped before the datastore fills up; the temporary vdisk is removed. Pick a datastore with more room on the Storage page, or use a work folder.`;
          this.log(job, 'error', ctx.spaceStop);
          inner.abort();
        } else if (pct < stopAt * 2 && !warned) {
          warned = true;
          this.log(job, 'warn', `Datastore ${ds} is at ${pct.toFixed(1)}% free. The job stops at ${stopAt}%.`);
        }
      }, () => {});
    }, config.mock ? 2000 : 60_000);
  }

  /** Make one source disk readable by the convert step. */
  private async acquire(job: MigrationJob, vm: VmDetail, idx: number, plan: TransferPlan, ctx: RunCtx, signal: AbortSignal, tag = ''): Promise<DiskSource> {
    const disk = vm.disks[idx];
    const src = this.deps.source(job.sourceId ?? 'vc');
    const reader = (job.options.directHost !== false && src.conn.kind === 'vcenter' ? this.directHostFor(vm) : null) ?? src;

    if (plan.transfer === 'mount') return { kind: 'file', path: await this.readFromMount(job, disk.path, datastoreAccess.get(disk.datastore)!.mountPath, tag) };

    if (plan.transfer === 'ssh') return this.copyFromHvm(job, vm, idx, ctx, signal, tag);

    if (plan.transfer === 'file') {
      const r = findItem(vm.id);
      const { input, format } = diskInput(r, idx);
      this.setStep(job, 'download', { status: 'skipped', detail: `${tag}read in place from the import library` });
      this.log(job, 'info', `${tag}${disk.vmdkFile} read in place${format === 'json' ? ' from inside the OVA (no unpacking)' : ''}.`);
      return { kind: 'file', path: input, format };
    }

    if (plan.transfer === 'hotadd') {
      const { w, ops } = this.workerRef(job);
      const { dev } = await this.attachToWorker(job, 'hotadd', disk.capacityBytes, ctx, signal, async (slot, info) => {
        if (!info.hostDatastores.includes(disk.datastore)) throw new StepFailure(`The worker host (${info.host}) no longer sees datastore ${disk.datastore}.`);
        this.setStep(job, 'download', { detail: `${tag}attaching the disk to the worker (${slot.controller}, unit ${slot.unitNumber})...` });
        this.log(job, 'info', `HotAdd: attaching ${disk.vmdkFile} to ${info.name} (${slot.controller}, unit ${slot.unitNumber}) as independent-nonpersistent. Writes to it are discarded; the source VMDK does not change.`);
        return { key: await ops.attachExisting(w.moref, disk.vmdkFile, slot), fileName: disk.vmdkFile };
      });
      await setReadOnly(dev);
      this.setStep(job, 'download', { progress: 100, detail: `${tag}attached as /dev/${dev} (read-only)` });
      this.log(job, 'info', `Source disk visible as /dev/${dev}, set read-only.`);
      return { kind: 'device', dev };
    }

    const descName = path.basename(disk.path);
    const descFile = path.join(ctx.workDir, descName);
    await reader.downloadFile(vm.datacenter, disk.datastore, disk.path, descFile, () => {}, signal);
    const desc = parseVmdkDescriptor(fs.readFileSync(descFile, 'utf8'));
    if (!desc) throw new StepFailure(`${descName} is not a text VMDK descriptor (monolithic sparse?). Not supported.`);
    const bad = desc.extents.filter((x) => !SUPPORTED_EXTENT_TYPES.has(x.type));
    if (bad.length || !desc.extents.length) {
      throw new StepFailure(`Extent type ${bad.map((b) => b.type).join(', ') || '(empty)'} is not supported (createType=${desc.createType}). vSAN and vVol need another engine.`);
    }
    const dir = path.posix.dirname(disk.path);
    const remoteOf = (file: string) => (dir === '.' ? file : `${dir}/${file}`);

    if (plan.transfer === 'stream') {
      if (desc.extents.length === 1) {
        const fa = reader.fileAccess(vm.datacenter, disk.datastore, remoteOf(desc.extents[0].file));
        this.setStep(job, 'download', { progress: 100, detail: `${tag}streaming from ${reader.conn.host}` });
        this.log(job, 'info', `Stream: ${remoteOf(desc.extents[0].file)} read from ${reader.conn.host} and converted on the fly.`);
        return { kind: 'http', fa };
      }
      if ((job.options.transfer ?? 'auto') !== 'auto') throw new StepFailure(`The disk has ${desc.extents.length} extents; Stream only handles single-file disks. Use Export.`);
      this.log(job, 'warn', `The disk has ${desc.extents.length} extents, switching to Export.`);
      job.result!.transfer = 'export';
    }

    const total = desc.extents.reduce((s, x) => s + x.sectors * 512, 0);
    const rate = rateMeter();
    let before = 0;
    for (const ext of desc.extents) {
      const remote = remoteOf(ext.file);
      this.log(job, 'info', `Downloading ${remote} (${fmtGiB(ext.sectors * 512)}) from ${reader.conn.host}`);
      const got = await reader.downloadFile(vm.datacenter, disk.datastore, remote, path.join(ctx.workDir, ext.file), (done) => {
        const d = before + done;
        this.setStep(job, 'download', { progress: Math.min(99, (d / total) * 100), detail: tag + [`${fmtGiB(d)} / ${fmtGiB(total)}`, fmtRate(rate(d))].filter(Boolean).join(', ') });
      }, signal);
      before += got;
    }
    this.setStep(job, 'download', { progress: 100, detail: `${tag}${fmtGiB(total)}` });
    return { kind: 'file', path: descFile };
  }

  /** Datastore mounted on the worker: point qemu-img at the files in place, no copy. */
  /** VME source: copy one volume of the shut-off domain into the work folder, as it is (qcow2 or raw). */
  private async copyFromHvm(job: MigrationJob, vm: VmDetail, idx: number, ctx: RunCtx, signal: AbortSignal, tag = ''): Promise<DiskSource> {
    const disk = vm.disks[idx];
    const src = this.deps.source(job.sourceId!) as VmeSource;
    const dom = await src.findDomain(vm.name);
    const state = await dom.api.domState(dom.name);
    if (state !== 'shut off') throw new StepFailure(`Domain "${dom.name}" on ${dom.api.conn.host} is "${state}". Its disks are read only while it is shut off; stop the instance, then Retry.`);
    const info = await dom.api.imageInfo(disk.path);
    if (info.backingFile) throw new StepFailure(`${disk.path} has a backing file (${info.backingFile}): the volume holds only changes. Remove the snapshots in VME Manager first.`);
    const format = info.format === 'qcow2' ? 'qcow2' : 'raw';
    const local = path.join(ctx.workDir, `${job.id}-src-${idx}.${format}`);
    job.result!.sourceHost = dom.api.conn.host;
    this.log(job, 'info', `${tag}Copying ${disk.path} (${format}) from ${dom.api.conn.host}...`);
    const rate = rateMeter();
    const bytes = await dom.api.readDisk(disk.path, local, (done, total) => {
      this.setStep(job, 'download', { progress: total ? (done / total) * 100 : undefined, detail: tag + [`${fmtGiB(done)} / ${fmtGiB(total)}`, fmtRate(rate(done))].filter(Boolean).join(', ') });
    }, signal);
    this.log(job, 'info', `${tag}Copied ${fmtGiB(bytes)} from ${dom.api.conn.host}.`);
    return { kind: 'file', path: local, format };
  }

  private async readFromMount(job: MigrationJob, diskPath: string, mountPath: string, tag = ''): Promise<string> {
    const descFile = path.join(mountPath, diskPath);
    if (config.mock) {
      this.setStep(job, 'download', { status: 'skipped', detail: `${tag}read in place from ${descFile}` });
      this.log(job, 'info', `Disk read in place from mount ${descFile} (no download).`);
      return descFile;
    }
    if (!fs.existsSync(descFile)) throw new StepFailure(`${descFile} not found. The datastore mount may have dropped.`);
    const desc = parseVmdkDescriptor(fs.readFileSync(descFile, 'utf8'));
    if (!desc) throw new StepFailure(`${descFile} is not a text VMDK descriptor. Not supported.`);
    const bad = desc.extents.filter((x) => !SUPPORTED_EXTENT_TYPES.has(x.type));
    if (bad.length || !desc.extents.length) throw new StepFailure(`Extent type ${bad.map((b) => b.type).join(', ') || '(empty)'} is not supported.`);
    const dir = path.dirname(descFile);
    for (const ext of desc.extents) {
      if (!fs.existsSync(path.join(dir, ext.file))) throw new StepFailure(`Extent ${ext.file} not found in ${dir}.`);
    }
    const total = desc.extents.reduce((s, x) => s + x.sectors * 512, 0);
    this.setStep(job, 'download', { status: 'skipped', detail: `${tag}read in place from the mount (${fmtGiB(total)})` });
    this.log(job, 'info', `Disk read in place from ${descFile} (${fmtGiB(total)}), no download.`);
    return descFile;
  }

  private async convert(job: MigrationJob, vm: VmDetail, idx: number, source: DiskSource, ctx: RunCtx, signal: AbortSignal, tag = ''): Promise<string> {
    const out = path.join(ctx.workDir, qcowName(job, idx));
    const cap = vm.disks[idx].capacityBytes;
    const rate = rateMeter();
    const progress = (pct: number) => {
      const bytes = (pct / 100) * cap;
      const r = source.kind === 'file' ? '' : fmtRate(rate(bytes));
      this.setStep(job, 'convert', { progress: pct, detail: tag + [`${pct.toFixed(0)}%`, `${fmtGiB(bytes)} / ${fmtGiB(cap)}`, r].filter(Boolean).join(', ') });
    };
    const compress = job.options.compress ?? 'off';
    if (compress !== 'off' && idx === 0) this.log(job, 'info', `qcow2 compressed (${compress}).`);
    if (source.kind === 'http') await this.deps.converter.fromHttp(source.fa, out, progress, signal, compress);
    else if (source.kind === 'device') await this.deps.converter.toQcow2(`/dev/${source.dev}`, out, progress, signal, 'raw', compress);
    else await this.deps.converter.toQcow2(source.path, out, progress, signal, source.format ?? 'vmdk', compress);
    const info = await this.deps.converter.info(out);
    this.setStep(job, 'convert', { progress: 100, detail: `${tag}qcow2 ${fmtGiB(info.actualSize)} used of ${fmtGiB(info.virtualSize)}` });
    this.log(job, 'info', `Convert finished: ${path.basename(out)} (${fmtGiB(info.actualSize)} / ${fmtGiB(info.virtualSize)}).`);
    if (Math.abs(info.virtualSize - cap) > 1024 * 1024 && !config.mock) {
      throw new StepFailure(`The qcow2 virtual size (${fmtGiB(info.virtualSize)}) does not match the source disk (${fmtGiB(cap)}).`);
    }
    // Drivers live on the system disk only; data disks are copied as they are.
    const legacy = isWindowsLegacy(vm, job.options);
    if (idx === 0 && guestOsOf(vm) === 'windows' && job.options.offlineFix !== false && !legacy && !fromVme(job)) {
      await this.offlineWinFix(job, out, signal, vm.disks.length > 1);
      this.setStep(job, 'convert', { detail: `${tag}qcow2 ${fmtGiB(info.actualSize)} used of ${fmtGiB(info.virtualSize)}, VirtIO drivers injected` });
    }
    if (idx === 0) {
      await this.prepareGuest(job, vm, out, legacy, signal);
      const extra = [job.result?.offlineFix ? 'VirtIO drivers injected' : '', job.result?.legacyBus ? 'SATA drivers boot-start' : '', job.result?.networkApplied && job.result.networkApplied !== 'Nothing needed changing' ? 'static IP prepared' : ''].filter(Boolean);
      this.setStep(job, 'convert', { detail: `${tag}qcow2 ${fmtGiB(info.actualSize)} used of ${fmtGiB(info.virtualSize)}${extra.length ? `, ${extra.join(', ')}` : ''}` });
    }
    // Raw extents are no longer needed and can be as big as the disk.
    if (!job.options.keepWorkFiles) {
      for (const f of fs.readdirSync(ctx.workDir)) if (f.endsWith('.vmdk') || f.startsWith(`${job.id}-src-`)) fs.rmSync(path.join(ctx.workDir, f), { force: true });
    }
    return out;
  }

  private async upload(job: MigrationJob, vm: VmDetail, qcow2: string, signal: AbortSignal) {
    const vme = this.vmeOf(job);
    const imageName = `${vm.name}-mig-${job.id}`;
    const id = await vme.createVirtualImage(imageName, vm, isWindowsLegacy(vm, job.options));
    job.result!.virtualImageId = id;
    this.log(job, 'info', `Virtual image "${imageName}" created (#${id}). Uploading qcow2...`);
    const rate = rateMeter();
    // After the last byte VME stores the file before it answers; for a large image that answer can take hours.
    // Its image status says when it is done, so the job does not have to hold the request open until then.
    const req = new AbortController();
    const onAbort = () => req.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let sent = false;
    let stored = false;
    const poll = (async () => {
      const t0 = Date.now();
      let lastLog = Date.now();
      while (!req.signal.aborted) {
        await new Promise((r) => setTimeout(r, config.mock ? 500 : 30_000));
        if (!sent || req.signal.aborted) continue;
        const st = await vme.getVirtualImage(id).catch(() => ({ status: undefined }));
        if (st.status && /^(active|saved|ready|available)$/i.test(st.status)) { stored = true; req.abort(); return; }
        if (st.status && /fail|error/i.test(st.status)) return;
        if (Date.now() - lastLog > 10 * MINUTE()) {
          lastLog = Date.now();
          this.log(job, 'info', `VME is still storing the image (status ${st.status ?? 'unknown'}, ${fmtDuration((Date.now() - t0) / 1000)} so far).`);
        }
      }
    })();
    try {
      let announced = false;
      await vme.uploadVirtualImage(id, qcow2, (done, total) => {
        if (done >= total) {
          sent = true;
          // Bytes are sent; VME still has to store the file before it answers.
          this.setStep(job, 'upload', { progress: 99, detail: 'Data sent, waiting for VME to process the image...' });
          if (!announced) { announced = true; this.log(job, 'info', 'All data sent. Waiting for VME Manager to finish processing the image (can take a few minutes).'); }
          return;
        }
        this.setStep(job, 'upload', { progress: Math.min(99, (done / total) * 100), detail: [`${fmtGiB(done)} / ${fmtGiB(total)}`, fmtRate(rate(done))].filter(Boolean).join(', ') });
      }, req.signal).catch((e) => { if (!stored) throw e; });
      if (stored) this.log(job, 'info', `Image #${id} reports Active in VME; not waiting for the upload request to close.`);
      else this.log(job, 'info', `Image #${id} upload finished.`);
    } catch (e) {
      await vme.deleteVirtualImage(id).catch(() => {});
      job.result!.virtualImageId = undefined;
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!req.signal.aborted) req.abort();
      await poll.catch(() => {});
    }
    this.setStep(job, 'upload', { progress: 100, detail: `Image #${id}` });
  }

  private async provision(job: MigrationJob, vm: VmDetail, signal: AbortSignal) {
    const vme = this.vmeOf(job);
    const name = instanceNameFor(vm.name, job.options);
    const rootSizeGB = Math.ceil(vm.disks[0].capacityBytes / GiB);
    const dataVolumes = dataVolumesOf(vm);
    const work = hostWork(vm, job.options);
    let devices: LegacyDevices | undefined;
    if (work.sles || work.legacy) {
      // Asking VME for SATA and e1000 up front means the first boot is already on them; the host step stays as the fallback.
      devices = await vme.legacyDevices(job.target.cloudId, job.target.layoutId).catch((e: Error) => {
        this.log(job, 'warn', `VME device types not readable (${e.message.replace(/\.$/, '')}); VME creates the instance with VirtIO and the host step switches it.`);
        return undefined;
      });
      if (devices) {
        const sata = !!devices.sataControllerTypeId && 1 + dataVolumes.length <= SATA_PORTS;
        const nic = !!devices.nicTypeId;
        job.result!.apiDevices = { sata, nic };
        this.log(job, 'info', `VME offers ${devices.notes.join(', ')}. ${sata && nic ? 'The instance is created with SATA disks and an e1000 NIC.'
          : sata ? 'The instance is created with SATA disks; the host step switches the NIC to e1000.'
            : nic ? 'The instance is created with an e1000 NIC; the host step switches the disks to SATA.'
              : 'The host step switches disks and NIC after the first boot.'}`);
        if (devices.sataControllerTypeId && !sata) this.log(job, 'info', `More than ${SATA_PORTS} volumes: they stay on VME's default controller and the host step switches them.`);
      }
    }
    const inst = await vme.provision({ name, vm, target: job.target, virtualImageId: job.result!.virtualImageId!, rootSizeGB, dataVolumes, sizing: job.sizing!, devices });
    job.result!.instanceId = inst.id;
    job.result!.instanceName = inst.name;
    this.log(job, 'info', `Instance "${inst.name}" (#${inst.id}) created${dataVolumes.length ? ` with ${dataVolumes.length} empty data volume(s) (${dataVolumes.map((v) => `${v.sizeGB} GB`).join(', ')})` : ''}, waiting for running status...`);
    await this.afterProvision(job, vm, inst.id, inst.name, signal);
  }

  /**
   * VME agent: never fails the job. A problem becomes a warning with the reason, and the job page offers the install
   * script for a manual run (Toolkit, VME agents, can also repeat the install later).
   */
  private async agentStep(job: MigrationJob, vm: VmDetail, signal: AbortSignal) {
    const mode = job.options.vmeAgent ?? 'off';
    const r = job.result!;
    if (mode === 'off') { this.setStep(job, 'agent', { status: 'skipped', detail: 'Off for this job' }); return; }
    if (job.options.powerAfter === 'off') {
      r.agent = { status: 'skipped', reason: 'The instance is left powered off.' };
      this.setStep(job, 'agent', { status: 'skipped', detail: 'Instance left powered off: install later from Toolkit, VME agents' });
      return;
    }
    const vme = this.vmeOf(job);
    const serverId = await vme.serverOfInstance(r.instanceId!).catch(() => undefined);
    if (!serverId) {
      r.agent = { status: 'failed', reason: 'VME did not return the server behind the instance.' };
      this.log(job, 'warn', 'VME agent: VME did not return the server behind the instance, so the agent was not installed. Use Toolkit, VME agents.');
      this.setStep(job, 'agent', { status: 'warning', detail: 'Server not found in VME' });
      return;
    }
    if (mode === 'script') {
      r.agent = { serverId, status: 'script' };
      this.setStep(job, 'agent', { status: 'done', detail: 'Script ready: download it from this job and run it in the VM' });
      return;
    }
    const os = guestOsOf(vm);
    const account = guestAccounts.get((os === 'windows' ? job.options.guestAccountWindows : job.options.guestAccountLinux) ?? '');
    if (!account) {
      r.agent = { serverId, status: 'failed', reason: `No ${os} guest account was chosen for this job.` };
      this.log(job, 'warn', `VME agent: no ${os} guest account was chosen, so it was not installed. Download the script from this job, or use Toolkit, VME agents.`);
      this.setStep(job, 'agent', { status: 'warning', detail: 'No guest account' });
      return;
    }
    // The guest may still be booting (first-boot network script, reboots): wait for WinRM or SSH before the checks.
    const known = [...(r.instanceIps ?? []), ...(r.network ?? []).flatMap((n) => n.ipv4.map((a) => a.address)), ...(vm.ipAddress ? [vm.ipAddress] : [])];
    const candidates = usableGuestIps(known).filter((ip) => /^[0-9.]+$/.test(ip));
    const dropped = [...new Set(known)].filter((ip) => !candidates.includes(ip) && /^[0-9.]+$/.test(ip));
    if (dropped.length) this.log(job, 'info', `VME agent: not trying ${dropped.map((ip) => `${ip} (${guestIpProblem(ip) ?? 'not usable'})`).join(', ')}.`);
    const port = os === 'windows' ? 5985 : 22;
    let host = candidates[0];
    const until = Date.now() + (config.mock ? 3000 : 15 * MINUTE());
    while (candidates.length && !config.mock) {
      if (signal.aborted) throw new Cancelled();
      const open = await Promise.all(candidates.map((ip) => new Promise<boolean>((res) => {
        const sk = net.connect({ host: ip, port });
        const done = (v: boolean) => { sk.destroy(); res(v); };
        sk.setTimeout(4000, () => done(false)); sk.once('connect', () => done(true)); sk.once('error', () => done(false));
      })));
      const i = open.indexOf(true);
      if (i >= 0) { host = candidates[i]; break; }
      if (Date.now() > until) break;
      this.setStep(job, 'agent', { detail: `Waiting for ${os === 'windows' ? 'WinRM' : 'SSH'} on ${candidates.join(', ')}` });
      await new Promise((res) => setTimeout(res, 15_000));
    }
    const lines: string[] = [];
    const out = await agentInstall({
      vme, serverId, account, host, mode: 'install', askManager: true, justStarted: true, signal,
      say: (l) => { lines.push(l); if (/^\s*\[(FAIL|WARN|FIXED)\]/.test(l)) this.log(job, /\[FAIL\]/.test(l) ? 'warn' : 'info', `VME agent: ${l.trim()}`); },
    }).catch((e: Error) => {
      if (signal.aborted || e.message === 'cancelled') throw new Cancelled();
      return { installed: false, reason: e.message, host };
    });
    if (out.installed) {
      r.agent = { serverId, status: 'installed', host: out.host };
      this.log(job, 'info', 'VME agent installed.');
      this.setStep(job, 'agent', { detail: 'Agent installed' });
      return;
    }
    r.agent = { serverId, status: 'failed', reason: out.reason, host: out.host };
    this.log(job, 'warn', `VME agent not installed: ${(out.reason ?? 'see the lines above').replace(/\.$/, '')}. Download the agent script from this job and run it in the VM, or retry from Toolkit, VME agents.`);
    this.setStep(job, 'agent', { status: 'warning', detail: out.reason ?? 'Not installed' });
  }

  /**
   * The precheck in check mode over WinRM or SSH when VMware Tools cannot run it. The address is the one vCenter
   * reports for the VM; without one (VMware Tools not running at all) there is nothing to connect to.
   */
  private async networkPrecheck(job: MigrationJob, vm: VmDetail, account: GuestAccount, os: 'windows' | 'linux', why: string, signal: AbortSignal): Promise<GuestPrecheckResult> {
    const how = os === 'windows' ? 'WinRM' : 'SSH';
    const host = usableGuestIps([vm.ipAddress, ...(vm.guestNet ?? []).flatMap((n) => n.ipv4.map((a) => a.address))]).find((ip) => /^[0-9.]+$/.test(ip));
    if (!host) throw new Error(`${why} vCenter knows no IP address for this VM either, so the check cannot run over ${how}. Start VMware Tools in the VM, or run the kit there by hand.`);
    this.log(job, 'warn', `${why} Running the check over ${how} on ${host} instead (check only, no fixes).`);
    this.setStep(job, 'precheck', { detail: `Running precheck over ${how} on ${host} as ${account.username}...` });
    const res = await runNetworkPrecheck({ vm, account, host, signal, log: (m) => this.log(job, 'info', m) });
    this.log(job, 'info', `Precheck check over ${how} (${res.script}): OK ${res.counts.ok}, FIXED ${res.counts.fixed}, WARN ${res.counts.warn}, FAIL ${res.counts.fail}.`);
    for (const l of res.lines) this.log(job, l.startsWith('[FAIL]') ? 'error' : l.startsWith('[WARN]') ? 'warn' : 'info', l);
    return res;
  }

  /** Wait until the new instance runs (in VME, or on the HVM host), then stop it if the host step or the user needs that. */
  private async afterProvision(job: MigrationJob, vm: VmDetail, id: number, name: string, signal: AbortSignal) {
    if (job.result!.networkHeld) {
      this.log(job, 'info', 'Starting the instance again; its network is checked once more.');
      await this.vmeOf(job).startInstance(id);
      job.result!.networkHeld = false;
    }
    const expect = vm.nics.map((n) => Number(job.target.networkMap[n.networkId])).filter((x) => Number.isFinite(x) && x > 0);
    await this.waitRunning(job, 'provision', id, name, vm.disks[0].capacityBytes, signal, expect);
    const work = hostWork(vm, job.options);
    // Host work needs the domain shut off. VME boots every new instance once, so it is stopped right away.
    // With SATA and e1000 set by VME and no data disks, it keeps running and the host step only checks the domain.
    // A warm job's instance must stay off until the cutover: its volumes are written while the source runs.
    if (job.options.warm || (needsHost(work) && !devicesSetByVme(job, work))) await this.stopForHost(job, id, name, signal);
    else if (job.options.powerAfter === 'off') await this.stopInstance(job, id, signal);
  }

  /**
   * Wait for "running" without a fixed timeout: the wait fails only when nothing changes for the stall limit, or at an
   * upper bound that grows with the OS disk (VME copies the image first). When VME stays in "Finalizing" while the
   * domain already runs on the HVM host, the job goes on after a grace period.
   */
  private async waitRunning(job: MigrationJob, phase: 'provision' | 'hvm', id: number, name: string, osBytes: number, signal: AbortSignal, expectNets: number[] = []) {
    const vme = this.vmeOf(job);
    const set = engineSettings.get();
    const m = MINUTE();
    const t0 = Date.now();
    const limit = (set.provisionBaseMinutes + set.provisionPer100GBMinutes * Math.ceil(osBytes / (100 * GiB))) * m;
    let lastKey = '';
    let lastChange = Date.now();
    let lastLog = Date.now();
    let lastHost = 0;
    let hostRunningSince = 0;
    let netChecked = !expectNets.length;
    let apiDownSince = 0;
    let apiWarned = false;
    for (;;) {
      if (signal.aborted) throw new Cancelled();
      let st: InstanceState;
      try {
        st = await vme.getInstance(id);
      } catch (e) {
        // A failed API call says nothing about the instance: retry it, and only VME's own status can fail the step.
        if (signal.aborted) throw new Cancelled();
        const msg = (e as Error).message;
        const down = apiDownSince ? Date.now() - apiDownSince : 0;
        if (!apiDownSince) {
          apiDownSince = Date.now();
          this.log(job, 'info', `VME Manager did not answer (${msg}). Retrying.`);
        } else if (!apiWarned && down >= 5 * m) {
          apiWarned = true;
          this.log(job, 'warn', `VME Manager has not answered for ${Math.round(down / m)} min (${msg}). Still retrying.`);
        }
        if (down >= set.stallMinutes * m) {
          throw new StepFailure(`VME Manager did not answer for ${set.stallMinutes} min (last error: ${msg}). Check that the worker reaches VME Manager; when it does, click Resume on this job.`);
        }
        this.setStep(job, phase, { detail: `VME Manager not answering, retrying (${Math.round(down / m)} min)` });
        await new Promise((r) => setTimeout(r, config.mock ? 800 : 10_000));
        continue;
      }
      if (apiDownSince) {
        this.log(job, 'info', `VME Manager answers again after ${Math.max(1, Math.round((Date.now() - apiDownSince) / 1000))} s.`);
        apiDownSince = 0;
        apiWarned = false;
        lastChange = Date.now();
      }
      job.result!.instanceStatus = st.status;
      if (!netChecked && st.networks?.length) {
        netChecked = true;
        await this.checkNetworks(job, id, expectNets, st.networks);
      }
      if (st.ips.length) job.result!.instanceIps = st.ips;
      if (st.status === 'running') {
        if (!netChecked) this.log(job, 'warn', 'VME did not list the instance\'s network interfaces, so their networks were not checked. Check the Network tab of the instance in VME Manager.');
        return;
      }
      if (/fail|error|denied/i.test(st.status)) throw new StepFailure(`Provisioning failed in VME (status ${st.status}). Check the instance history in VME Manager.`);
      const key = `${st.status}|${st.ips.join(',')}`;
      if (key !== lastKey) { lastKey = key; lastChange = Date.now(); }
      if (this.hvmOf(job).length && Date.now() - lastHost >= (config.mock ? 1000 : 60_000)) {
        lastHost = Date.now();
        const state = await this.domainState(job, name);
        if (state === 'running') {
          hostRunningSince ||= Date.now();
          lastChange = Date.now();
          if (Date.now() - hostRunningSince >= set.hostRunningGraceMinutes * m) {
            this.log(job, 'warn', `VME still shows "${st.status}", but the VM has been running on ${job.result!.hvmHost} for ${set.hostRunningGraceMinutes} min. Continuing; the status in VME Manager catches up later.`);
            job.result!.instanceStatus = `${st.status} (running on the host)`;
            return;
          }
        } else hostRunningSince = 0;
      }
      const mins = Math.round((Date.now() - t0) / m);
      this.setStep(job, phase, { detail: `Status: ${st.status}${st.ips.length ? `, IP ${st.ips.join(' ')}` : ''}${mins ? ` (${mins} min)` : ''}` });
      if (Date.now() - lastLog >= 5 * m) {
        lastLog = Date.now();
        this.log(job, 'info', `VME status "${st.status}" (${mins} min so far)${hostRunningSince ? ', the VM is running on the host' : ''}.`);
      }
      if (Date.now() - lastChange >= set.stallMinutes * m) {
        throw new StepFailure(`No progress for ${set.stallMinutes} min: VME status stayed "${st.status}"${this.hvmOf(job).length ? ' and the VM is not running on any saved HVM host' : ''}. Check the instance in VME Manager; when it runs, click Resume on this job.`);
      }
      if (Date.now() - t0 >= limit) {
        const why = osBytes ? `limit for a ${fmtGiB(osBytes)} OS disk` : 'limit for a start';
        throw new StepFailure(`The instance did not reach running within ${Math.round(limit / m)} min (${why}, see Worker page, Job limits). Check it in VME Manager; when it runs, click Resume on this job.`);
      }
      await new Promise((r) => setTimeout(r, config.mock ? 800 : 10_000));
    }
  }

  /**
   * VME has been seen putting a NIC on another network than the payload asked for. A guest on the wrong network picks
   * up a DHCP address there, so the instance is stopped at once and the job waits for the fix (Resume starts it again).
   */
  private async checkNetworks(job: MigrationJob, id: number, expect: number[], got: Array<{ id: number; name?: string }>) {
    const want = [...expect].sort((a, b) => a - b).join(',');
    const have = got.map((n) => n.id).sort((a, b) => a - b).join(',');
    const names = want === have ? new Map<number, string>()
      : new Map((await this.vmeOf(job).cloudOptions(job.target.cloudId).then((o) => o.networks, () => [])).map((n) => [n.id, n.name]));
    const label = (n: number, name?: string) => ((name ?? names.get(n)) ? `${name ?? names.get(n)} (#${n})` : `network #${n}`);
    if (want === have) {
      this.log(job, 'info', `Network check: ${got.map((n) => label(n.id, n.name)).join(', ')}, as chosen.`);
      return;
    }
    job.result!.networkHeld = true;
    await this.vmeOf(job).stopInstance(id).catch((e: Error) => this.log(job, 'warn', `Stopping the instance failed: ${e.message}`));
    throw new StepFailure(`VME attached the instance to ${got.map((n) => label(n.id, n.name)).join(', ')} instead of ${expect.map((n) => label(n)).join(', ')}. `
      + 'The instance was stopped so the guest does not take a DHCP address on the wrong network. Set the network of the instance in VME Manager, then click Resume.');
  }

  /** Domain state on the HVM hosts without failing the job: null when the domain is not found. */
  private async domainState(job: MigrationJob, name: string): Promise<string | null> {
    for (const h of this.hvmOf(job)) {
      try {
        const list = await h.listDomains();
        const d = list.find((x) => x.name === name) ?? list.find((x) => looseName(x.name) === looseName(name));
        if (d) { job.result!.hvmHost = h.conn.host; return d.state; }
      } catch { /* host unreachable: the VME status still counts */ }
    }
    return null;
  }

  /** "Stop it" option: VME boots a new instance itself, so it is stopped right after. */
  private async stopInstance(job: MigrationJob, id: number, signal: AbortSignal) {
    const vme = this.vmeOf(job);
    this.setStep(job, 'provision', { detail: 'Stopping the instance (leave powered off option)...' });
    await vme.stopInstance(id);
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Cancelled();
      // A failed API call is retried until the deadline.
      const st = await vme.getInstance(id).catch(() => null);
      if (st) job.result!.instanceStatus = st.status;
      if (st?.status === 'stopped') {
        job.result!.powerAfter = 'off';
        this.setStep(job, 'provision', { detail: 'Instance created, then stopped' });
        this.log(job, 'info', 'Instance stopped as requested. Power it on from VME Manager after checking its configuration.');
        return;
      }
      await new Promise((r) => setTimeout(r, config.mock ? 500 : 5000));
    }
    throw new StepFailure('The instance was not stopped 10 minutes after the stop command. Check VME Manager.');
  }

  /**
   * The HVM node that runs this instance; the libvirt domain carries the instance name. An exact match wins; if
   * none, a single domain whose name differs only in case, spaces or punctuation is taken (and logged).
   */
  private async findDomain(job: MigrationJob, name: string): Promise<{ api: HvmHostApi; name: string }> {
    const hosts = this.hvmOf(job);
    if (!hosts.length) throw new StepFailure('No HVM host is saved. Add the VME node(s) under Connections, HVM hosts, then click "Retry host step" on this job.');
    const known = hosts.find((h) => h.conn.host === job.result?.hvmHost);
    const seen: Array<{ api: HvmHostApi; domain: string }> = [];
    const checked: string[] = [];
    const take = (h: HvmHostApi, domain: string) => {
      if (job.result!.hvmHost !== h.conn.host) this.log(job, 'info', `Instance "${name}" found on HVM host ${h.conn.host}${domain !== name ? ` as domain "${domain}"` : ''}.`);
      job.result!.hvmHost = h.conn.host;
      job.result!.domain = domain;
      return { api: h, name: domain };
    };
    for (const h of known ? [known, ...hosts.filter((x) => x !== known)] : hosts) {
      try {
        const list = await h.listDomains();
        checked.push(`${h.conn.host} (${list.length} domains)`);
        if (list.some((d) => d.name === name)) return take(h, name);
        for (const d of list) seen.push({ api: h, domain: d.name });
      } catch (e) {
        checked.push(`${h.conn.host} (not reachable)`);
        this.log(job, 'warn', `HVM host ${h.conn.host}: ${(e as Error).message}`);
      }
    }
    const loose = seen.filter((x) => looseName(x.domain) === looseName(name));
    if (loose.length === 1) return take(loose[0].api, loose[0].domain);
    if (loose.length > 1) {
      throw new StepFailure(`More than one domain matches "${name}": ${loose.map((x) => `"${x.domain}" on ${x.api.conn.host}`).join(', ')}. Rename or remove the extra one, then click "Retry host step".`);
    }
    const stem = looseName(name).slice(0, 8);
    const close = stem ? seen.filter((x) => looseName(x.domain).includes(stem)).slice(0, 5) : [];
    throw new StepFailure(`Domain "${name}" was not found on ${checked.join(', ')}.`
      + (close.length ? ` Similar names: ${close.map((x) => `"${x.domain}" on ${x.api.conn.host}`).join(', ')}.` : '')
      + ' If VME placed the instance on another node, add that node under Connections, HVM hosts, then click "Retry host step" on this job.');
  }

  /** Stop through VME; if VME cannot (a guest stuck at boot ignores ACPI), power the domain off on the node. */
  private async stopForHost(job: MigrationJob, id: number, name: string, signal: AbortSignal) {
    const vme = this.vmeOf(job);
    if (job.options.warm) {
      // The disk is empty, so no guest answers a shutdown (lab: VME waited 5 min in vain). Power off at once.
      this.setStep(job, 'provision', { detail: 'Instance created; powering it off...' });
      const { api, name: domain } = await this.findDomain(job, name);
      if ((await api.domState(domain)) !== 'shut off') await api.destroy(domain);
      await vme.stopInstance(id).catch(() => { /* VME's status follows the domain later; the cutover does not rely on it */ });
      this.log(job, 'info', `Domain ${domain} powered off on ${api.conn.host} (its disk is empty, so there was nothing to shut down). VME may still show it running for a while.`);
      job.result!.instanceStatus = 'stopped';
      this.setStep(job, 'provision', { detail: 'Instance created, then powered off' });
      return;
    }
    this.setStep(job, 'provision', { detail: 'Instance created; stopping it for the work on the HVM host...' });
    this.log(job, 'info', job.options.warm
      ? 'VME started the new instance (from the empty image, so nothing booted). Stopping it now: its volumes are written while it is off.'
      : 'VME started the new instance. Stopping it now: the data disks and the SATA switch need it powered off.');
    await vme.stopInstance(id).catch((e) => this.log(job, 'warn', `VME stop: ${(e as Error).message}`));
    const deadline = Date.now() + (config.mock ? 10_000 : 5 * 60_000);
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Cancelled();
      const st = await vme.getInstance(id).catch(() => null);
      if (st) job.result!.instanceStatus = st.status;
      if (st?.status === 'stopped') { this.setStep(job, 'provision', { detail: 'Instance created, then stopped' }); return; }
      await new Promise((r) => setTimeout(r, config.mock ? 500 : 5000));
    }
    const { api, name: domain } = await this.findDomain(job, name);
    if ((await api.domState(domain)) !== 'shut off') {
      this.log(job, 'warn', `VME did not stop the instance within 5 minutes; powering off domain ${domain} on ${api.conn.host} (virsh destroy, the instance is not deleted).`);
      await api.destroy(domain);
    }
    job.result!.instanceStatus = 'stopped';
    this.setStep(job, 'provision', { detail: 'Instance created, then powered off' });
  }

  /**
   * Work on the HVM node with the instance shut off: write each data disk into the volume VME created for it,
   * then (SLES 11) switch disks to SATA and the NIC to e1000. Volumes are paired with source disks by order and
   * size; if anything does not line up, nothing is written.
   */
  private async finishOnHost(job: MigrationJob, vm: VmDetail, dataFiles: string[], signal: AbortSignal) {
    const work = hostWork(vm, job.options);
    const { api, name } = await this.findDomain(job, job.result!.instanceName!);
    const state = await api.domState(name);
    // A resume after the disks were written only needs the start and the wait.
    if (job.result!.hostDone) return this.startAfterHost(job, work, api, name, state, signal);
    if (devicesSetByVme(job, work) && state === 'running') {
      this.log(job, 'info', 'VME created the instance with SATA disks and an e1000 NIC; checking the running domain instead of switching it.');
      job.result!.hostDone = true;
      return this.startAfterHost(job, work, api, name, state, signal);
    }
    if (state !== 'shut off') throw new StepFailure(`Domain ${name} is "${state}" on ${api.conn.host}; it must be shut off. Nothing was written.`);
    const keep = 'The instance stays stopped in VME and the source VM stays off; delete the instance before you retry, or power the source VM back on to roll back.';

    if (work.dataDisks) {
      this.setStep(job, 'hvm', { detail: 'Reading the instance volumes on the HVM host...' });
      const disks = await api.domainDisks(name);
      const sized = [];
      for (const d of disks.filter((x) => x.device === 'disk')) sized.push({ ...d, virtualSize: (await api.imageInfo(d.source)).virtualSize });
      const want = vm.disks.slice(1).map((d, i) => ({ index: i + 1, capacityBytes: d.capacityBytes }));
      const m = matchDataVolumes(sized, vm.disks[0].capacityBytes, want);
      if (!m.ok) throw new StepFailure(`${m.reason} Nothing was written. ${keep}`);
      this.log(job, 'info', `Volumes on ${api.conn.host}: root ${m.root.target}; ${m.pairs.map((p) => `source disk ${p.index + 1} -> ${p.target} (${fmtGiB(p.virtualSize)}, ${p.format})`).join('; ')}.`);
      job.result!.dataDisks = m.pairs.map((p) => ({ index: p.index, sizeBytes: vm.disks[p.index].capacityBytes, target: p.target, file: p.file, written: false }));
      const total = m.pairs.reduce((t, p) => t + vm.disks[p.index].capacityBytes, 0);
      let before = 0;
      for (const [i, p] of m.pairs.entries()) {
        const size = vm.disks[p.index].capacityBytes;
        const rate = rateMeter();
        this.log(job, 'info', `Writing source disk ${p.index + 1} into ${p.file} through ${api.conn.host} (qemu-img over a reverse SSH tunnel)...`);
        try {
          await api.writeDisk(dataFiles[p.index - 1], p.file, p.format, (pct) => {
            const done = before + (pct / 100) * size;
            this.setStep(job, 'hvm', {
              progress: Math.min(99, (done / total) * 100),
              detail: [`Data disk ${i + 1} of ${m.pairs.length}: ${pct.toFixed(0)}%`, fmtRate(rate((pct / 100) * size))].filter(Boolean).join(', '),
            });
          }, signal, engineSettings.get().dataCopyHours * 3600_000);
        } catch (e) {
          if (signal.aborted) throw new Cancelled();
          throw new StepFailure(`Writing source disk ${p.index + 1} into ${p.target} failed: ${(e as Error).message} ${keep} The converted files stay on the worker, so Resume repeats only this step.`);
        }
        before += size;
        job.result!.dataDisks![i].written = true;
        this.log(job, 'info', `Source disk ${p.index + 1} written into ${p.target}.`);
      }
    }

    if (work.sles || work.legacy) {
      this.setStep(job, 'hvm', { detail: `${work.legacy ? 'Windows legacy mode' : 'SLES 11'}: switching disks to SATA and the NIC to e1000...` });
      try {
        const r = await api.convertSataE1000(name);
        for (const c of r.changes) this.log(job, 'info', `Definition changed: ${c}.`);
        if (r.changes.length) this.log(job, 'info', `Original definition kept at ${r.backup} on ${api.conn.host}. Roll back from Toolkit, SLES 11 convert, if needed.`);
        else this.log(job, 'info', `Domain ${name} already has SATA disks and an e1000 NIC (set by VME); nothing to switch.`);
        job.result!.slesConverted = true;
      } catch (e) {
        throw new StepFailure(`SATA/e1000 switch failed: ${(e as Error).message} ${keep}`);
      }
    }

    job.result!.hostDone = true;
    return this.startAfterHost(job, work, api, name, 'shut off', signal);
  }

  private async startAfterHost(job: MigrationJob, work: ReturnType<typeof hostWork>, api: HvmHostApi, name: string, state: string, signal: AbortSignal) {
    const did = job.options.warm
      ? ['Final sync done', work.sles || work.legacy ? 'SATA disks and e1000 NIC' : ''].filter(Boolean).join(', ')
      : [work.dataDisks ? `${work.dataDisks} data disk(s) written` : '', work.sles || work.legacy ? 'SATA disks and e1000 NIC' : ''].filter(Boolean).join(', ');
    if (job.options.powerAfter === 'off') {
      job.result!.powerAfter = 'off';
      this.setStep(job, 'hvm', { progress: 100, detail: `${did}; instance left stopped` });
      this.log(job, 'info', 'Instance left stopped as requested. Power it on from VME Manager after checking its configuration.');
      return;
    }
    this.setStep(job, 'hvm', { progress: 100, detail: `${did}; starting the instance...` });
    if (state !== 'running') await this.startDomain(job, name, signal);
    else this.log(job, 'info', `Domain ${name} is already running on ${api.conn.host}; waiting for VME.`);
    // Warm: the instance is up once its domain runs; VME's status catches up on its own and is not worth downtime.
    if (job.options.warm) {
      const st = await this.vmeOf(job).getInstance(job.result!.instanceId!).catch(() => null);
      if (st) job.result!.instanceStatus = st.status === 'running' ? 'running' : `${st.status} (running on the host)`;
      else job.result!.instanceStatus = 'running on the host';
    } else {
      await this.waitRunning(job, 'hvm', job.result!.instanceId!, job.result!.instanceName!, 0, signal);
    }
    if (work.sles || work.legacy) await this.checkSataAfterStart(job, name, signal);
    this.setStep(job, 'hvm', { detail: `${did}; instance running` });
    if (work.dataDisks) this.log(job, 'info', 'Instance running. Check the data disks inside the guest, for example with Toolkit, Multi-disk check, after migration.');
  }

  /**
   * Start through VME; if no node runs the domain within 20 s, start it with virsh where it is defined. VME's status
   * can say "running" for a domain powered off with virsh, and then its start does nothing (lab, 24 Dec 2026).
   */
  private async startDomain(job: MigrationJob, name: string, signal: AbortSignal) {
    const t0 = Date.now();
    await this.vmeOf(job).startInstance(job.result!.instanceId!).catch((e) => this.log(job, 'warn', `VME start: ${(e as Error).message.replace(/\.$/, '')}.`));
    const until = Date.now() + (config.mock ? 3000 : 20_000);
    while (Date.now() < until) {
      if (signal.aborted) throw new Cancelled();
      if ((await this.domainState(job, name)) === 'running') {
        this.log(job, 'info', `Domain running on ${job.result!.hvmHost} ${Math.max(1, Math.round((Date.now() - t0) / 1000))} s after the start.`);
        return;
      }
      await new Promise((r) => setTimeout(r, config.mock ? 300 : 2000));
    }
    const { api, name: dom } = await this.findDomain(job, name);
    if ((await api.domState(dom)) === 'running') return;
    this.log(job, 'warn', `VME did not start domain ${dom} within 20 s (VME status: ${job.result!.instanceStatus ?? 'unknown'}). Starting it with virsh on ${api.conn.host}.`);
    await api.start(dom);
    this.log(job, 'info', `Domain ${dom} started on ${api.conn.host}.`);
  }

  /**
   * VME can start the instance on another node than the one whose definition was changed, or write the definition
   * again when it starts it (lab, 2026-12-23: SATA switch done, guest booted with a VirtIO disk). So the running
   * domain is checked; if its disks are not SATA, it is switched again on that node and started there with virsh.
   */
  private async checkSataAfterStart(job: MigrationJob, name: string, signal: AbortSignal) {
    const where: Array<{ api: HvmHostApi; domain: string; state: string }> = [];
    const down: string[] = [];
    for (const h of this.hvmOf(job)) {
      try {
        const d = (await h.listDomains()).find((x) => x.name === name || looseName(x.name) === looseName(name));
        if (d) where.push({ api: h, domain: d.name, state: d.state });
      } catch (e) {
        down.push(`${h.conn.host} (${(e as Error).message.replace(/\.$/, '')})`);
        this.log(job, 'warn', `HVM host ${h.conn.host}: ${(e as Error).message}`);
      }
    }
    const run = where.find((w) => w.state === 'running');
    if (!run) {
      throw new StepFailure(`Instance "${name}" runs in VME, but no saved HVM host shows its domain running.${down.length
        ? ` Not checked: ${down.join('; ')}. Fix that host under Connections, HVM hosts (a wrong IP or a changed host key), then click Resume.`
        : job.options.warm
          ? ' Start it in VME Manager (Stop, then Start if VME shows it running) or with virsh start on its node. The source VM stays off as the fallback.'
          : ' Add every node of the cluster under Connections, HVM hosts, then click Resume.'}`);
    }
    if (run.api.conn.host !== job.result!.hvmHost) this.log(job, 'warn', `VME started the instance on ${run.api.conn.host}, not on ${job.result!.hvmHost} where the definition was changed.`);
    job.result!.hvmHost = run.api.conn.host;
    job.result!.domain = run.domain;
    const notSata = (await run.api.domainDisks(run.domain)).filter((d) => d.device === 'disk' && d.bus !== 'sata');
    if (!notSata.length) {
      this.log(job, 'info', `Checked on ${run.api.conn.host}: the running domain has SATA disks.`);
      await this.logDeviceRecord(job);
      return;
    }
    this.log(job, 'warn', `The running domain on ${run.api.conn.host} has ${notSata.map((d) => `${d.target} (${d.bus})`).join(', ')}: VME brought back the old definition. Switching it again on that node.`);
    if (signal.aborted) throw new Cancelled();
    this.setStep(job, 'hvm', { detail: `Switching disks to SATA again on ${run.api.conn.host}...` });
    try {
      await run.api.destroy(run.domain);
      const r = await run.api.convertSataE1000(run.domain);
      for (const c of r.changes) this.log(job, 'info', `Definition changed on ${run.api.conn.host}: ${c}.`);
      await run.api.start(run.domain);
    } catch (e) {
      throw new StepFailure(`Switching the disks to SATA on ${run.api.conn.host} failed: ${(e as Error).message} The guest cannot boot from VirtIO disks; stop the instance and run Toolkit, SLES 11 convert on that node, or click Resume.`);
    }
    const again = (await run.api.domainDisks(run.domain)).filter((d) => d.device === 'disk' && d.bus !== 'sata');
    if (again.length) {
      throw new StepFailure(`The domain on ${run.api.conn.host} still has ${again.map((d) => `${d.target} (${d.bus})`).join(', ')} after the switch. The guest cannot boot from VirtIO disks. Check the instance's disk controller in VME Manager.`);
    }
    this.log(job, 'info', `Started on ${run.api.conn.host} with virsh, SATA disks and an e1000 NIC.`);
    this.log(job, 'warn', 'VME rewrote the definition once. If the instance is later started from VME Manager and does not boot, run Toolkit, SLES 11 convert on its node again.');
    await this.logDeviceRecord(job);
  }

  /** What VME itself records for the disks and NIC, so the lab can tell whether a later start from VME keeps SATA. */
  private async logDeviceRecord(job: MigrationJob) {
    const id = job.result?.instanceId;
    if (!id) return;
    const lines = await this.vmeOf(job).deviceRecord(id).catch((e: Error) => [`not readable (${e.message})`]);
    this.log(job, 'info', `VME's record of the devices: ${lines.join('; ')}.`);
  }

  // Warm migration (VMware source, HotAdd, Changed Block Tracking).
  //
  // The instance is created from an empty image, then stopped. A snapshot of the running source is read with HotAdd
  // and written into the instance's volumes on the HVM node (base copy); the snapshot is removed right away. Each
  // sync takes a new snapshot, asks vCenter which areas changed since the last copy (CBT change id), and sends only
  // those as a small qcow2 that qemu-img commit merges into the volume. A failed sync leaves the change ids as they
  // were, so the next one copies the same areas again. The cutover shuts the source down, runs a final sync, applies
  // the driver and network fixes on an overlay of the local system disk copy, and starts the instance.

  private warmTimerBusy = false;

  private warmOf(job: MigrationJob): WarmState {
    const r = job.result ?? (job.result = {});
    return r.warm ?? (r.warm = { phase: 'base', rounds: [] });
  }

  private warmOps(job: MigrationJob) {
    const src = this.deps.source(job.sourceId ?? 'vc');
    if (!src.warm) throw new StepFailure('This source cannot take snapshots for a warm migration.');
    return src.warm();
  }

  private async warmPreflight(job: MigrationJob, vm: VmDetail, errors: string[], warns: string[]) {
    if (fromFiles(job) || fromVme(job)) {
      errors.push('A warm migration copies a running VMware VM. Imported files and VME instances move cold: turn Warm off.');
      return;
    }
    const src = this.deps.source(job.sourceId ?? 'vc');
    if (!src.warm) { errors.push('This source cannot take snapshots for a warm migration.'); return; }
    const every = job.options.syncMinutes ?? DEFAULT_SYNC_MINUTES;
    try {
      const cbt = await src.warm().cbtEnabled(vm.id);
      this.log(job, 'info', `Warm migration: the disks are copied while ${vm.name} keeps running, then synced every ${every < 60 ? `${every} min` : every === 60 ? 'hour' : `${every / 60} hours`} until you click Cut over. `
        + (cbt ? 'Changed Block Tracking is already on for this VM.' : 'Changed Block Tracking (CBT) is turned on for this VM before the first copy and stays on afterwards.'));
    } catch (e) {
      errors.push(`Could not read the Changed Block Tracking setting of ${vm.name}: ${(e as Error).message}`);
    }
    if (vm.powerState !== 'POWERED_ON') warns.push('The VM is powered off: a warm migration gains nothing over a cold one for it.');
    const fixing = (job.options.precheckMode ?? 'skip') !== 'skip' && !!job.options.precheckFix;
    const os = guestOsOf(vm);
    if (os === 'linux' && !isSles11(vm) && !fixing) {
      warns.push('Linux boots on VME only with the VirtIO drivers in its initramfs. Turn on the precheck with fixes: they are added while the VM runs, and the syncs carry them over.');
    }
    if (os === 'windows' && !isWindowsLegacy(vm, job.options)) {
      this.log(job, 'info', `Windows: the VirtIO drivers are injected into the system disk at the cutover${fixing ? ', and the precheck fixes also install them in the running guest' : ''}.`);
    }
    this.log(job, 'info', `The worker keeps a copy of the system disk (up to ${fmtGiB(vm.disks[0]?.capacityBytes ?? 0)}) until the cutover, for the driver and network fixes.`);
  }

  /** Base copy and first schedule; the job then waits as "syncing" without a job slot. */
  private async warmStart(job: MigrationJob, vm: VmDetail, ctx: RunCtx, signal: AbortSignal) {
    const w = this.warmOf(job);
    fs.mkdirSync(ctx.workDir, { recursive: true });
    await this.step(job, 'upload', async () => {
      const blank = path.join(ctx.workDir, `${job.id}-empty.qcow2`);
      await this.deps.warmIo.blank(blank, vm.disks[0].capacityBytes);
      this.log(job, 'info', 'The instance is created from an empty image of the system disk\'s size: it has nothing to boot, so nothing is written to it before the cutover.');
      try { await this.upload(job, vm, blank, signal); } finally { fs.rmSync(blank, { force: true }); }
    });
    await this.step(job, 'provision', () => this.provision(job, vm, signal));
    this.setStep(job, 'sync', { status: 'running', startedAt: now(), progress: undefined });
    try {
      await this.ensureCbt(job, vm);
      await this.mapWarmVolumes(job, vm);
      await this.probeWarmNode(job);
      await this.warmBase(job, vm, ctx, signal);
    } catch (e) {
      const aborted = (e as Error).name === 'AbortError' || (e as Error).message === 'cancelled' || e instanceof Cancelled || signal.aborted;
      this.setStep(job, 'sync', { status: 'failed', endedAt: now(), detail: aborted ? 'Cancelled' : (e as Error).message });
      throw aborted ? new Cancelled() : e;
    }
    w.phase = 'syncing';
    job.status = 'syncing';
    this.scheduleNext(job);
    const base = w.rounds[w.rounds.length - 1];
    this.setStep(job, 'sync', { progress: undefined, detail: `Base copy done (${fmtGiB(base?.bytes ?? 0)}). Next sync at ${clock(w.nextSyncAt)}` });
    this.log(job, 'info', `Base copy done. The instance stays stopped in VME and the source keeps running. Next sync at ${clock(w.nextSyncAt)}; click Cut over when the application is ready to move.`);
  }

  private async ensureCbt(job: MigrationJob, vm: VmDetail) {
    const ops = this.warmOps(job);
    if (await ops.cbtEnabled(vm.id)) return;
    this.setStep(job, 'sync', { detail: 'Turning on Changed Block Tracking...' });
    await ops.enableCbt(vm.id);
    // CBT starts tracking at the next stun; a snapshot made and removed right away gives it one.
    const snap = await ops.createSnapshot(vm.id, `${snapPrefix(job)}-cbt`, 'Nodelift: starts Changed Block Tracking. Removed right away.');
    await ops.removeSnapshot(snap);
    this.log(job, 'info', 'Changed Block Tracking turned on for the source VM. It stays on after the migration; turn it off in vCenter if you do not want it.');
  }

  /** Which volume on the HVM node takes which source disk. Same rules as the data disks of a cold job. */
  private async mapWarmVolumes(job: MigrationJob, vm: VmDetail) {
    const w = this.warmOf(job);
    const { api, name } = await this.findDomain(job, job.result!.instanceName!);
    await this.ensureOff(api, name);
    const sized = [];
    for (const d of (await api.domainDisks(name)).filter((x) => x.device === 'disk')) sized.push({ ...d, virtualSize: (await api.imageInfo(d.source)).virtualSize });
    const m = matchDataVolumes(sized, vm.disks[0].capacityBytes, vm.disks.slice(1).map((d, i) => ({ index: i + 1, capacityBytes: d.capacityBytes })));
    if (!m.ok) throw new StepFailure(`${m.reason} Nothing was written. Delete the instance in VME Manager and run the job again.`);
    if (!m.root.source.startsWith('/')) throw new StepFailure(`The root volume ${m.root.target} is not a file path (${m.root.source || 'no source'}). Nothing was written.`);
    w.volumes = [{ index: 0, file: m.root.source, format: m.root.format || 'qcow2' }, ...m.pairs.map((p) => ({ index: p.index, file: p.file, format: p.format }))];
    this.log(job, 'info', `Volumes on ${api.conn.host}: ${w.volumes.map((v) => `source disk ${v.index + 1} -> ${v.file} (${v.format})`).join('; ')}.`);
  }

  /** Each sync creates a file next to the volume; checked before the base copy and before a cutover's shutdown. */
  private async probeWarmNode(job: MigrationJob) {
    const w = this.warmOf(job);
    const { api } = await this.findDomain(job, job.result!.instanceName!);
    try {
      for (const v of w.volumes ?? []) await api.probeDelta(v.file);
    } catch (e) {
      throw new StepFailure(`${(e as Error).message.replace(/\.$/, '')}. Each sync writes a file there, so nothing was copied and the source VM was not touched.`);
    }
  }

  private async ensureOff(api: HvmHostApi, name: string) {
    const st = await api.domState(name);
    if (st !== 'shut off') {
      throw new StepFailure(`Domain ${name} is "${st}" on ${api.conn.host}. Its volumes are written only while it is off: stop the instance in VME Manager, and the next sync tries again.`);
    }
  }

  /** The snapshot's disks in the order of the source disks, each with a CBT change id and the size it had at the start. */
  private async snapDisksFor(job: MigrationJob, vm: VmDetail, snap: string) {
    const list = await this.warmOps(job).snapshotDisks(snap);
    return vm.disks.map((d) => {
      const s = list.find((x) => x.key === d.key);
      if (!s) throw new StepFailure(`${d.label} is not in the snapshot: the VM's disks changed since the job started. Cancel this job and start a new one.`);
      if (s.capacityBytes && Math.abs(s.capacityBytes - d.capacityBytes) > 1024 * 1024) {
        throw new StepFailure(`${d.label} is now ${fmtGiB(s.capacityBytes)}, it was ${fmtGiB(d.capacityBytes)} when the job started. Cancel this job and start a new one.`);
      }
      if (!s.changeId) {
        throw new StepFailure(`${d.label} has no Changed Block Tracking id in the snapshot, so CBT is not active on it yet. Power-cycle the VM once (or remove its other snapshots), then start the job again.`);
      }
      return s;
    });
  }

  private async attachSnapshotDisk(job: MigrationJob, at: StepId, fileName: string, disk: VmDetail['disks'][number], ctx: RunCtx, signal: AbortSignal, tag: string) {
    const { w, ops } = this.workerRef(job);
    let ds = disk.datastore;
    try { ds = parseDatastorePath(fileName).datastore; } catch { /* same datastore as the disk */ }
    const { dev } = await this.attachToWorker(job, 'hotadd', disk.capacityBytes, ctx, signal, async (slot, info) => {
      if (!info.hostDatastores.includes(ds)) throw new StepFailure(`The worker host (${info.host}) does not see datastore ${ds}, where the snapshot keeps ${disk.label}.`);
      this.setStep(job, at, { detail: `${tag}attaching the snapshot of ${disk.label} to the worker...` });
      return { key: await ops.attachExisting(w.moref, fileName, slot), fileName };
    });
    await setReadOnly(dev);
    return dev;
  }

  private async warmBase(job: MigrationJob, vm: VmDetail, ctx: RunCtx, signal: AbortSignal) {
    const w = this.warmOf(job);
    const ops = this.warmOps(job);
    await this.removeWarmSnapshots(job);
    const t0 = Date.now();
    const n = vm.disks.length;
    this.setStep(job, 'sync', { detail: 'Base copy: taking a snapshot of the running VM...' });
    const snap = await ops.createSnapshot(vm.id, snapPrefix(job), 'Nodelift warm migration: base copy. Removed by the job.');
    this.log(job, 'info', `Snapshot ${snapPrefix(job)} taken (no memory, not quiesced). It is removed as soon as the disks are read.`);
    const ids: Record<string, string> = {};
    let bytes = 0;
    try {
      const sd = await this.snapDisksFor(job, vm, snap);
      const { api, name } = await this.findDomain(job, job.result!.instanceName!);
      for (let i = 0; i < n; i++) {
        if (signal.aborted) throw new Cancelled();
        const disk = vm.disks[i];
        const vol = w.volumes!.find((v) => v.index === i)!;
        const tag = n > 1 ? `Disk ${i + 1} of ${n}: ` : '';
        const dev = await this.attachSnapshotDisk(job, 'sync', sd[i].fileName, disk, ctx, signal, tag);
        const out = path.join(ctx.workDir, qcowName(job, i));
        const rate = rateMeter();
        await this.deps.converter.toQcow2(`/dev/${dev}`, out, (pct) => {
          this.setStep(job, 'sync', { progress: ((i + pct / 200) / n) * 100, detail: tag + [`reading ${pct.toFixed(0)}%`, fmtRate(rate((pct / 100) * disk.capacityBytes))].filter(Boolean).join(', ') });
        }, signal, 'raw', 'off');
        await this.releaseJobLeases(job, ctx, 'hotadd');
        const info = await this.deps.converter.info(out);
        await this.ensureOff(api, name);
        this.log(job, 'info', `${tag}${fmtGiB(info.actualSize)} read from ${disk.label}; writing it into ${vol.file} on ${api.conn.host}...`);
        await api.writeDisk(out, vol.file, vol.format, (pct) => {
          this.setStep(job, 'sync', { progress: ((i + 0.5 + pct / 200) / n) * 100, detail: `${tag}writing into the instance volume ${pct.toFixed(0)}%` });
        }, signal, engineSettings.get().dataCopyHours * 3600_000);
        bytes += info.actualSize;
        // The system disk copy stays: the cutover fixes run on it. The others are only needed until they are written.
        if (i === 0) w.base = out; else fs.rmSync(out, { force: true });
        ids[disk.key] = sd[i].changeId;
      }
    } finally {
      await this.releaseJobLeases(job, ctx, 'hotadd').catch(() => {});
      await this.dropSnapshot(job, snap);
    }
    w.changeIds = ids;
    w.rounds.push({ at: now(), kind: 'base', bytes, seconds: Math.round((Date.now() - t0) / 1000) });
  }

  /** One sync: only the areas changed since the last copy go to the instance. Returns the bytes sent. */
  private async warmRound(job: MigrationJob, vm: VmDetail, kind: 'delta' | 'final', ctx: RunCtx, signal: AbortSignal) {
    const w = this.warmOf(job);
    const ops = this.warmOps(job);
    const at: StepId = kind === 'final' ? 'hvm' : 'sync';
    await this.removeWarmSnapshots(job);
    const t0 = Date.now();
    const n = vm.disks.length;
    this.setStep(job, at, { progress: undefined, detail: `${kind === 'final' ? 'Final sync' : 'Sync'}: taking a snapshot...` });
    const snap = await ops.createSnapshot(vm.id, snapPrefix(job), `Nodelift warm migration: ${kind === 'final' ? 'final sync after the shutdown' : 'sync'}. Removed by the job.`);
    const next: Record<string, string> = {};
    let bytes = 0;
    try {
      const sd = await this.snapDisksFor(job, vm, snap);
      const { api, name } = await this.findDomain(job, job.result!.instanceName!);
      for (let i = 0; i < n; i++) {
        if (signal.aborted) throw new Cancelled();
        const disk = vm.disks[i];
        const tag = n > 1 ? `Disk ${i + 1} of ${n}: ` : '';
        const vol = w.volumes?.find((v) => v.index === i);
        const prev = w.changeIds?.[disk.key];
        if (!vol || !prev) throw new StepFailure(`The job has no record of the last copy of ${disk.label}. Cancel it and start a new one.`);
        const areas = mergeAreas(await ops.changedAreas(vm.id, snap, disk.key, disk.capacityBytes, prev), disk.capacityBytes);
        const size = areas.reduce((t, a) => t + a.length, 0);
        next[disk.key] = sd[i].changeId;
        if (!size) { this.log(job, 'info', `${tag}no changes on ${disk.label}.`); continue; }
        const dev = await this.attachSnapshotDisk(job, at, sd[i].fileName, disk, ctx, signal, tag);
        const delta = path.join(ctx.workDir, `${job.id}-delta-${i}.qcow2`);
        fs.rmSync(delta, { force: true });
        const rate = rateMeter();
        const sent = await this.deps.warmIo.buildDelta(`/dev/${dev}`, disk.capacityBytes, areas, delta, (done, total) => {
          this.setStep(job, at, { progress: ((i + (total ? done / total : 1) / 2) / n) * 100, detail: tag + [`reading ${fmtGiB(done)} of ${fmtGiB(total)} changed`, fmtRate(rate(done))].filter(Boolean).join(', ') });
        }, signal);
        await this.releaseJobLeases(job, ctx, 'hotadd');
        await this.ensureOff(api, name);
        await api.applyDelta(delta, vol.file, vol.format, (pct) => {
          this.setStep(job, at, { progress: ((i + 0.5 + pct / 200) / n) * 100, detail: `${tag}merging into the instance volume ${pct.toFixed(0)}%` });
        }, signal);
        if (i === 0 && w.base) await this.deps.warmIo.applyLocal(delta, w.base);
        fs.rmSync(delta, { force: true });
        bytes += sent;
        this.log(job, 'info', `${tag}${fmtGiB(size)} changed in ${areas.length} area(s) of ${disk.label} (${fmtGiB(sent)} read as whole clusters), merged into ${vol.file}.`);
      }
    } finally {
      await this.releaseJobLeases(job, ctx, 'hotadd').catch(() => {});
      await this.dropSnapshot(job, snap);
    }
    // Only now: a sync that failed halfway copies the same areas again next time.
    w.changeIds = { ...w.changeIds, ...next };
    w.rounds.push({ at: now(), kind, bytes, seconds: Math.round((Date.now() - t0) / 1000) });
    return bytes;
  }

  private async dropSnapshot(job: MigrationJob, snap: string) {
    try {
      await this.warmOps(job).removeSnapshot(snap);
      this.log(job, 'info', `Snapshot ${snapPrefix(job)} removed from the source VM.`);
    } catch (e) {
      this.log(job, 'warn', `Could not remove snapshot ${snapPrefix(job)}: ${(e as Error).message.replace(/\.$/, '')}. The job removes it before the next copy; or remove it in vCenter.`);
    }
  }

  /** Snapshots this job left on the source VM (a crash during a sync, a failed removal). */
  private async removeWarmSnapshots(job: MigrationJob) {
    const src = this.deps.source(job.sourceId ?? 'vc');
    if (!src.warm || fromFiles(job) || fromVme(job)) return;
    try {
      for (const sn of await src.warm().snapshotsNamed(job.vmId, snapPrefix(job))) {
        await src.warm().removeSnapshot(sn.id);
        this.log(job, 'info', `Leftover snapshot ${sn.name} removed from the source VM.`);
      }
    } catch (e) {
      this.log(job, 'warn', `Could not check the source VM for snapshots of this job: ${(e as Error).message.replace(/\.$/, '')}. Look for "${snapPrefix(job)}" in vCenter and remove it.`);
    }
  }

  private scheduleNext(job: MigrationJob, retry = false) {
    const w = this.warmOf(job);
    const every = job.options.syncMinutes ?? DEFAULT_SYNC_MINUTES;
    w.nextSyncAt = new Date(Date.now() + (retry ? Math.min(every, 10) : every) * MINUTE()).toISOString();
  }

  /** Starts the one due warm operation: a cutover first, then the sync that waited longest. One at a time. */
  private warmTick() {
    if (this.warmTimerBusy) return;
    const waiting = jobs.all().filter((j) => j.status === 'syncing' && j.result?.warm && !j.result.warm.busy && !this.controllers.has(j.id));
    const cut = waiting.find((j) => j.result!.warm!.cutoverAt);
    const due = waiting.filter((j) => j.result!.warm!.nextSyncAt && Date.parse(j.result!.warm!.nextSyncAt) <= Date.now())
      .sort((a, b) => a.result!.warm!.nextSyncAt!.localeCompare(b.result!.warm!.nextSyncAt!));
    const job = cut ?? due[0];
    if (!job) return;
    this.warmTimerBusy = true;
    void (cut ? this.cutover(job) : this.syncOnce(job)).catch((e) => console.error(`[warm ${job.id}] ${(e as Error).message}`)).finally(() => { this.warmTimerBusy = false; });
  }

  syncNow(id: string) {
    const job = jobs.get(id);
    if (!job) throw new Error('Job not found');
    if (job.status !== 'syncing' || !job.result?.warm) throw new Error('Only a warm job between syncs can sync now.');
    if (job.result.warm.busy) throw new Error('A sync of this job is already running.');
    if (job.result.warm.cutoverAt) throw new Error('The cutover of this job is about to start.');
    job.result.warm.nextSyncAt = now();
    this.log(job, 'info', 'Sync requested now.');
    this.emitNow(job);
    this.warmTick();
  }

  requestCutover(id: string) {
    const job = jobs.get(id);
    if (!job) throw new Error('Job not found');
    if (job.status !== 'syncing' || !job.result?.warm) throw new Error('Only a warm job that is syncing can cut over.');
    if (job.result.warm.cutoverAt) throw new Error('The cutover is already requested.');
    job.result.warm.cutoverAt = now();
    this.log(job, 'info', job.result.warm.busy || this.warmTimerBusy
      ? 'Cutover requested. It starts when the sync that is running now has finished.'
      : 'Cutover requested.');
    this.emitNow(job);
    this.warmTick();
  }

  private async syncOnce(job: MigrationJob) {
    const w = this.warmOf(job);
    const vm = job.snapshot!;
    const ac = new AbortController();
    this.controllers.set(job.id, ac);
    const ctx: RunCtx = { leaseIds: [], workDir: path.join(workRootDir(), job.id) };
    const n = w.rounds.filter((r) => r.kind === 'delta').length + 1;
    w.busy = true;
    this.setStep(job, 'sync', { status: 'running', progress: undefined, detail: `Sync ${n}: starting...` });
    this.emitNow(job);
    let cancelled = false;
    try {
      fs.mkdirSync(ctx.workDir, { recursive: true });
      const bytes = await this.warmRound(job, vm, 'delta', ctx, ac.signal);
      w.failures = 0;
      w.lastError = undefined;
      this.scheduleNext(job);
      this.log(job, 'info', `Sync ${n} done: ${fmtGiB(bytes)} changed. Next sync at ${clock(w.nextSyncAt)}.`);
      this.setStep(job, 'sync', { progress: undefined, detail: `Sync ${n} at ${clock(now())}: ${fmtGiB(bytes)} changed. Next at ${clock(w.nextSyncAt)}` });
    } catch (e) {
      cancelled = ac.signal.aborted;
      if (!cancelled) {
        w.failures = (w.failures ?? 0) + 1;
        w.lastError = (e as Error).message;
        this.scheduleNext(job, true);
        this.log(job, 'error', `Sync ${n} failed: ${w.lastError.replace(/\.$/, '')}. The source keeps running; the next sync at ${clock(w.nextSyncAt)} copies these changes again.`);
        this.setStep(job, 'sync', { progress: undefined, detail: `Sync ${n} failed, next try at ${clock(w.nextSyncAt)}` });
      }
    } finally {
      await this.releaseJobLeases(job, ctx).catch(() => {});
      w.busy = false;
      this.controllers.delete(job.id);
      this.emitNow(job);
    }
    if (cancelled) await this.cancelWarm(job);
  }

  /** Cancel between syncs: the source VM was never stopped, so only the job's snapshots and files go. */
  private async cancelWarm(job: MigrationJob) {
    if (job.status !== 'syncing') return;
    job.status = 'cancelled';
    job.error = 'Cancelled by the user';
    job.endedAt = now();
    // Not 'failed': nothing went wrong, the job was stopped by choice.
    this.setStep(job, 'sync', { status: 'skipped', endedAt: now(), progress: undefined, detail: 'Cancelled' });
    for (const st of job.steps) if (st.status === 'pending') st.status = 'skipped';
    await this.removeWarmSnapshots(job);
    fs.rmSync(path.join(workRootDir(), job.id), { recursive: true, force: true });
    const r = job.result;
    this.log(job, 'warn', `Cancelled. The source VM keeps running and its disks were not changed (CBT stays on).${r?.instanceId ? ` Instance #${r.instanceId} "${r.instanceName}" is left stopped in VME: delete it in VME Manager.` : ''}`);
    this.emitNow(job);
  }

  private async cutover(job: MigrationJob) {
    const w = this.warmOf(job);
    const vm = job.snapshot!;
    const ac = new AbortController();
    const signal = ac.signal;
    this.controllers.set(job.id, ac);
    const ctx: RunCtx = { leaseIds: [], workDir: path.join(workRootDir(), job.id) };
    job.status = 'running';
    w.phase = 'cutover';
    w.busy = true;
    const last = w.rounds[w.rounds.length - 1];
    this.setStep(job, 'sync', { status: 'done', endedAt: now(), progress: undefined, detail: `${w.rounds.length} cop${w.rounds.length === 1 ? 'y' : 'ies'}${last ? `, last at ${clock(last.at)}` : ''}` });
    this.log(job, 'info', 'Cutover: the source VM is shut down, the last changes are copied, the drivers and network are prepared, then the instance starts.');
    this.emitNow(job);
    try {
      fs.mkdirSync(ctx.workDir, { recursive: true });
      // Before anything stops: the node must still take the final sync.
      await this.step(job, 'shutdown', async () => {
        this.setStep(job, 'shutdown', { detail: 'Checking that the HVM node takes the final sync...' });
        await this.probeWarmNode(job);
        await this.shutdown(job, vm, signal);
      });
      await this.step(job, 'hvm', () => this.warmFinish(job, vm, ctx, signal));
      await this.step(job, 'agent', () => this.agentStep(job, vm, signal));
      await this.step(job, 'cleanup', async () => {
        if (job.options.keepWorkFiles) { this.setStep(job, 'cleanup', { detail: `Work files kept in ${ctx.workDir}` }); return; }
        fs.rmSync(ctx.workDir, { recursive: true, force: true });
        this.setStep(job, 'cleanup', { detail: 'Work files deleted' });
      });
      job.status = 'done';
      w.phase = 'done';
      job.result!.resumable = false;
      this.log(job, 'info', `Done. VME instance #${job.result!.instanceId} (${job.result!.instanceStatus}).`);
    } catch (e) {
      if (!signal.aborted && !job.result?.sourcePoweredOff) {
        // Nothing has stopped yet: back to syncing, so a refused shutdown does not throw the copy away.
        job.status = 'syncing';
        w.phase = 'syncing';
        w.cutoverAt = undefined;
        for (const id of ['shutdown', 'hvm'] as const) Object.assign(this.getStep(job, id), { status: 'pending', detail: undefined, progress: undefined, startedAt: undefined, endedAt: undefined });
        this.scheduleNext(job, true);
        this.setStep(job, 'sync', { status: 'running', endedAt: undefined, detail: `Cutover stopped; next sync at ${clock(w.nextSyncAt)}` });
        this.log(job, 'error', `Cutover stopped before the source VM was shut down: ${(e as Error).message.replace(/\.$/, '')}. The job keeps syncing; fix the cause and click Cut over again.`);
      } else {
        this.failJob(job, e, signal, ctx);
      }
    } finally {
      w.busy = false;
      await this.endJob(job, ctx);
    }
  }

  /** After the shutdown: final sync, fixes on an overlay of the system disk copy, SATA switch if needed, start. */
  private async warmFinish(job: MigrationJob, vm: VmDetail, ctx: RunCtx, signal: AbortSignal) {
    const w = this.warmOf(job);
    const work = hostWork(vm, job.options);
    const bytes = await this.warmRound(job, vm, 'final', ctx, signal);
    this.log(job, 'info', `Final sync done: ${fmtGiB(bytes)} changed since the last sync.`);
    const legacy = isWindowsLegacy(vm, job.options);
    const inject = guestOsOf(vm) === 'windows' && job.options.offlineFix !== false && !legacy;
    const nics = job.options.keepStaticIp !== false ? job.result?.network ?? [] : [];
    const { api, name } = await this.findDomain(job, job.result!.instanceName!);
    const keep = 'The source VM stays off and the instance stays stopped; power the source VM back on with the rollback button if needed.';
    if (inject || legacy || nics.length) {
      if (!w.base || (!config.mock && !fs.existsSync(w.base))) {
        throw new StepFailure(`The worker's copy of the system disk is missing (${w.base ?? 'not recorded'}), so the drivers and network cannot be prepared. ${keep}`);
      }
      const ov = path.join(ctx.workDir, `${job.id}-fixes.qcow2`);
      fs.rmSync(ov, { force: true });
      await this.deps.warmIo.overlay(w.base, ov);
      if (inject) await this.offlineWinFix(job, ov, signal, vm.disks.length > 1, 'hvm');
      await this.prepareGuest(job, vm, ov, legacy, signal, 'hvm');
      await this.ensureOff(api, name);
      const root = w.volumes!.find((v) => v.index === 0)!;
      try {
        await api.applyDelta(ov, root.file, root.format, (pct) => this.setStep(job, 'hvm', { progress: pct, detail: `Writing the fixes into the system volume ${pct.toFixed(0)}%` }), signal);
      } catch (e) {
        if (signal.aborted) throw new Cancelled();
        throw new StepFailure(`Writing the driver and network fixes into ${root.file} failed: ${(e as Error).message} ${keep}`);
      }
      fs.rmSync(ov, { force: true });
      this.log(job, 'info', 'Driver and network changes written into the instance\'s system volume.');
    }
    if (work.sles || work.legacy) {
      this.setStep(job, 'hvm', { progress: undefined, detail: `${work.legacy ? 'Windows legacy mode' : 'SLES 11'}: checking for SATA disks and an e1000 NIC...` });
      try {
        const r = await api.convertSataE1000(name);
        for (const c of r.changes) this.log(job, 'info', `Definition changed: ${c}.`);
        if (r.changes.length) this.log(job, 'info', `Original definition kept at ${r.backup} on ${api.conn.host}.`);
        else this.log(job, 'info', `Domain ${name} already has SATA disks and an e1000 NIC (set by VME); nothing to switch.`);
        job.result!.slesConverted = true;
      } catch (e) {
        throw new StepFailure(`SATA/e1000 switch failed: ${(e as Error).message} ${keep}`);
      }
    }
    job.result!.hostDone = true;
    await this.startAfterHost(job, work, api, name, 'shut off', signal);
  }

  // Attached disks (HotAdd source disks and temporary scratch disks).

  private async releaseJobLeases(job: MigrationJob, ctx: RunCtx, kind?: DiskLease['kind']) {
    // Newest first: the source disk (HotAdd) is released before the scratch disk.
    for (const id of [...ctx.leaseIds].reverse()) {
      const l = leases.all().find((x) => x.id === id);
      if (!l) { ctx.leaseIds = ctx.leaseIds.filter((x) => x !== id); continue; }
      if (kind && l.kind !== kind) continue;
      try {
        await this.releaseLease(l, job);
        ctx.leaseIds = ctx.leaseIds.filter((x) => x !== id);
      } catch { /* logged in releaseLease; lease kept for a manual retry */ }
    }
  }

  async releaseLease(l: DiskLease, job?: MigrationJob) {
    const what = l.kind === 'hotadd' ? `source disk ${l.fileName}` : `temporary vdisk ${l.fileName}`;
    try {
      const sameBoot = l.bootId === bootId();
      if (l.mountPath) await unmountPath(l.mountPath);
      if (l.linuxDev && sameBoot) await dropDisk(l.linuxDev);
      if (l.scsiAddr && sameBoot) await deleteScsiDevice(l.scsiAddr);
      const removed = await this.deps.source(l.sourceId).workerOps().removeDisk(l.workerMoref, l.deviceKey, l.kind === 'tempdisk', l.fileName);
      // LSI Logic does not tell Linux about the removal; a device that appeared late would stay behind.
      if (l.scsiAddr && sameBoot) await deleteScsiDevice(l.scsiAddr);
      leases.remove(l.id);
      const What = what[0].toUpperCase() + what.slice(1);
      if (job) {
        if (removed) this.log(job, 'info', `${What} detached from the worker${l.kind === 'tempdisk' ? ' and deleted' : ''}.`);
        else this.log(job, 'warn', `${What} was no longer attached to the worker VM at detach time. Check the worker's Edit Settings if unsure.`);
      }
    } catch (e) {
      const hint = l.kind === 'hotadd'
        ? 'Detach by hand: Edit Settings on the worker VM, remove that hard disk with "Remove from virtual machine" (do NOT delete files).'
        : 'Detach it from the worker VM by hand, then delete its VMDK file on the datastore.';
      if (job) this.log(job, 'error', `Could not detach ${what}: ${(e as Error).message}. ${hint}`);
      throw e;
    }
  }

  /** After a restart, detach whatever a crashed job left on the worker, and the snapshots of a warm job cut short. */
  async recoverLeases() {
    for (const job of jobs.all().filter((j) => j.result?.warm?.cleanup)) {
      await this.removeWarmSnapshots(job);
      job.result!.warm!.cleanup = false;
      this.emitNow(job);
    }
    for (const l of leases.all()) {
      if (l.keep) continue; // converted files kept for Resume; detached from the Worker page
      const job = jobs.get(l.jobId);
      if (job && (job.status === 'running' || job.status === 'queued')) continue;
      await this.releaseLease(l, job).catch((e) => console.error(`[lease ${l.id}] ${(e as Error).message}`));
      if (job) this.emitNow(job);
    }
  }

  // State helpers.

  private getStep(job: MigrationJob, id: StepId) {
    let st = job.steps.find((s) => s.id === id);
    if (!st) {
      // Jobs from before 0.9.2 have no agent step: insert it in its place when a resume reaches it.
      st = { id, status: 'pending' };
      const order = orderOf(job);
      const at = job.steps.findIndex((s) => order.indexOf(s.id) > order.indexOf(id));
      job.steps.splice(at < 0 ? job.steps.length : at, 0, st);
    }
    return st;
  }

  private setStep(job: MigrationJob, id: StepId, patch: Partial<JobStep>) {
    Object.assign(this.getStep(job, id), patch);
    this.emitSoon(job);
  }

  private log(job: MigrationJob, level: 'info' | 'warn' | 'error', msg: string) {
    job.log.push({ t: now(), level, msg });
    this.emitSoon(job);
  }

  private emitSoon(job: MigrationJob) {
    if (this.emitTimers.has(job.id)) return;
    this.emitTimers.set(job.id, setTimeout(() => this.emitNow(job), 400));
  }

  private emitNow(job: MigrationJob) {
    const t = this.emitTimers.get(job.id);
    if (t) clearTimeout(t);
    this.emitTimers.delete(job.id);
    saveSoon();
    this.deps.emit(job);
  }
}
