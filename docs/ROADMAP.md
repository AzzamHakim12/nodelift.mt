# Roadmap

Current release: **0.9.0** (Batches 1 to 3 plus K and L: stall-based provisioning wait, resume,
space checks, shared disks, orphan disks, static IP, Windows legacy mode, AD and Entra, appliance
hardening, packaging, logo). Details in CHANGELOG.md. Every batch needs Azzam's go-ahead.

## Done in 0.9.0

A (provisioning wait), C (space checks and estimate), D (shared disks and clusters), E (orphan
disks), J1 (Windows 2008 R2 clear stop), B (static IP), J2 (Windows legacy mode), F (packaging and
OVA sizes), G (hardening: 1 as a documented list, 3, 4, 5, 6, 7, 8, built JS, console Users; 2
skipped, see DECISIONS), I (logo), K (domain controllers and Entra Connect), L (very large VMs:
resume, data copy limit, compression advice).

## Lab checks for 0.9.0 (not testable in demo mode)

- Windows static IP first-boot step on a real disk (Server 2019/2022), and on the 2008 R2 clone in
  legacy mode (SATA + e1000 boot, IP set).
- Linux static IP on SLES 12/15 and RHEL 7/8 on a VLAN without DHCP; multi-NIC naming.
- Real VME virtual image status values after upload, and Finalizing timing to calibrate the
  provisioning limits (base and per 100 GB).
- `diskUsers` partner lookup and NIC disconnect on a real vCenter; the least-privilege role list in
  the README.
- Entra pause on a real ADSync server; DC detection on 2008 R2 and 2019.
- OVA: build, Configuration page (Lab/Production) in vCenter, nested virtualization, GRUB lock at
  boot, Users and SSH auto-off, update from a 0.9.0 package.
- Space check with a thin temp disk on a nearly full datastore (stop at 5%).

## Batch 4: offline update bundle (H)

Signed offline update bundle for appliances (Worker page and/or console), so an appliance without
internet can be upgraded. Not requested yet; waiting on Azzam's decisions.

## Also open

- Regression tests in the repo (the 0.8.0 checks lived in a scratch folder and are gone).
- Real-world checks still missing for 0.8.0: OVA deploy on vCenter, vApp properties, PVSCSI boot,
  vCenter accepting the qemu-img streamOptimized VMDK.
- Why VME stays in Finalizing (needs the instance History tab from the lab).
