# Decisions and lessons

Why things are the way they are. Check here before "fixing" something that looks odd.

## Migration engine

- **Cold only, no VMware snapshots.** The source VM is shut down, read, converted, uploaded. A warm
  mode needs VDDK and CBT and does not exist.
- **Read methods** (auto order): NFS mount, HotAdd, Stream, Export. HotAdd attaches the source VMDK
  to the worker as *independent-nonpersistent* and sets the Linux device read-only, so the source
  never changes. The source disk is detached right after its convert to unlock the source VM early.
- **Disk leases.** Every disk the tool attaches is recorded (`DiskLease`) with its file name, so it
  can be detached later, after a crash or restart (`recoverLeases`), or from the Worker page.
  Removal matches the file name, not the device key (keys get reused).
- **Temporary vdisk** is thin, sized for all qcow2 files of the job plus 2 GB, created
  independent-persistent, deleted after the job. Before the job its datastore's free space is
  compared with the source VM's committed storage: below the floor (default 10% free) the job is
  blocked, close to it "tight". During the convert the datastore is watched and the job stops at 5%,
  because a full VMFS datastore pauses every VM on it that writes. What cannot be checked shows
  "not checked", never a guess.
- **Kept temp disk.** When a job fails after the convert, the temp disk lease gets `keep: true` and
  is not removed by `recoverLeases`, so **Resume** can reuse the qcow2 files. The Worker page shows
  it; detach it there when no resume is wanted (setting `keepTempDiskOnFailure`).
- **Multi-disk VMs:** the first disk becomes the VME virtual image; the others become empty data
  volumes at provisioning and are written on the HVM node over SSH (qemu-nbd behind a reverse
  tunnel). VME boots every new instance once, so the job stops it before the host step.
- **Provisioning wait is stall-based** (0.9.0). The job fails only when nothing changes (status,
  progress, domain state) for `stallMinutes` (30), or at an upper bound of `provisionBaseMinutes` +
  `provisionPer100GBMinutes` per 100 GB of the OS disk. When the domain already runs on the HVM host
  for `hostRunningGraceMinutes` (5) while VME still says provisioning (the "Finalizing" case), the
  job continues with a warning. The defaults are guesses until lab timings exist; all are in Worker,
  Job limits. After the upload the image status is polled (`Active`) instead of one long request.
- **Resume** from upload, provision or the host step reuses the converted files, the image and the
  instance when they exist. `hostDone` records a finished host step so a resume only starts the
  instance.
- **RDM, multi-writer and bus-sharing disks are refused** in preflight, with the partner VM named
  (`diskUsers`). Linux guests with Pacemaker, Corosync, SBD or fence_vmware running are blocked too.
  Do not migrate one node of a SUSE HA / Pacemaker cluster: the partner keeps writing to the shared
  disk and fencing breaks. Rebuild the cluster on VME instead.
- **Static IPs** (0.9.0) are captured from VMware Tools (`guest.net`, `guest.ipStack`) before
  shutdown and applied offline by `scripts/vme-guestnet.py` (libguestfs). Linux: MAC bindings
  removed, old interface name kept by a systemd `.link` (single NIC only, more NICs keep the
  distro's naming). Windows: the old adapter's IP is released in the registry and an rhsrvany
  first-boot service runs a PowerShell 2 compatible WMI script, then deletes itself. Not the
  provisioning payload: HVM cannot set a MAC, and VME's static IP mode is untested.
- **Domain controllers:** Keep static IP is required, the source NICs are disconnected after the
  shutdown (`setNicsConnected`) and reconnected only through Power on source with explicit
  confirmations (USN rollback risk). Entra Connect: `Set-ADSyncScheduler -SyncCycleEnabled $false`
  before shutdown, resumed by hand on the new server. Role detection runs as a cmd snippet so it
  works on PowerShell 2.
- **Domain names with spaces** on the HVM node: `parseDomainList` reads `virsh list` with the known
  names; `findDomain` tries exact, then `looseName`.

## Guest preparation

- **Windows:** vioscsi and viostor must be boot-start. The precheck fixes it on VMware without a
  reboot (a reboot on VMware writes StartOverride again); virt-v2v-in-place completes the converted
  disk and the job removes StartOverride from the offline registry.
- **Older Linux** (`vme-linux-legacy.sh`): must run on bash 3.2 (SLES 11, RHEL 5), so no `case`
  inside `$( )`; use functions. Keys: before = firstboot, netrules, hwaddr; after = xorg, vmtools,
  netrules, hwaddr. open-vm-tools is left alone (idle outside VMware). The GUI loss on SLES after
  migration comes from the VMware xorg driver; the fix switches it.
- **Windows legacy mode** (Server 2008 R2 and older, or forced): `msahci`, `storahci`, `intelide`,
  `pciide` and `atapi` set to boot-start offline, no virt-v2v, image created with
  `virtioSupported: false`, and the HVM host switches disks to SATA and the NIC to e1000 like SLES 11.
  The kit precheck is skipped because it needs PowerShell 3; `#requires` errors are explained as
  PowerShell 2, not as a UAC problem.
- **SLES 11 on VME:** disks to SATA and the NIC to e1000 on the HVM node
  (`hvm-sles11-rhellold-convert.sh`). Files are staged with mktemp and copied with `sudo sh -c`, so
  no root-owned leftovers in the user's home.
- **Kit and virtio-win versions** live in `kit-versions/<kind>/<id>/meta.json`; the active one is in
  state (`kitActive`), files resolve through `resolveKitFile`. Uploads: a zip is unpacked with
  `python3 -I` and a whitelist of safe base names; a single script is layered on the active version.
  Switching versions is refused while a job runs.
- The Worker page shows what each kit file is for, not its file name.

## Appliance (OVA)

- Ubuntu 24.04 by debootstrap; the build changes nothing on the build host except a few packages.
- **Standalone GRUB EFI** (`grub-mkstandalone`, fallback path `EFI/BOOT/BOOTX64.EFI`) with our own
  `grub.cfg` pointing at `/boot/vmlinuz` and `/boot/initrd.img`. `update-grub` produced no Linux
  entry and `grub-install` needs a mounted FAT in the chroot; both were dropped.
- ESP files copied with mtools (vfat cannot be mounted in some build sandboxes). `resolv.conf` is
  re-copied after packages install (systemd-resolved replaces it with a symlink). `--ca-cert` for
  networks with a TLS-inspecting proxy. `daemon-reload` is skipped inside the chroot
  (`install.sh --appliance`).
- OVF: vmx-17 (ESXi 7.0+), EFI, PVSCSI, VMXNET3, a blank thin work disk, vApp properties through
  `guestinfo.ovfEnv`. Disk 1 = system, disk 2 = work disk (formatted on first start, mounted on
  `/var/lib/vme-migrator/work`). Never detach those two.
- **No default password.** The console asks for it on first start; it is the password for the
  console, the web login and user `nodelift`. The web service starts only after it is set. Root is
  locked, root SSH is off, SSH itself is off until turned on in the console. "Open a shell" on the
  console shows a login prompt (0.9.0); root is locked. App data is root-only (700/600).
- **Hardening** (0.9.0): the web password is stored as a scrypt hash (`VMM_ADMIN_PASSWORD_HASH`);
  per-person accounts in group `nodelift-ops` (operators without sudo); SSH only for that group and
  off again after 30 minutes (`systemd-run` timer); idle shells close after 30 minutes; no logins on
  tty2 to tty6, SysRq off; GRUB `superusers` with a pbkdf2 password written by the console, boot
  entry `--unrestricted`, `update-grub` diverted to a no-op because the fixed `grub.cfg` follows
  `/boot/vmlinuz`. `nodelift` keeps sudo (it is the break-glass account). No credential lock tied to
  the admin password: the service must restart unattended, so the key cannot need a person.
- **Built files only** in the appliance (`npm prune --omit=dev`, sources removed). Repair without a
  package is refused there; updates come from a release package with a MANIFEST.
- **Release package** is made by `scripts/package.sh`: `git archive HEAD` plus the virtio-win
  installer plus a MANIFEST. `install.sh` and `build-ova.sh` copy by MANIFEST, so stale files from an
  older extract never ship. Node for the OVA is downloaded on the build host with a checksum check.
- **OVF sizes:** DeploymentOptionSection Lab (4 vCPU, 8 GB) and Production (8 vCPU, 16 GB, default),
  system disk 40 GB, `nestedHVEnabled` for virt-v2v.
- Console: urwid 2.6 on tty1, the 16 VT palette slots loaded with DESIGN.md tokens. Known fixes:
  button rows focus the first button, the sign-in field is 30 wide, the home refresh pauses while
  an overlay is open, the screen is cleared after a shell.
- Network changes apply at once and roll back after 60 s without "Keep".
- Builds failed for users when NodeSource was unreachable inside the chroot and when a new version
  was extracted over an old folder (stale files). 0.9.0 fixes both (Node downloaded on the host,
  MANIFEST copy).

## Design

- DESIGN.md is the source: paper and ink, warm neutrals, one accent (teal #1E5E69 light,
  #86C5CF dark), Source Serif 4 for display, IBM Plex Sans and Mono for UI and data. Azzam calls it
  "design rule mirip Anthropic". The console uses the same tokens.
- **Logo:** Azzam's wordmark ("node" Open Sauce, "lift" Source Serif, asterisk kept as his choice).
  Three variants from his colour sheet: badge (`nodelift-wordmark.svg`, README and documents), light
  letters (`-light`, the rail and the dark login) and ink letters (`-dark`, the light login). The
  login picks the variant with the same theme selectors as the colour tokens. Letter variants have a
  tight viewBox so they line up with the text under them. The mark is the favicon. Sources in
  `docs/brand/`, split SVGs in `web/public/`.
