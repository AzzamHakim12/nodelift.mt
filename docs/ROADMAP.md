# Roadmap

Current release: **0.8.0** (appliance OVA, console, kit and virtio-win versions, Toolkit run removal).
Nothing below is started. Every batch needs Azzam's go-ahead before work begins.

## Batch 1: job reliability (next, agreed in scope, not started)

**A. Provisioning wait.** Seen on VME 8.x: the instance stays at "Provisioning - Finalizing" for
more than 30 minutes while the VM already runs (Windows Server 2019 test, job df0111dd). The job
failed with "Timed out after 30 minutes waiting for the instance to run", so the host step never
ran (data disks would stay empty, SLES 11 would not be converted).
- Fail only on no progress: keep waiting while the VME status or progress changes or the domain on
  the HVM host shows activity; fail after N minutes without change (default 30, in Settings).
- Upper bound scaled by the OS disk: 30 min + about 10 min per 100 GB (default, configurable,
  marked as needing calibration in the lab).
- Check the domain on the HVM host over SSH (`virsh domstate`). Running on the host while VME
  still says provisioning: continue after a short grace period, with a warning in the log.
- After the upload, poll the virtual image status instead of holding one HTTP request for 2 hours.
- "Continue after provision" on a job that failed at the provision step: reuse the instance, run
  the host step, as long as the data disk qcow2 files are still on the worker.
- Log progress while waiting ("VME still copying the image (45 min so far)").

**C. Space checks.** `plan.tempdisk` only checks that the worker host sees the datastore, not its
free space. A thin temp disk on a datastore that fills to 100% pauses every VM on that datastore
that needs to write.
- Before the job: compare the temp disk datastore's free space with the estimated need (source VM
  used/committed storage from vCenter, plus a margin). Block when the datastore would drop below a
  safe floor (default 10%), warn when tight.
- During the convert: watch free space; stop the job and delete the temp disk below the floor.
- Wizard: "Temp disk on <ds>: needs up to ~480 GB, 500 GB free. Too tight."
- Where the APIs allow: free space on the HVM datastore (over SSH) and the VME image store. What
  cannot be checked shows "not checked", never a guess.
- Wizard estimate of time and space before the start (time is rough until lab speeds are known;
  can learn from earlier jobs on the same worker).

**D. Shared disks (SAP on SUSE HA, Pacemaker).** Only RDM is blocked today (`vim.ts`, empty
`vmdkFile`). Not detected: multi-writer VMDK (`backing.sharing = sharingMultiWriter`), SCSI bus
sharing (`sharedBus` virtual/physical), the same VMDK attached to another VM.
- Block in preflight with the partner VM named.
- Linux precheck: flag running pacemaker/corosync, SBD devices, VMware fence agents.
- Guide page: how to move a cluster as a project (both nodes down, shared disk once). VME support
  for a disk shared by two instances is not verified.

**E. Orphan disks on the worker.** Azzam saw leftover disks on the appliance VM from an earlier
job (the job above detached correctly). Worker page: list disks on the worker VM that are neither
the system nor the work disk and have no lease; Detach without deleting files when the disk
belongs to another VM. Job ends with a warning if a disk is still attached.

**J1. Windows 2008 / 2008 R2: clear stop (agreed 2026-10-24).** Lab: Windows Server 2008 R2
without SP1. The precheck cannot run there: PowerShell 2.0 rejects `#Requires -RunAsAdministrator`
("Cannot process the #requires statement"), and the script uses PowerShell 3.0+ / Server 2012+
cmdlets (`Get-CimInstance`, `Get-Disk`). One run also failed to start PowerShell at all ("The shell
cannot be started... Object reference not set"). `explainNoSummary` in `precheck.ts` turns any
"#requires" text into the UAC / `.\Administrator` hint, which is wrong for this case.
- Tell PowerShell 2.0 apart from UAC in the precheck error.
- Check the Windows version from vCenter before the precheck; below Server 2012, do not run the
  script and point to the legacy path (J2) or to installing SP1 + KB4474419 + WMF 5.1 first.

## Batch 2: guest side (B, J2)

**J2. Windows legacy mode: SATA + e1000 (agreed 2026-10-24).** For Server 2008 / 2008 R2 where
VirtIO is not an option: drivers signed with SHA-2 need SP1 + KB4474419; virtio-win 0.1.285 has no
2008 R2 drivers and no older version is known to be safe (community reports conflict).
- Set `msahci` (and `intelide` where needed) to boot-start offline on the converted disk.
- Switch the instance's disks to SATA and the NIC to e1000 on the HVM host, like the SLES 11 path.
- No PowerShell precheck needed; a reduced check (VMware Tools running, admin account) only.
- Lab test on a clone of the 2008 R2 VM first. Notes: VMware Tools on 2008 R2 without SP1 tops out
  at 11.0.6; with SP1 + KB4474419, 12.x works (12.4 stopped updating its drivers).

**B. Static IP carry-over.**

Production VMs are almost all static. Today Windows gets a new virtio adapter and falls back to
DHCP (test VM: 10.12.135.105 became .38); the old VMXNET3 adapter stays as a hidden ghost holding
the old IP.
- Capture IP, prefix, gateway and DNS per NIC from vCenter (VMware Tools guest.net and ipStack)
  before shutdown; precheck reads it in the guest when Tools does not report it. Show it in the
  wizard and the log.
- Inject a first-boot script during the virt-v2v step (converted disk only): Windows removes the
  ghost adapter and sets the address on the virtio adapter by NIC order; Linux rewrites ifcfg,
  netplan or NetworkManager config for the new interface name.
- Wizard option: Keep static IP (default) or DHCP.
- "Power on source VM" warns about the IP conflict while the VME copy runs.
- Optional, lab first: static IP mode in the provisioning payload so VME does not wait for DHCP.
- Lab tests: Windows Server 2019 and 2022, SLES 12/15, RHEL 7/8, on a VLAN without DHCP.

## Batch 3: appliance (F, G, I)

**F. Packaging and OVA.**
- Package from git (`git archive`) so stale files never ship. The appliance build copies only
  tracked files.
- Show the inner install log when `build-ova.sh` fails.
- Download Node before the chroot step (NodeSource failed inside the chroot; `--node-tar` works).
- OVF DeploymentOptionSection: Lab 4 vCPU / 8 GB (default) and Production 8 vCPU / 16 GB, system
  disk 40 GB, nested hardware virtualization on. The 0.8.0 OVA (2 vCPU / 4 GB / 24 GB) is below the
  app's own sizing guide.

**G. Hardening and users.** Azzam has not chosen yet; recommended 1, 3, 5, 7, 8 and built JS only.
1. Least-privilege vCenter and VME accounts, with the privilege list in the docs.
2. Optional credential lock derived from the admin password.
3. Hash the admin password.
4. End-of-project credential removal.
5. Shell and SSH turn off after 30 minutes, with logging.
6. Option to disable "Open a shell" on the console.
7. GRUB password, no recovery entry (otherwise `init=/bin/bash` from the vCenter console).
8. Disable the other VTs.
- Ship built JS only in the appliance.
- Console "Users" menu: add, remove, reset operator accounts (no sudo) and admin accounts (sudo).
  "Open a shell" asks for a login and runs as that user instead of root. SSH limited to listed
  users. Open question: does `nodelift` keep sudo?

**I. Logo.** Wordmark: "node" in Open Sauce, "lift" in Source Serif, on the ink colour. Open
decisions: the asterisk and the orange read as Anthropic/Claude branding (suggested: an upward
caret or a raised node dot instead); orange is not in DESIGN.md (use teal or ink, or record orange
as a logo-only brand colour). Needs SVG with outlined text, a light version and a small mark for
the favicon. Placement: sidebar, login page, favicon, README. The text console keeps the plain
text name.

## Batch 4: offline update bundle (H)

Signed offline update bundle for appliances (Worker page and/or console), so an appliance without
internet can be upgraded. Waiting on Azzam's decisions.

## Proposed, waiting for Azzam's decision

**K. Domain controllers and Entra Connect.** From a restored AD server on VME (static IP lost,
ghost VMXNET3 holding it, Entra Connect sync). Precheck detects a DC (DomainRole, NTDS), DNS server
and the ADSync service. For a DC: static IP is mandatory, the source NIC is disconnected after the
shutdown, "Power on source VM" becomes a hard warning (USN rollback risk). For Entra Connect: an
option to pause the sync scheduler before shutdown and a checklist to resume it. Note for the
guide: for production DCs, a new DC plus FSMO move and demote is usually the safer path.

**L. Very large VMs (multi-TB).** A 9 TB Windows VM on 0.8.0: a 9 TB OS disk cannot succeed
(image upload wait 2 h, provisioning 30 min); a 9 TB data disk can hit the 48 h per-disk copy
limit below about 50 MB/s, and any failure restarts from zero. Proposed: resume per step (keep the
converted files), a configurable data disk copy limit, and advising compression off for big disks.
Suggested lab test: a Windows VM with a thin, nearly empty 9 TB data disk.

## Also open

- Regression tests in the repo (the 0.8.0 checks lived in a scratch folder and are gone).
- Real-world checks still missing for 0.8.0: OVA deploy on vCenter, vApp properties, PVSCSI boot,
  vCenter accepting the qemu-img streamOptimized VMDK.
- Why VME stays in Finalizing (needs the instance History tab from the lab).
