# Roadmap

Current release: **0.9.9** (precheck over WinRM/SSH without Guest Operations, qcow2 appliance for VME, kit advice in the
job log), on top of 0.9.8 (agent never uses 0.0.0.0, VME API timeout retried, kit wording), 0.9.7 (SLES detection, ISO
eject after power-off, btrfs roots, agent power lag), 0.9.6 (WinRM upload length, reinstall without Win32_Product),
0.9.5 (Windows check port, strict templates), 0.9.4 (WinRM MD4, reload notice, `npm test`), 0.9.3 (HVM-only agent list),
0.9.2 (VME agent) and 0.9.1 (signed updates).
Details in CHANGELOG.md. Every batch needs Azzam's go-ahead.

## Done in 0.9.7

The four lab fixes of 2026-11-28 (SLES detection from VMware Tools, ISO eject after power-off with no paused VM, btrfs
snapshot roots, agent step and VME power lag) plus tests, including a whole demo job through the API. Not in this batch:
- QEMU Guest Agent for Linux at convert: skipped. Without a package source on the VM (an unregistered SLES has none) it
  cannot be installed offline either; virt-v2v uses the guest's repositories too. The fix stays in the guest: register,
  or add the installation media as a repository.
- Precheck over WinRM/SSH and the qcow2 appliance: moved to 0.9.8. Neither can be proven in a build session (the first
  needs real guests, the second a loop-device build), and both would ship untested.

## Done in 0.9.6

Lab (0.9.5): every check passed, then the install upload failed with "The command line is too long". Upload pieces
fixed and measured with the real pywinrm encoding; reinstall no longer touches Win32_Product. Feature batch moves to 0.9.7.

## Done in 0.9.5

Lab on FM-WS2019-migrated (0.9.4): login worked, then the check said the VM could not reach the Manager on 443, while
`Test-NetConnection` from the VM said True. Cause: the port placeholder in the Windows check was never filled. Fixed,
templates made strict, reinstall made safe, tests run the bash scripts for real. The Windows scripts could not be run
here (no PowerShell in the session); the lab Check only run is their test. Feature batch moved on (now 0.9.7).

## Done in 0.9.4

WinRM "unsupported hash type md4" fixed (own MD4 in `winrm-run.py`, reproduced with Ubuntu 24.04's python3-winrm 0.4.3
and ntlm-auth 1.5.0 against a fake WinRM server), worker-side error hint, `index.html` no-cache, update reload notice,
first regression tests (`npm test`, 8 tests). The feature batch moved on (now 0.9.6).

## Done in 0.9.3

Hotfix after the first lab look at Toolkit, VME agents (2026-11-28): HVM-only list, paging, Host column, Powered on only,
QEMU GA state, key renamed. The batch first planned as 0.9.3 is now 0.9.4.

## Done in 0.9.2

VME agent (job step with install / script only / off, Toolkit VME agents for many VMs, pre-checks, apiKey masked,
download script), network check from the server's interfaces, estimate by used data, `build-ova.sh` unmount fix,
`release-keys/hfzhakim-2026.pub` (renamed `nodelift-2026.pub` in 0.9.3).

## Lab checks for 0.9.2

- Toolkit, VME agents on RA-Win2025 and a Linux VM: install, then `agentInstalled` true in VME.
- The VERIFY items in README, VME agent: `PUT /api/servers/:id` with `sshHost`, `install-agent`,
  `/api/appliance-settings`, the hypervisor filter of `/api/servers`, the Linux `agentInstall` URL and the agent process
  name (`morphd` / `morpheus-node`), `/api/instances/:id` containers to server.
- Windows 2008 R2: the TLS 1.2 check message, and the install after KB3154518 or .NET 4.5+.
- Network check on 9.0.1 now reads `interfaces[].network` from the server: expect "Network check: ..., as chosen".
- OVA build on the EFI host with the repo's `build-ova.sh` (no local edit needed any more).
- First signed `.nlu` (0.9.2) installed from the System page, then Restore.

## Done in 0.9.8

The three lab fixes of 2026-11-28 (FM-TestSUSE) with tests: the agent never tries 0.0.0.0, loopback, link-local,
broadcast, multicast or the worker's own addresses (from VME data, the job and typed input); a lost VME API call while
waiting for the instance is retried, and only a status VME reports fails the step; the Linux kit gives the repository
fix for qemu-guest-agent instead of "skip guest tools". The feature items moved to 0.9.9, because none of them can be
proven in a build session and Azzam asked for no mistakes:
- Precheck over WinRM/SSH needs real guests without VMware Tools Guest Operations.
- The qcow2 appliance is more than a format: the first boot reads its settings from VMware Tools (OVF properties), the
  image carries open-vm-tools, and the worker's hot-add and ISO steps expect to run as a vCenter VM. It needs a design
  for running on HVM first, then a loop-device build and a boot on HVM.
- Import VMDK/OVA as a source is a new source type (upload, storage, the convert path without vCenter).
- `.nlu` for the appliance layer is the riskiest item and stays last.

Lab checks for 0.9.8: the agent step on a DHCP VM without QEMU Guest Agent now says "VME knows no usable IP address"
(log line "not trying 0.0.0.0 ..."), and the SUSE repository commands from the kit (`zypper ar` with the Full ISO).

## Done in 0.9.9

- Kit advice under WARN/FAIL in the job log and the Toolkit (lab, FM-TestSUSE: the WARN ended in a colon).
- Precheck over WinRM/SSH, check only, when VMware Tools runs but Guest Operations are not available; it uses the IP
  vCenter reports. Not covered yet: a VM where VMware Tools does not run at all (vCenter then knows no IP), and the
  multi-disk and older-Linux checks over the network.
- `build-ova.sh` writes the OVA and a qcow2 for VME, with `SHA256SUMS`. Design for a worker on VME: HotAdd and the
  temporary vdisk need a worker VM in vCenter, every other step works over the network (appliance/README.md).

Lab checks for 0.9.9:
- Deploy the OVA in vCenter (first OVA since 0.8.x): console, password, work disk, a test job.
- The qcow2 as a VME virtual image (UEFI) with a second disk: console network, password, web interface, a job with
  Stream or Export. (Booted in QEMU with UEFI and virtio to the password screen in the build session.)
- Precheck over SSH and WinRM on a VM with Guest Operations disabled (`guest.commands.enabled = "FALSE"` in its
  advanced settings).

## Batch 0.9.10 (approved by Azzam 2026-11-29)

Security first, then the findings from deploying the qcow2 on VME (lab 2026-11-29), then two features.

Security (review 2026-11-29: npm audit, the auth, credential, SSH, WinRM and update code, advisories up to Oct 2026):
1. Update `fast-xml-parser` (critical, reads vCenter replies) and `express`/`body-parser` (high, DoS before login).
   `npm audit --omit=dev` becomes part of `npm test`.
2. HTTPS on port 443, so the address is `https://<ip>` without a port. Self-signed certificate made on first start and
   kept in the data folder; an own certificate can be uploaded on the System page. Port 80 and 8080 redirect to HTTPS,
   the session cookie gets `Secure`, the console shows the https address. `install.sh`: `VMM_PORT` stays settable,
   443 by default when free, else 8080.
3. Login limit per IP (for example 5 failures, then 15 min wait) and failed logins in the server log.
4. Security headers: `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, a CSP, no `X-Powered-By`. Error replies to
   the browser without internal paths; the detail goes to the server log.
5. vCenter, ESXi and VME with "allow self-signed": pin the certificate fingerprint on first connect like SSH, refuse and
   warn when it changes, with a "trust the new certificate" action in Connections.

Appliance on VME (lab 2026-11-29: Memory empty in the custom plan, SeaBIOS hang, "waiting for network", red Worker box):
6. qemu-guest-agent in the image, so VME sees the IP and the instance becomes Running.
7. Hybrid image: BIOS and UEFI boot (BIOS boot partition plus GRUB for both).
8. Worker page on HVM/KVM: a neutral note instead of the red "not found" box; Auto never picks HotAdd or the temporary
   vdisk on such a worker.
9. appliance/README.md: the qcow2 carries no hardware settings (set Memory or use a 4 vCPU / 8 GB plan), UEFI on (until
   item 7), second disk, compression zstd to halve the upload.

Features:
10. Export and import of the worker settings (Connections, guest accounts, settings) as one file encrypted with a
    password, for moving to a new worker and as a backup.
11. Precheck with a typed address in the Toolkit for VMs where VMware Tools does not run, and the multi-disk and
    older-Linux checks over WinRM/SSH.

Close: security review by a separate agent that did not write the code (login, credentials, SSH/WinRM, `.nlu`); Azzam
picks which findings get fixed. Lab: OVA and qcow2 deploy, https address, settings import on a second worker.

## Batch 0.9.11 (proposed)

- Import VMDK/OVA as a source (migrate from files, without vCenter).
- `.nlu` that also updates the appliance layer: Ubuntu packages and settings, with a safe rollback (last: highest risk).
- Optional: GitHub Actions builds the OVA and qcow2 for each release and attaches them.

## Proposed later versions (not approved yet)

| Version | Content |
|---|---|
| 0.10.0 | New UI framework (draft first) and warm migration |
| 0.11.0 | Proxmox source |
| 0.12.0 | Nutanix source |
| 0.13.0 | PostgreSQL DB cutover |
| 0.14.0 | Nutanix target (only on demand) |
| Unscheduled | Storage snapshots, Sangfor, parallel data-disk write, ora2pg report |
| Skipped | QEMU Guest Agent for Linux at convert: no package source offline (2026-11-28) |
| Skipped | Mode for VMware without API license and read method "SSH from ESXi": no unlicensed ESXi to test on (Azzam, 2026-11-28) |

## Lab checks still open from 0.9.1 and 0.9.0

- Signed bundle on the appliance: System page install, console install, automatic rollback, Restore.
- Windows first-boot retry on the 2008 R2 legacy run (`C:\Windows\Temp\nodelift-network.log`).
- Linux static IP on SLES 12/15 and RHEL 7/8 on a VLAN without DHCP; multi-NIC naming.
- Real VME virtual image status values and Finalizing timing; `diskUsers` and NIC disconnect on real vCenter.
- Entra pause on a real ADSync server; DC detection on 2008 R2 and 2019.
- OVA: Configuration page in vCenter, nested virtualization, GRUB lock at boot.

## Not now

- Warm migration (snapshot + CBT, read through HotAdd, cutover in minutes; storage snapshots on NFS and
  HPE Alletra later). Discussed 2026-10-25; Azzam: not now (now proposed for 0.10.0).

## Also open

- More regression tests: `npm test` covers MD4, the HVM filter, paging, apiKey masking and key names; the engine and the
  wizard flows are not covered yet.
- Why VME stays in Finalizing (needs the instance History tab from the lab).
- Tested in demo mode and with mocks only: API flows and UI click-through. Anything against a real vCenter, VME or HVM
  host needs the lab.
