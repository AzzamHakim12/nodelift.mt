# Roadmap

Current release: **0.9.15** (several VME Managers, VME as a source, Inventory, Connections and Overview reworked, legacy-mode fixes; released 2026-12-23, OVA and qcow2 on the release).
qemu-guest-agent and BIOS+UEFI boot), on top of 0.9.9 (precheck over WinRM/SSH without Guest Operations, qcow2 appliance
for VME, kit advice in the job log), 0.9.8 (agent never uses 0.0.0.0, VME API timeout retried, kit wording), 0.9.7 (SLES detection, ISO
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

## Done in 0.9.10

Security and the appliance on VME (plan of 2026-11-29, split by Azzam into 0.9.10 and 0.9.11):
- `fast-xml-parser` 5.12.1 and `body-parser` 1.20.9; `npm test` runs `scripts/audit.mjs` first.
- HTTPS on 443 with a self-signed certificate (own certificate on the System page), 80 and 8080 redirect, 8080 still
  serves 127.0.0.1, `Secure` cookie, console and install.sh show the https address, HTTP fallback when 443 is taken.
  On for the appliance and new installs only; an upgraded worker switches with `VMM_TLS=1`.
- Login limit per address, failed logins logged; security headers; short replies for malformed requests.
- Pinning of self-signed vCenter, ESXi and VME certificates, with "Trust the new certificate" in Connections.
- Appliance: qemu-guest-agent, BIOS and UEFI boot, Worker page note on KVM, README for deploying on VME.
- Security review by a separate agent that did not write the code: 11 findings (1 high, 4 medium or low-medium, the
  rest low), none critical. The one in new 0.9.10 code (upload token before the pin check) is fixed; Azzam picks the
  rest for 0.9.11.

Lab checks for 0.9.10:
- OVA in vCenter and qcow2 on VME (once with UEFI, once without): console shows `https://<ip>`, the browser warning,
  login, VME shows the IP and Running.
- An upgraded worker: `.nlu` install keeps `http://<ip>:8080`; then `VMM_TLS=1` and a restart move it to HTTPS.
- Own certificate from a lab CA on the System page.
- A vCenter or ESXi certificate renewal: the job stops with "certificate changed", Connections trusts the new one.

## Done in 0.9.11

Fixes for 0.9.10 (lab worker 10.12.130.251, 2026-11-29) and the clear findings of the independent review:
- Pinned TLS connections without session reuse ("sent no certificate" after the first connection).
- Own cookie name over HTTPS (login loop after switching HTTPS off); no HSTS; the reason for an HTTP fallback shown.
- Review: mount points only in safe places with `nosuid,nodev` (high), saved secrets not reused for a changed host or
  URL, unmount and kit id checks.
- Shipped first as a release candidate on the lab worker (CLAUDE.md, Release 2a).

Lab checks for 0.9.11: after the update, Test in Connections for vCenter and VME, one job; `VMM_TLS=1`, login over
HTTPS, then back to HTTP and login again; the HTTPS cause on the System page if 443 does not come up.

## 0.9.12 (built, release candidate on the lab worker)

- Settings file: export and import on the System page.
- Toolkit: precheck by address; multi-disk and older-Linux checks before migration by address.
- Lab findings of 2026-12-01: WinRM on PowerShell 4 and 2 (2012 R2, 2008 R2), .NET check and 1603 hint for the agent
  MSI, root login hint.
- Review findings left from 0.9.10: password for certificate actions, nbdkit through a pinned loopback proxy, login
  limit edges, Origin check (also socket.io), agent scripts check the Manager certificate.

Lab checks for 0.9.12 (before push):
- Server 2012 R2 VM: Toolkit, VME agents, Check, then Install (WinRM upload works; .NET warning shown on 4.5.1).
- After .NET 4.8 on that VM: the agent installs (confirms that .NET was the cause of 1603).
- Ubuntu VM: agent install with the `ubuntu` account (sudo); with `root` the hint appears.
- A job with Stream read from a vCenter or ESXi with "Allow self-signed": nbdkit through the proxy, speed as before.
- Export settings on the lab worker, import on a new appliance, Test in Connections.
- Trust a changed certificate (asks the password); login from another browser tab works; live updates work.

## 0.9.14 (built, release candidate)

- DESIGN.md version 2 applied to every page; new Overview home page; Jobs redesign with Copy log and Download log.
- Windows legacy mode fixes (running domain checked, msahci and CriticalDeviceDatabase on the disk), wording fix.

Lab checks for 0.9.14 (before push):
- Windows Server 2008 R2 again, on a real VME if possible: the job log shows "Checked on <host>: the running domain has
  SATA disks", or the re-switch lines; Windows boots to the desktop. Also check `Converted disk: ... msahci` lines.
- The new UI on the worker: Overview, Jobs (Copy log, Download log), New migration, phone and dark.
- Switzer licence: confirm the ITF Free Font License allows bundling in the appliance (DESIGN.md 4.2) before release.

Not done in 0.9.14 (DESIGN.md parts left for a later batch): the appliance console still uses the old colours; New
migration keeps its sticky footer instead of a side summary on every step; Toolkit keeps its tabs instead of one card
per tool; the Disconnected banner has no countdown.

## 0.9.13 (released 2026-12-23; 0.9.13 and the planned 0.9.14 merged, Azzam 2026-12-05)

Lab, 2026-12-23 (nested VME): an OVF of Windows Server 2008 R2 imported from Uploads ran through convert, upload,
provision and the SATA switch, and the job ended Done, but Windows did not boot (Startup Repair, no OS listed). The
running domain still had `bus='virtio'`. Azzam released 0.9.13 with this as a known issue and moved the fixes into the
UI redesign batch:
- Windows legacy mode: find the HVM host the domain really runs on, check the disk bus again after VME starts the
  instance, and fail the job (not Done) when it is back on virtio.
- Legacy mode `msahci`: only `pciide` was changed on the disk; check that `msahci` exists, create it (and its
  CriticalDeviceDatabase entries) when missing, and warn instead of skipping silently.
- Jobs page: Copy log and Download log buttons (the log box scrolls, so copying by hand took only the visible part).
- Imported files with Windows legacy mode: the warning says VirtIO drivers are injected; it must say they are not.
- Retest on a real (not nested) VME.

- Import files: OVA, OVF and VMDK as a source, by browser upload (resumable) or read-only NFS/SMB share.
- `.nlu` updates the appliance layer (rootfs files, missing packages) with backup and rollback.
- GitHub Actions builds the OVA and qcow2 when a release is published.
- Fixes: dialog focus, table overflow on phones.

Lab checks for 0.9.13 (with the 0.9.12 checks above, before push):
- Install the `.nlu` on the appliance from the System page (run by the 0.9.12 script, so no appliance files yet).
  Then over SSH: `sudo /opt/vme-migrator/scripts/apply-update.sh --appliance-files`: it ends with "Appliance files of
  0.9.13 written" (no console restart expected: the console files did not change since 0.9.10). On a worker that is
  not an appliance it stops with "not a Nodelift appliance", which is correct. The real test of the
  appliance layer (console restart, rollback of the files) comes with the first update after 0.9.13.
- Restore the 0.9.12 backup on the System page once, then install the 0.9.13 `.nlu` again.
- Upload a real OVA exported from vCenter (some GB) from a laptop, pause, close the tab, pick it again: it continues.
- Dry run, then a real migration of that OVA to VME: Windows and Linux, boots, drivers.
- Add an SMB share holding an OVA: it mounts read-only, the OVA appears, a job reads it from the share.
- A lone VMDK (thin, streamOptimized from an OVA, or descriptor plus -flat from a datastore) with VM settings set.
- GitHub Actions: publish the release with the tar.gz attached first; the workflow attaches the OVA and qcow2 (or
  build them by hand as before if it fails: disk space or the 2 GiB asset limit).

## 0.9.15 lab checks

- Settings: the 0.9.14 state on the lab worker comes up with its VME as the first VME Manager and the HVM hosts under it.
- Connections: Test on a source, a VME Manager and an HVM host keeps its result; a failed test shows the reason.
- A second VME Manager (nested is fine) with its own HVM host; New migration to it; Toolkit, VME agents on it.
- VME to VME: one instance with two disks from the nested VME to the main one. Check that VME's stop shuts the guest
  down, the copy speed over SSH, and that `GET /api/instances` gives vCPU, RAM and volumes (fields marked VERIFY).
- Windows 2008 R2 again: no Startup Repair after the first start; the job log line "VME's record of the devices" (send it).
- Instance name that already exists: the job stops at preflight before the convert.

## 0.10.0 lab checks

Release candidate: it takes snapshots of running production VMs and writes into instance volumes, so the lab comes first.
- One Windows Server 2019 VM with a data disk, running and writing (copy a folder while the job syncs): base copy, two
  syncs, Cut over. The instance boots, the data disk is there, the files copied during the syncs are complete.
- vCenter: no snapshot named `nodelift-<job id>` is left on the VM after each copy, after a Cancel, and after a
  cutover. CBT shows on in the VM's advanced settings.
- The HVM node: no `*.nodelift-delta` file next to the volumes after a sync.
- virt-v2v at the cutover runs on an overlay (qcow2 with the system disk copy as backing). Check the job log line
  "VirtIO drivers injected" and the first boot.
- A Linux VM (RHEL 8) with the precheck fixes on: no reboot of the source, and the instance boots after the cutover.
- Cut over with "Allow guest shutdown" off on a running VM: the job goes back to Syncing with the reason.

## Plan (agreed with Azzam, 2026-12-23)

| Version | Content | Lab |
|---|---|---|
| 0.9.14 | Released 2026-12-23 | Done |
| 0.9.15 (released 2026-12-23, merged 0.9.15 to 0.9.17) | Done in code: `bootstatuspolicy IgnoreAllFailures` on the converted disk, the unreachable HVM host named, legacy jobs held at preflight while a node does not answer, new Connections page with saved test results, several VME Managers, Inventory, VME to VME (cold), instance name checked at preflight, VME's device record in the job log. Not done: the instance created with a SATA controller and an e1000 NIC through the API (the field names are not known yet; the device record line in the job log shows them) | See "0.9.15 lab checks" |
| 0.9.16 (released 2026-12-23, merged 0.9.16 and 0.9.17) | Done in code: instance created with a SATA controller and an e1000 NIC through the VME API (virsh switch kept as the fallback), "This batch" summary in New migration, one card per tool in Toolkit, countdown in the disconnected banner, menu without scrolling (Guide under System), appliance console colours from DESIGN.md v2 | Done: a 2008 R2 VM from Import files booted on VME without recovery |
| 0.10.0 (released 2026-12-24, moved ahead of Nutanix by Azzam) | Done: warm migration VMware to VME. Instance from an empty image, base copy of a snapshot with HotAdd into the HVM volumes, syncs of the CBT changed areas (qcow2 delta merged with qemu-img commit), Sync now, Cut over now (shutdown, final sync, drivers and static IP on an overlay of the system disk copy, start), Cancel. No VDDK | Done (RC3): WS2019 90 + 60 GiB, downtime about 2 min |
| 0.10.1 | Warm for big VMs: one snapshot per disk, removed after its read; data disks streamed to the node without staging on the worker; parallel disks if the datastore allows it; NBD with TLS-PSK from the node to the worker, falling back to SSH; 5 and 10 min sync options; direct virsh start at a warm cutover | Parallel dd on the GFS2 datastore, NIC towards the worker |
| 0.11.0 | Warm VME to VME: libvirt disk-only snapshot | Two VME |
| 0.12.0 | Nutanix source (cold): Prism API v3/v4, disk access, Nutanix VirtIO drivers on Windows | Nutanix in the lab |
| 0.13.0 | Warm Nutanix to VME: Changed Regions Tracking | Nutanix |
| Later | Proxmox source (no Proxmox in the lab yet), PostgreSQL DB cutover, Nutanix target (on demand), Sangfor, storage snapshots, parallel data-disk write, ora2pg report | |
| Skipped | QEMU Guest Agent for Linux at convert: no package source offline (2026-11-28) | |
| Skipped | Mode for VMware without API license and read method "SSH from ESXi": no unlicensed ESXi to test on (Azzam, 2026-11-28) | |

Warm migration never means zero downtime: services keep running during the copies, and the app and database are
stopped cleanly right before the cutover (minutes). Live migration VME to VME with libvirt is possible but leaves an
instance VME Manager does not know, so it is not planned.

## Lab checks still open from 0.9.1 and 0.9.0

- Signed bundle on the appliance: System page install, console install, automatic rollback, Restore.
- Windows first-boot retry on the 2008 R2 legacy run (`C:\Windows\Temp\nodelift-network.log`).
- Linux static IP on SLES 12/15 and RHEL 7/8 on a VLAN without DHCP; multi-NIC naming.
- Real VME virtual image status values and Finalizing timing; `diskUsers` and NIC disconnect on real vCenter.
- Entra pause on a real ADSync server; DC detection on 2008 R2 and 2019.
- OVA: Configuration page in vCenter, nested virtualization, GRUB lock at boot.

## Also open

- More regression tests: `npm test` covers MD4, the HVM filter, paging, apiKey masking and key names; the engine and the
  wizard flows are not covered yet.
- Why VME stays in Finalizing (needs the instance History tab from the lab).
- Tested in demo mode and with mocks only: API flows and UI click-through. Anything against a real vCenter, VME or HVM
  host needs the lab.
