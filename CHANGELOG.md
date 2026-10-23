# Changelog

Versions before 0.6.0 were not recorded here.

## 0.8.0
- Appliance OVA (`appliance/build-ova.sh`): Ubuntu 24.04, EFI, PVSCSI, VMXNET3, a thin work disk,
  vApp properties for the vCenter Customize template page.
- Console on the VM screen: password on first start, network (DHCP or static, VLAN, rollback after
  60 s), host name, network test, time and NTP, SSH, service log, shell, ink and paper colours.
- First boot: own SSH host keys, deployment settings, work disk formatted and mounted, root grows.

## 0.7.0
- Kit and virtio-win versions on the Worker page: upload, keep side by side, pick the one in use.
- Finished Toolkit runs can be removed, one at a time or all finished runs of a tab.
- Worker page describes what each kit file is for instead of its file name.

## 0.6.4
- `vme-linux-legacy.sh` no longer flags open-vm-tools. Kit scripts ship executable.

## 0.6.3
- `vme-linux-legacy.sh` runs on bash 3.2 (no `case` inside `$( )`).

## 0.6.2
- Older Linux (SLES 10/11, RHEL and CentOS 5 to 7) prepared during the precheck and from a Toolkit
  tab: xorg driver, VMware Tools at boot, NIC names, `HWADDR`.

## 0.6.1
- Instance names with prefix, suffix and per-VM name (letters, digits, `-`).
- HVM domain names with spaces are read correctly. "Retry host step" for jobs that stopped there.

## 0.6.0
- Multi-disk VMs, SLES 11 switched to SATA and e1000, Toolkit menu (multi-disk check, SLES 11
  convert). Both use SSH to an HVM node.
