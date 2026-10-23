// What each kit file is for, in words. Shared by the server and the web UI, so this file must stay free of
// Node imports. The Worker page shows these instead of file names.

export interface KitFileInfo { name: string; purpose: string; where: string }

export const KIT_FILE_INFO: KitFileInfo[] = [
  { name: 'vme-precheck-windows.ps1', purpose: 'Windows precheck: VirtIO storage and network drivers, boot settings', where: 'In the Windows VM, before migration' },
  { name: 'vme-precheck-new-linux-distro.sh', purpose: 'Linux precheck: VirtIO drivers in initramfs, fstab, guest agent', where: 'In the Linux VM, before migration' },
  { name: 'vme-precheck-sles11-rhellold.sh', purpose: 'Precheck for SLES 11 and older RHEL: device.map, menu.lst, initrd, NIC', where: 'In the Linux VM, before migration' },
  { name: 'vme-disks-linux.sh', purpose: 'Multi-disk check for Linux: disk layout record, fstab, mounts', where: 'In the Linux VM, before and after migration' },
  { name: 'vme-disks-windows.ps1', purpose: 'Multi-disk check for Windows: SAN policy, drive letters', where: 'In the Windows VM, before and after migration' },
  { name: 'vme-linux-legacy.sh', purpose: 'Older Linux: display driver, VMware Tools at boot, NIC names, HWADDR', where: 'In the Linux VM, before and after migration' },
  { name: 'hvm-sles11-rhellold-convert.sh', purpose: 'SLES 11 on VME: disks to SATA and the NIC to e1000', where: 'On the HVM node' },
  { name: 'virtio-win-guest-tools.exe', purpose: 'Windows drivers (virtio-win guest tools)', where: 'In the Windows VM, and in the converted disk' },
];

export const DRIVER_FILE = 'virtio-win-guest-tools.exe';
export const SCRIPT_FILES = KIT_FILE_INFO.map((f) => f.name).filter((n) => n !== DRIVER_FILE);
export const kitFileInfo = (name: string) => KIT_FILE_INFO.find((f) => f.name === name);

export type KitKind = 'kit' | 'virtio';

export interface KitVersionFile { name: string; bytes: number; sha256: string }
export interface KitVersion {
  id: string;
  kind: KitKind;
  label: string;
  source: 'bundled' | 'upload';
  addedAt?: string;
  note?: string;
  files: KitVersionFile[];
}
