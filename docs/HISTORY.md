# History

What was asked, found and decided, session by session. Newest at the bottom. Keep entries short:
the question, the finding, the decision, where it went (ROADMAP item, version, file).
Details of how the code works belong in `docs/DECISIONS.md`, plans in `docs/ROADMAP.md`.

## Origins (before 0.6.0, reconstructed; dates not recorded)

- Azzam wanted a tool that connects to vCenter and VME Manager (8.0.x), lists VMs and migrates them
  to HPE VM Essentials (HVM). Context: his VME projects for clients (MIR Insurance, SMS Finance).
- Chosen shape: a web app on a Linux worker VM; disks imported into VME by virtual-image upload
  through the API.
- No VMware snapshots (he worries they glitch VMs): cold copy only.
- His own VirtIO precheck scripts (`vme-precheck.sh`, `prep-virtio.sh`) became the precheck kit.
- Renamed from "VME Migrator" to **Nodelift Migration Tools** (trademark concern). Internal names
  stay `vme-migrator`. Credit line "Tool idea by hfzhakim".
- Design: DESIGN.md, the paper-and-ink rules he supplied ("design rule mirip Anthropic"), with his
  fonts (Source Serif 4, IBM Plex).
- Goal once stable: a deployable Ubuntu appliance OVA with a professional install flow.

## 0.6.0 to 0.7.0 (2026-10, up to 2026-10-22)

- Multi-disk VMs; SLES 11 converted to SATA and e1000 on the HVM node; Toolkit menu (0.6.0).
- Lab issue: "No saved HVM host runs a domain named 'HA-SUSE11-TEST- NMT Test'" although VME had
  finished. Cause: domain names with spaces. Fixed with `parseDomainList`. He asked for instance
  renaming with prefix and suffix, letters, digits and `-` only (0.6.1, "Retry host step" too).
- SLES lost its GUI after migration: VMware xorg driver. Another AI suggested vesa/QXL; the fix went
  into the older-Linux preparation (0.6.2). He asked whether this belongs in the migration flow or a
  separate Toolkit menu for all older Linux: both (precheck hook and Toolkit tab).
- `vme-linux-legacy.sh` failed on bash 3.2 with a `;;` syntax error (0.6.3), then "Permission
  denied" because the scripts were not executable, and flagged open-vm-tools on Ubuntu 24.04 by
  mistake (0.6.4).
- Standing rule set by Azzam: **"untuk kedepannya jangan asal execute harus tanya saya dahulu"**
  (ask before executing). "ask" / "just ask" means explanation only.
- 0.7.0: kit and virtio-win versions with a version picker (scripts and drivers get updated), remove
  finished Toolkit runs (he worried about clutter), Worker page shows what each kit file is for, and
  the typeface and virtio-win lines were removed from the About text.

## 0.8.0 (2026-10-22 and 2026-10-23)

- He asked whether the OVA install could be customised without commands, ESXi-style yellow and
  black console: network, NIC, host name, password, network test. Agreed, but in the app's own
  colours (DESIGN.md), not ESXi yellow. Target ESXi 7.0+, password forced at first console start.
- Build ran in his environment with `build-ova.sh`. Failures: NodeSource unreachable inside the
  chroot (solved with `--node-tar`), TypeScript errors from stale files after extracting over an old
  folder (solved by a clean extract). Then the OVA built.
- Deploy questions: no hardware choice at deploy and 2 vCPU / 4 GB by default (my mistake, below
  the app's sizing guide; ROADMAP F), what the 2 disks are (system and work disk), how to upgrade an
  appliance as a developer (ROADMAP H), whether someone with shell access can read the code and
  credentials (data is root-only; hardening options ROADMAP G).
- Logo: prompt written for another AI. First result: "node" (Open Sauce) + "lift" (Source Serif),
  orange on ink, with an asterisk. Feedback given (ROADMAP I); his decision is open.

## 2026-10-23 afternoon: lab findings and planning

- SAP on SUSE HA with a disk shared by two VMs: not safe today, only RDM is blocked (ROADMAP D).
- Can he add OS users so people do not use root: yes by hand (`adduser`, no sudo); "Open a shell"
  on the console is still root (ROADMAP G, console Users menu).
- Leftover migration disks on the appliance VM: the tool detaches by itself and keeps a lease for a
  retry; a manual detach must never delete the source VM's files (ROADMAP E).
- Lab job FM-TestWS19 (Windows Server 2019, 90 GiB, HotAdd, temp disk): convert and upload fine,
  then "Timed out after 30 minutes waiting for the instance to run" while VME showed "Provisioning -
  Finalizing" and Windows was already up. IP changed from 10.12.135.105 (static) to .38 (DHCP on the
  new virtio adapter). Production VMs are mostly static (ROADMAP A and B).
- Multi-TB VMs: which waits time out (provision 30 min is the risk) and how full a temp disk can
  get; a full VMFS datastore pauses other VMs (ROADMAP A and C).
- Agreed scope of Batch 1: A, C, D, E plus the disk-size upper bound and the wizard estimate.
  Not started. His weekly usage was at 81%, so work goes in batches.
- Repo `AzzamHakim12/nodelift.mt` (private) created; 0.8.0 pushed with CLAUDE.md, ROADMAP,
  DECISIONS, CHANGELOG and this file. Sessions cannot push tags or create releases: Azzam makes the
  v0.8.0 release by hand and attaches the package (it holds virtio-win-guest-tools.exe).

## 2026-10-24

- Asked: what happens with a 9 TB Windows VM. Answer: a 9 TB OS disk fails on 0.8.0 (VME image
  waits); a 9 TB data disk may pass but takes about 1 to 2 days of downtime and restarts from zero
  on failure. Proposed ROADMAP L (not agreed yet).
- Asked: does the tool solve the restored AD server issues (static IP, ghost VMXNET3, appinfo
  disabled, Entra Connect sync "harus diputus"). Partly: static IP and ghost NIC with B; appinfo is
  not a migration effect. Proposed ROADMAP K (not agreed yet).
- VMware Tools for Windows Server 2008 R2: up to 11.0.6 without SP1 and KB4474419; 12.x with them.
- Lab: Windows Server 2008 R2 without SP1. Precheck failed twice: PowerShell would not start
  ("Object reference not set"), then PowerShell 2.0 rejected `#Requires -RunAsAdministrator`. The
  tool wrongly said to use .\Administrator. Agreed: J1 (clear stop and correct message) in Batch 1,
  J2 (Windows legacy mode, SATA + e1000) in Batch 2.
- Asked how to add the static IP and Windows 2008 R2 fixes to the plan: ROADMAP J1, J2, K, L listed
  with the earlier batches. Linux loses the static IP too (new interface name), covered by B.
- Azzam sent his logo SVGs (asterisk kept) and said "execute batch 1, batch 2, batch 3, K, L".
  Batch 4 (H) not requested.

## 2026-10-24 (later): 0.9.0 built

- Done: A, C, D, E, J1 (Batch 1), B, J2 (Batch 2), F, G, I (Batch 3), K, L. See CHANGELOG 0.9.0.
- Decisions taken while building: `nodelift` keeps sudo (break-glass account); G2 credential lock
  skipped (an unattended service restart would need the password); G4 credential removal added;
  logo badge on paper and login, letters only in the rail, asterisk kept as Azzam's choice.
- Tested in demo mode and with mocks only: API flows (shared-disk block, 2008 R2 legacy, AD/Entra,
  9 TB space block, orphan detach, resume after provisioning failure, power-on guard), UI click-through,
  console demo. vme-guestnet.py tested on Linux images (RHEL-like ifcfg, Ubuntu netplan).
- Needs the lab: Windows first-boot network step on a real disk, legacy mode on the 2008 R2 clone,
  real VME image status values and Finalizing timing, `diskUsers` and NIC disconnect on real vCenter,
  Entra pause on a real server, OVA build, Configuration page in vCenter, GRUB lock at boot.

## 2026-10-24 evening and 2026-10-25

- New logo sheet (three colour variants): split into badge, light letters and ink letters; the login follows the theme.
  Committed and the 0.9.0 package rebuilt.
- How to install 0.9.0: `install.sh --update` on servers; on appliances the same, or a new OVA for the 0.9.0 appliance
  features. SSH as `nodelift` (root is locked by design).
- Lab: the 0.9.0 update on the appliance stopped silently after the backup and left the service down. Cause: `grep -v`
  with no match under pipefail. Worked around by hand (`npm install`, `npm run build`, start). Fixed in 0.9.1.
- Because of that, the 2008 R2 job ran with the old 0.8.0 build and hung in the PowerShell 2 precheck; after the manual
  build it ran in legacy mode with the precheck skipped (by design). Explained: legacy mode uses inbox SATA/IDE and e1000
  drivers, nothing is installed.
- Lab: an instance came up on another network than chosen in the wizard and the IP fell to DHCP. Data still to be sent
  (payload, nodelift-network.log, virsh domiflist). Likely cause for the DHCP part: the first-boot step ran on the
  provisioning boot before the e1000 NIC existed and removed itself. Fixed in 0.9.1 (retry, network check).
- Warm migration discussed (Nutanix Move style, snapshot + CBT without VDDK through HotAdd, snapshot safety, Zerto's
  kernel filter not reproducible, storage snapshots on NFS and HPE Alletra). Azzam: not now.
- Network test with dd over SSH: about 1 Gb between the appliance and the HVM host; the 14 "MB/s" in the UI was CPU-bound
  (zstd). Azzam asked for speeds in megabits.
- Video prompt for an intro motion piece written (DESIGN.md colours and fonts).
- Agreed and built 0.9.1: web and console updates from a signed bundle with password confirm (H), plus the fixes above.

## 2026-11-13 to 2026-11-21

- Lab: appliance updated to 0.9.1, password hashed, key `hfzhakim-2026.pub` installed (System page shows it). The first
  key pair is void (its private key was shared in a chat); never reuse it.
- Lab: OVA build on the EFI build host stopped at `umount sys` (efivarfs under the chroot). Fixed by hand, then in the
  repo in 0.9.2.
- Hard test: 1 TB disk with about 600 GB data took about 3 h over 1 Gb; NIC and IP came over correctly (2019 on its
  network, 2008 R2 on e1000). Asked for estimates by used data: done in 0.9.2.
- VME agent: Install Agent from VME fails in the lab on Windows (WinRMAuthorizationError) and Linux even with the
  credential filled in. Found from the server JSON: `apiKey`, `sshUsername`/`sshPassword`/`sshPort` 5985, `interfaces`
  on the server object. Azzam asked for the tool to install the agent itself, in the job and as a Toolkit tool for many
  VMs. Built in 0.9.2.
- Zerto (10.12.130.242) requests an OAuth token every 5 minutes on VME; advice: own service account, report to the vendor.
- Discussed without building: ESXi without vCenter or with an expired license (write APIs blocked), more sources
  (Proxmox, Nutanix, Sangfor), DB migration, wizard redesign (draft only). Version table proposed in ROADMAP.
- Azzam approved batch 0.9.2. Done: agent job step and Toolkit tab, network check from the server, estimate by used data,
  OVA unmount fix, release key. Moved to 0.9.3: precheck over WinRM/SSH, no-license mode, SSH from ESXi, Linux QEMU GA.

## 2026-11-25 to 2026-11-28

- 0.9.2 packaged (virtio-win 0.1.285, unchanged), pushed, signed on Azzam's laptop and installed from the System page:
  the first real signed update, about half a minute. The open tab showed the old UI until a reload (0.9.4: no-cache and a
  reload banner).
- Asked whether to name keys per version: no, one key per year (`nodelift-2026`), signing stays on his laptop for now;
  GitHub Actions signing discussed as an option.
- Lab look at Toolkit, VME agents: the list held VMware cloud VMs, vCLS and ESXi hosts, all without agent, and missed
  RA-Win2025. Fixed in 0.9.3 (HVM only, paging, host column, power filter, QEMU GA state). The planned 0.9.3 batch became 0.9.4.
- No GitHub tags or releases exist yet; Azzam creates v0.9.1 to v0.9.3 by hand.
- 0.9.3 installed (signed on the laptop after a first try on a half-downloaded file). Toolkit, VME agents on
  FM-WS2019-migrated: WinRM 5985 answered, login failed with "unsupported hash type md4". Cause: OpenSSL 3 on the
  appliance; Azzam's own Go tool works because Go has its own MD4. Fixed in 0.9.4 with a reproduced test.
- Releases are kept on the laptop in `C:\Users\azzam\nodelift-releases\<version>`, keys separately in `nodelift-keys`.
- 0.9.4 in the lab: MD4 fix confirmed (login as Administrator worked). Next stop: "cannot reach 10.12.130.169 on port
  443", but from the VM `Test-NetConnection` was True and `/ping` gave 200. Our bug: the Windows check never got its port.
  Azzam: "make no mistake". 0.9.5 fixes it, makes every template strict, makes reinstall safe (the VM already had a
  stopped agent), and adds tests that run the bash scripts. The Windows scripts were not run here; Check only in the lab
  is the first real run.
- 0.9.5 in the lab: all checks passed (port 443 now right), then "WinRM: The command line is too long" while uploading
  the install script. Cause: 4000-character upload pieces grow to 10895 on the command line (limit 8191); it hid behind
  the small check script. Fixed in 0.9.6 and measured in a test with the real pywinrm. Also dropped Win32_Product from the
  reinstall path (it makes Windows re-check every MSI product). Multi-disk check After on Windows had the same upload bug.
- 0.9.6 in the lab: VME agent installed from the worker on FM-WS2019-migrated (old stopped agent 2.6.1 removed, new one
  shown by VME) and on FM-TestSUSE-NMTtest (morpheus-node 3.2.7; confirms the Linux agentInstall URL and process name).
  QEMU Guest Agent missing on that SLED 15: unregistered, so zypper has no repository.
- FM-TestSUSE job: the ISO eject hit a locked CD-ROM, vSphere asked a question and froze the VM until it was answered;
  SLES 15 got the SLES 11 SATA/e1000 switch; static IP skipped ("2 operating systems"); the agent step saw the VM as off.
  All four go into 0.9.7 (see ROADMAP), with the low-risk features. 0.9.8 holds the lab-dependent items.
- No unlicensed ESXi is available to test on: the no-license mode and "SSH from ESXi" are skipped (ROADMAP, Skipped).
- 0.9.7 built: the four lab fixes and their tests (a whole demo job through the API included). QEMU Guest Agent for
  Linux at convert skipped (no offline package source); precheck over WinRM/SSH and the qcow2 appliance moved to 0.9.8
  because neither can be proven in a build session.
- 0.9.7 in the lab, FM-TestSUSE again: no SATA/e1000 switch (fix works), CD-ROM checked after power-off. The job failed
  at Provision on a 15 s connect timeout to the Manager API: an old gap from 0.8.0/0.9.0, not from 0.9.7. Resume worked.
  Fix queued for 0.9.8.
- FM-TestSUSE after Resume: no SATA/e1000 (0.9.7 fix confirmed), but the agent step logged in to 0.0.0.0, which is the
  worker itself; root password login is refused there, so nothing happened. Unregistered SUSE has no QEMU Guest Agent, so
  VME knows no IP. Azzam: fix in 0.9.8, first item.
- Azzam asked how GitHub release notes are made; release notes 0.9.1 to 0.9.7 written in Added/Changed/Fixed, plus
  `create-releases.ps1` (gh CLI, tags pinned to each version commit) for him to run after `gh auth login`.
- 0.9.8 built ("make no mistake"): the three lab fixes with tests (27). The four features moved to 0.9.9 because none
  can be proven in a build session; the qcow2 appliance needs a design for HVM first (VMware-only first boot settings,
  open-vm-tools, hot-add). Release notes and the release script got a 0.9.8 entry.
- 0.9.8 in the lab (FM-TestSUSE): job done, agent 3.2.7 installed with the carried static IP; the new kit wording
  shows, but its advice lines did not reach the job log (fixed in 0.9.9). The 0.0.0.0 and API timeout paths were not
  hit. GitHub releases v0.9.1 to v0.9.8 created with `create-releases.ps1` (0.9.4 onwards carry the files).
- No OVA had been built since 0.8.x and none is on GitHub. Azzam: OVA and qcow2 in 0.9.9.
- 0.9.9 built: kit advice in the log, precheck over WinRM/SSH (check only), qcow2 next to the OVA. The appliance was
  built in the session from the 0.9.9 release package (Node 22 repacked without the session's npm settings, the session
  CA through `--ca-cert`; checked afterwards that no session CA stayed in the image). The qcow2 booted in QEMU (q35,
  UEFI, virtio disk and NIC) to the console's password screen and formatted the second disk. Not tested: the OVA in
  vCenter, the qcow2 on real HVM, the web interface after the password.
- 2026-11-29 lab: OVA 0.9.9 on GitHub Releases (files had to be split for the chat limit, joined with PowerShell and
  checked against SHA256SUMS; the signed `.nlu` on GitHub verified). qcow2 on VME: first failed (Custom Plan without
  Memory), then hung in SeaBIOS (UEFI not set on the image), then booted with UEFI, DHCP, web running. VME stayed
  "waiting for network" (no qemu-guest-agent in the image). Worker page showed a red "not found" box, which is expected
  on HVM but reads as an error. A job (FM-TestSUSE, DHCP) from this worker finished with Export in 35 min; the kit advice
  lines now show in the log; the agent step stopped cleanly with "no usable IP address" (0.9.8 fix seen in the lab).
  The qcow2 was 7.6 GiB because compression was off on the new worker.
- Security check on request: npm audit found fast-xml-parser (critical) and body-parser (high); the web runs on plain
  HTTP; no login limit; no security headers; self-signed TLS accepted without pinning. Node 22.23.5, socket.io-parser and
  engine.io already carry the 2026 fixes. Azzam: all into 0.9.10, plus HTTPS on 443 so the address needs no port.
- Azzam split the 0.9.10 plan: 0.9.10 security and appliance on VME, 0.9.11 settings export/import, typed-address
  precheck and the independent review, 0.9.12 the rest. Four-part version numbers were avoided (npm and the update
  check use three). 0.9.10 built and pushed with "make no mistake".
- 0.9.10 checks in the session: the qcow2 booted in QEMU with SeaBIOS and with OVMF; the first BIOS try stopped at the
  GRUB prompt (core image without the `search` module), fixed and booted again; on BIOS the console password was set
  with virtual keys and the web interface answered on HTTPS with the new headers, 80 and 8080 redirected, the
  certificate named the VM address, and qemu-guest-agent reported the IP on both firmwares. The independent review
  found 11 issues (none critical); the one in new code was fixed, the rest went to Azzam to pick.
- 0.9.10 on the lab worker (10.12.130.251, `.nlu` from 0.9.9): update fine, the pins for vCenter and VME were written,
  then every later connection failed with "sent no certificate" (TLS session resumption, missed by the tests because
  they never connected twice to the same certificate). HTTPS via `VMM_TLS=1` itself worked (`https://0.0.0.0:443`).
  Hotfix 0.9.11; the planned 0.9.11 features moved to 0.9.12. The 0.9.10 OVA and qcow2 carry the bug: install the
  0.9.11 `.nlu` after deploying them.
- Same day: switching that worker to HTTPS and back left the login page looping (cookie name clash), and after a reboot
  only port 8080 listened. Azzam: "make no mistake", then pack everything into 0.9.11 instead of a new version. 0.9.11
  re-cut with the cookie fix, no HSTS, the HTTPS fallback reason, and four review fixes (mount roots, secrets on a
  changed host, unmount, kit ids); shipped as a release candidate for the lab before push. Rule added to CLAUDE.md.
- 0.9.11 candidate on the lab worker: Azzam confirmed the connections work again ("koneksi aman"), then push and release.

- 2026-11-29: v0.9.11 released on GitHub with the OVA, qcow2, `.nlu`, tar.gz and SHA256SUMS. A pasted PowerShell
  block arrived in reverse order; the steps were sent as `finish-0.9.11.ps1` instead and ran clean. Azzam: do it this
  way from now on. Rule added to CLAUDE.md.
- 2026-12-01 lab (VME 10.12.135.x): Toolkit agent install on Windows-Server-2012-R2-dummy failed with "Add-Content: A
  parameter cannot be found" (`-NoNewline` needs PowerShell 5; 2012 R2 has 4). VME's own installAgent.ps1 then failed
  with msiexec 1603 on .NET 4.5.1 (release 378675). Ubuntu22-dummy: root login refused (Ubuntu default), SSH works with
  the `ubuntu` user. PO-WinS16-Test: the VM could not reach the worker at all (network, not Nodelift).
- 2026-12-02: Azzam looked at ev2ahv 0.3.10 (everRun to Nutanix AHV, Rocky 9, Prism Central v4). Nutanix as a source
  stays at 0.12.0, through Prism v4 (image or OVA export); no code from ev2ahv is copied.
- 2026-12-02: 0.9.12 approved as A to D (lab bugs, settings file, precheck by address, review findings) and built as a
  release candidate. ws and engine.io updated for new advisories found by the audit step. PowerShell syntax could not be
  checked in the session (running pwsh was refused); the lab run covers it.

- 2026-12-05: Azzam asked to merge 0.9.13 and 0.9.14 into one 0.9.13 ("make no mistake", laptop off meanwhile): import
  of OVA, OVF and VMDK (browser upload and shares), the appliance layer in `.nlu`, GitHub Actions for the images. Built
  as a release candidate on top of the 0.9.12 candidate, not pushed. Tested in the session: OVA tar index and OVF
  parse, a real qemu-img read inside an OVA compared byte for byte, uploads with 409 and resume, a files job in demo
  mode, the update script against a scratch root (update, failed start, rollback, forward again), and a click-through
  of the new page and the wizard (desktop, phone, dark). The click-through found two bugs, both fixed before the build:
  picking a file did not start the upload (the file list was read after the input was cleared) and a table widened the
  page on a phone. Not tested here: a real OVA from vCenter, real NFS/SMB mounts, a real VME import, the appliance
  console restart, and the GitHub workflow.

- 2026-12-23: Lab test of 0.9.13 on a nested VME: an OVF of Windows Server 2008 R2 uploaded through Import files was
  read in place, converted, uploaded and provisioned; the job ended Done but Windows did not boot (the domain on
  po-hvm-dr still had a VirtIO disk; only `pciide` was made boot-start on the disk). First attempt failed earlier with
  a layout that had no HVM plan. Azzam asked for a design brief to write a new DESIGN.md (doc made from the 0.9.13
  code), deferred the legacy-mode fixes, a log copy button and a wording fix to the UI redesign batch, and released
  0.9.13 with the 2008 R2 problem as a known issue. The local 0.9.12 and 0.9.13 commits were lost with the session
  container and restored as one commit from the packaged tar.gz.

- 2026-12-23 (later): Azzam wrote DESIGN.md version 2 from the design brief (doc made in this session) with a reference
  build, and asked to execute the redesign together with the deferred legacy-mode fixes. Built as 0.9.14 (release
  candidate, not pushed): every page restyled, Overview added, Jobs rebuilt with Copy log and Download log, legacy
  mode checks the running domain and prepares msahci with CriticalDeviceDatabase entries. Tested in demo mode (61
  tests, click-through of the shell, Overview, Jobs, wizard, phone menu, dark) and with a mock VME that rewrites the
  definition on start. Not tested: a real Windows 2008 R2 disk through the msahci change, a real VME start.

- 2026-12-23 (afternoon): 0.9.14 RC on the lab (nested VME). The 2008 R2 OVF job failed once with "name must be
  unique" (old instance left), and once because VME started the instance on a node saved with a wrong IP (host key
  changed); the job stopped instead of reporting Done. After the IP was fixed, Resume found the running domain on SATA.
  Windows still opened Startup Repair (the first VME boot on VirtIO had failed), and booted to the desktop after
  `virsh reset` and Start Windows Normally. Azzam asked about several sources (Nutanix, Proxmox, two VME), an Inventory
  page, VME to VME, and hot migration (answer: warm, with a clean stop at cutover); the plan above was agreed.
- 2026-12-23: v0.9.14 released by Azzam (finish-0.9.14.ps1). The appliance workflow failed for v0.9.13 and v0.9.14 at the upload step (root-owned output folder, mv refused); fixed in 599f58f and both rebuilt by hand (workflow_dispatch). OVA and qcow2 are on both releases.
- 2026-12-23 (afternoon): 2008 R2 lab run on 0.9.14: VME's Reconfigure dialog shows the volume on SATA 0:0 and the NIC as
  E1000 after the switch, and Add Instance offers a SATA controller. `bcdedit /set {default} bootstatuspolicy
  ignoreallfailures` in the guest stopped the Startup Repair loop. Azzam asked to build 0.9.15 to 0.9.17 as one release
  (several VME Managers, Connections page, Inventory, VME to VME, legacy fixes); built as 0.9.15 RC.
- 2026-12-23 (evening): Azzam ran the 0.9.15 RC in the lab: every migration passed, VME to VME too. Before pushing he
  asked for a reworked Overview (long Done today list, an Environment panel with every connection, the worker VM,
  disk space and system state, counts of what each source and target holds) and Inventory last in the menu.
- 2026-12-23: v0.9.15 pushed (1f07591) and released by Azzam (finish-0.9.15.ps1). The appliance build ran green on the
  first try. Next: a logo (Azzam generates it from a prompt with Claude Design and Figma), then 0.9.16 (SATA controller
  through the VME API).
- 2026-12-23 (night): Azzam asked to execute 0.9.16 and 0.9.17 together, plus a menu that does not scroll, Guide under
  System and the footer in the order user, Sign out, Theme. Built as 0.9.16 RC: SATA controller and e1000 NIC sent with
  the instance (field names from the morpheus-cli, not yet seen on a real VME), "This batch" summary, Toolkit cards,
  banner countdown, console colours. Tested in demo mode (74 tests, click-through 38/38 incl. 1280x720 menu, phone and
  dark). Not tested: whether a real VME accepts `controllerMountPoint` and `networkInterfaceTypeId`.
- 2026-12-23 (late): Azzam ran the 0.9.16 RC in the lab: a Windows 2008 R2 VM from Import files started on VME without
  going into recovery (SATA and e1000 at creation). He approved the push.
- 2026-12-23 (late): Azzam asked how warm migration (VMware to VME, VME to VME) would work and how big it is, agreed to
  install the VirtIO drivers as part of the warm process, then asked to build the full VMware to VME warm migration now.
  Built as 0.10.0 RC (ahead of Nutanix): empty-image instance, HotAdd snapshot copies, CBT deltas merged with qemu-img
  commit on the node, Sync now, Cut over now, Cancel. The new test with real qemu-img found a cluster-padding bug in
  the delta path before it shipped (fixed by reading whole clusters). Tested in demo mode; not tested: a real vCenter
  snapshot and CBT, HotAdd of a snapshot disk, virt-v2v on an overlay, qemu-img commit on a real HVM node.
- 2026-12-24 (morning): first 0.10.0 RC in the lab. HotAdd first failed with a raw SOAP error (vCenter returned no host
  for the saved worker VM; fixed by Detect, message improved). Base copy worked; every sync and then the cutover's final
  sync failed with "Permission denied" creating the delta file on the GFS2 datastore. Cause: `sudo a && b` ran qemu-img
  as the login user. Fixed for all sudo commands; the node is now probed before the base copy and before the cutover's
  shutdown, so a failed probe keeps the source running. Azzam powered the source back on and deleted the instance.
  Delta files stay next to the volume on the target datastore, as he asked.
- 2026-12-24 (afternoon): RC2 in the lab: base copy, sync and final sync worked (FM-TestWS19, 90 + 60 GiB, SATA set by
  VME). The cutover failed at the start: VME still showed the instance running after the earlier virsh destroy, so its
  start did nothing. Azzam asked to fix it fast and keep the downtime short. RC3: virsh start fallback after 20 s, no
  wait for VME's status in a warm cutover, the empty instance powered off at once, no Resume offered for warm jobs,
  duration estimate fixed. Open question to Azzam: was Windows legacy mode ticked on purpose for Server 2019.
- 2026-12-24 (evening): RC3 in the lab: warm job FM-TestWS19 (90 + 60 GiB) finished Done. Source off at 10:00:35, VME
  did not start the domain, virsh start at 10:02:13: about 2 min downtime plus the Windows boot. Write to the node about
  47 MB/s, HotAdd read about 300 MB/s. Azzam asked about big VMs (2 TB used), sync intervals under 15 min, and other
  paths than SSH. `dd oflag=direct` on the lab GFS2 datastore: 80.6 MB/s for one stream, so a faster path gains at most
  about 1.7x there; the parallel test and the NIC towards the worker are still to be measured. Plan for 0.10.1 in
  ROADMAP. Azzam approved pushing 0.10.0.
