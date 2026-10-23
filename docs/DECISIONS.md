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
- **Temporary vdisk** is thin, sized for all qcow2 files of the job plus 2 GB, deleted after the
  job. It only fills with written data. Free space on its datastore is not checked yet (ROADMAP C).
- **Multi-disk VMs:** the first disk becomes the VME virtual image; the others become empty data
  volumes at provisioning and are written on the HVM node over SSH (qemu-nbd behind a reverse
  tunnel). VME boots every new instance once, so the job stops it before the host step.
- **Provisioning waits for status `running` only.** This breaks when VME stays in "Finalizing"
  (ROADMAP A).
- **RDM disks are refused** in preflight ("A disk has no VMDK file"). Multi-writer and bus-sharing
  disks are not detected yet (ROADMAP D). Do not migrate one node of a SUSE HA / Pacemaker cluster:
  the partner keeps writing to the shared disk and fencing breaks.
- **Static IPs are not carried over** (ROADMAP B). The MAC changes on HVM; Windows falls back to
  DHCP on the new adapter.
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
  console currently gives a root shell (ROADMAP G). App data is root-only (700/600).
- Console: urwid 2.6 on tty1, the 16 VT palette slots loaded with DESIGN.md tokens. Known fixes:
  button rows focus the first button, the sign-in field is 30 wide, the home refresh pauses while
  an overlay is open, the screen is cleared after a shell.
- Network changes apply at once and roll back after 60 s without "Keep".
- Builds failed for users when NodeSource was unreachable inside the chroot (use `--node-tar`) and
  when a new version was extracted over an old folder (stale files). Extract into a clean folder.
  ROADMAP F fixes both.

## Design

- DESIGN.md is the source: paper and ink, warm neutrals, one accent (teal #1E5E69 light,
  #86C5CF dark), Source Serif 4 for display, IBM Plex Sans and Mono for UI and data. Azzam calls it
  "design rule mirip Anthropic". The console uses the same tokens.
