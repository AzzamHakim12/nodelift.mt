import type { VmDetail } from './api';

export interface VmFlag { level: 'block' | 'warn' | 'info'; text: string }

/** Client-side mirror of the server preflight, so problems show before a job is created. */
export const isSles11 = (vm: Pick<VmDetail, 'guestOS' | 'guestFullName'>) =>
  /^SLES_?11/i.test(vm.guestOS) || /SUSE Linux Enterprise( Server)? 11\b/i.test(vm.guestFullName ?? '');

/** `hvmHosts`: saved HVM hosts; multi-disk and SLES 11 VMs need one after provisioning. */
export function vmFlags(vm: VmDetail, hvmHosts = 1): VmFlag[] {
  const f: VmFlag[] = [];
  const hostNote = hvmHosts ? '' : ', needs an HVM host';
  if (vm.disks.length > 1) f.push({ level: hvmHosts ? 'info' : 'warn', text: `${vm.disks.length} disks${hostNote}` });
  if (isSles11(vm)) f.push({ level: hvmHosts ? 'info' : 'warn', text: `SLES 11: SATA + e1000${hostNote}` });
  if (vm.disks.some((d) => d.isSnapshotDelta)) f.push({ level: 'block', text: 'Has snapshots' });
  if (vm.powerState === 'SUSPENDED') f.push({ level: 'block', text: 'Suspended' });
  const os = `${vm.guestOS} ${vm.guestFullName ?? ''}`;
  if (/2003|LONGHORN|Server 2008(?! R2)/i.test(os)) f.push({ level: 'warn', text: 'Old OS, no VirtIO support' });
  else if (/2008 R2|WINDOWS_7_SERVER|2012|WINDOWS_8_SERVER/i.test(os)) f.push({ level: 'warn', text: 'OS not officially supported' });
  if (vm.firmware === 'EFI') f.push({ level: 'info', text: 'UEFI' });
  if (vm.powerState === 'POWERED_ON') f.push({ level: 'info', text: 'Will be shut down' });
  return f;
}

export const isBlocked = (vm: VmDetail) => vmFlags(vm).some((x) => x.level === 'block');
