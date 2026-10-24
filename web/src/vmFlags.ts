import type { VmDetail } from './api';

export interface VmFlag { level: 'block' | 'warn' | 'info'; text: string }

/** Client-side mirror of the server preflight, so problems show before a job is created. */
export const isSles11 = (vm: Pick<VmDetail, 'guestOS' | 'guestFullName'>) =>
  /^SLES_?11/i.test(vm.guestOS) || /SUSE Linux Enterprise( Server)? 11\b/i.test(vm.guestFullName ?? '');

/** Windows older than Server 2012 (server mirror in precheck.ts): PowerShell 2.0, no drivers in current virtio-win. */
export function isOldWindows(vm: Pick<VmDetail, 'guestOS' | 'guestFullName'>) {
  const s = `${vm.guestOS} ${vm.guestFullName ?? ''}`;
  if (/2012|2016|2019|2022|2025|Windows 1[01]/i.test(s)) return false;
  return /WINDOWS_7|LONGHORN|WINNET|WIN_2000|WIN_XP|WIN_VISTA|2003|Server 2008|Windows 7|Windows Vista|Windows XP/i.test(s);
}

export const isWindowsVm = (d: Pick<VmDetail, 'guestOS' | 'guestFullName'>) => /WIN/i.test(d.guestOS) || /windows/i.test(d.guestFullName ?? '');

/** Windows legacy mode for this VM under the chosen option (auto: older than Server 2012). */
export const usesLegacyBus = (vm: Pick<VmDetail, 'guestOS' | 'guestFullName'>, mode: 'auto' | 'on' | 'off' = 'auto') =>
  isWindowsVm(vm) && (mode === 'on' || (mode === 'auto' && isOldWindows(vm)));

export const sharedDisks = (vm: VmDetail) => vm.disks.filter((d) => d.sharing === 'multiwriter' || (d.sharedBus && d.sharedBus !== 'noSharing'));

/** `hvmHosts`: saved HVM hosts; multi-disk, SLES 11 and Windows legacy VMs need one after provisioning. */
export function vmFlags(vm: VmDetail, hvmHosts = 1): VmFlag[] {
  const f: VmFlag[] = [];
  const hostNote = hvmHosts ? '' : ', needs an HVM host';
  if (vm.disks.length > 1) f.push({ level: hvmHosts ? 'info' : 'warn', text: `${vm.disks.length} disks${hostNote}` });
  if (isSles11(vm)) f.push({ level: hvmHosts ? 'info' : 'warn', text: `SLES 11: SATA + e1000${hostNote}` });
  if (vm.disks.some((d) => d.isSnapshotDelta)) f.push({ level: 'block', text: 'Has snapshots' });
  if (sharedDisks(vm).length) f.push({ level: 'block', text: 'Shared disk (cluster)' });
  if (vm.powerState === 'SUSPENDED') f.push({ level: 'block', text: 'Suspended' });
  const os = `${vm.guestOS} ${vm.guestFullName ?? ''}`;
  if (isWindowsVm(vm) && isOldWindows(vm)) f.push({ level: hvmHosts ? 'info' : 'warn', text: `Windows legacy mode: SATA + e1000${hostNote}` });
  else if (/2012|WINDOWS_8_SERVER/i.test(os)) f.push({ level: 'warn', text: 'OS not officially supported' });
  if (vm.firmware === 'EFI') f.push({ level: 'info', text: 'UEFI' });
  if (vm.powerState === 'POWERED_ON') f.push({ level: 'info', text: 'Will be shut down' });
  return f;
}

export const isBlocked = (vm: VmDetail) => vmFlags(vm).some((x) => x.level === 'block');
