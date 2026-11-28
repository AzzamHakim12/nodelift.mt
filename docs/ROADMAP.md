# Roadmap

Current release: **0.9.7** (lab fixes: SLES detection, ISO eject after power-off, btrfs roots, agent power lag), on top of
0.9.6 (WinRM upload command length fix, reinstall without Win32_Product), 0.9.5 (Windows check port fix, strict
templates), 0.9.4 (WinRM MD4 fix, reload notice, `npm test`), 0.9.3 (HVM-only agent list),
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

## Batch 0.9.8

Fixes first:
- **Agent step tried 0.0.0.0** (FM-TestSUSE, 2026-11-28): VME reports 0.0.0.0 for a VM without QEMU Guest Agent, the job
  took it as the VM's address, and on Linux 0.0.0.0 reaches the worker itself, so the worker tried SSH as root to its own
  appliance (refused, nothing changed). Accept only unicast IPv4 (no 0.0.0.0, 127.x, 169.254.x, broadcast) from VME, the
  job and typed input; never connect to the worker's own addresses; with no valid address, stop the agent step with a
  clear message. Hide 0.0.0.0 in the Toolkit table. Tests for each case. Until then: VME agent Off or Script only for DHCP
  VMs without QEMU Guest Agent, and install from the Toolkit with the IP typed in.
- A short loss of the VME API while waiting for the instance must not fail the job. Since 0.9.0 the error text is turned
  into status "unreachable (...)", then matched against `fail|error|denied`; "Connect Timeout Error" matched
  (FM-TestSUSE, 2026-11-28, Resume worked). Only a status reported by VME may fail the step; a test with that exact text.
- Precheck kit wording: "you can skip guest tools in the migration plan" refers to VME's own migration plan; say what
  to do instead (register SUSE or add the installation media as a repository).

Features:
- Precheck over WinRM/SSH (check mode) when VMware Tools Guest Operations is not available.
- qcow2 appliance build for HVM (the OVA stays as it is).
- Import VMDK/OVA as a source.
- `.nlu` that also updates the appliance layer (last: highest risk).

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
