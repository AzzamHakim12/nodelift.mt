Precheck scripts from the VME Migration Kit, used by the Precheck VirtIO step through VMware Tools.

  vme-precheck-windows.ps1          Windows 10/11, Server 2016-2025
  vme-precheck-new-linux-distro.sh  Debian, Ubuntu, RHEL/Rocky/Alma 7+, SUSE 12+
  vme-precheck-sles11-rhellold.sh   SLES 11 (picked automatically)
  vme-disks-linux.sh                multi-disk check, Linux (before and after migration)
  vme-disks-windows.ps1             multi-disk check, Windows (before and after migration)
  hvm-sles11-rhellold-convert.sh    SLES 11 on the HVM node: disks to SATA, NIC to e1000
  vme-linux-legacy.sh               older Linux: VMware X driver, VMware Tools, udev NIC names, ifcfg HWADDR
                                    (added by Nodelift, not part of the original kit)
  virtio-win-guest-tools.exe        driver source, uploaded only when a fix runs

To use a newer kit or virtio-win package, upload it on the Worker page (Precheck kit and Windows
drivers). Uploads are kept next to this bundled set and are used only after you pick them.
