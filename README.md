# Nodelift Migration Tools

Version 0.10.0. Tool idea by hfzhakim.

A web tool for **cold** migration of VMs from VMware (vCenter or a standalone ESXi host) to HVM clusters managed by HPE Morpheus VM Essentials (VME) 8.0.x. No VMware snapshots: the source VM is shut down, its disk is read (NFS mount, HotAdd, Stream or Export), converted to qcow2, uploaded to VME as a virtual image, and a new instance is provisioned from that image.

The app has a built-in **Guide** (Guide in the menu, under System, and the "?" next to the settings it explains) that covers the pipeline, the read methods, the work location, compression, which method to use when, multi-disk VMs, Windows drivers, SLES 11, the Toolkit and worker sizing.

New in 0.10.0: **warm migration** from VMware. The disks are copied while the VM keeps running, the changes are synced
on a schedule (Changed Block Tracking, read with HotAdd, merged into the stopped instance on the HVM node), and the VM
is shut down only when you click **Cut over now** on the Jobs page. Downtime is the last sync plus the first boot. See
the Guide, Warm migration.

Earlier, 0.9.16: Windows legacy mode and SLES 11 ask VME for a **SATA controller and an e1000 NIC when the instance is
created**, so the first boot is already on them (the switch on the HVM node stays as the fallback). The New migration
form has a **This batch** summary beside it, Toolkit opens each tool from a card, the disconnected banner counts down to
the next attempt, the menu fits a laptop screen without scrolling (Guide is now under System), and the appliance console
uses the DESIGN.md colours.

Earlier, 0.9.15: **several VME Managers** (each with its own HVM hosts; New migration picks the target), a **VME Manager
as a source** (VME to VME, cold: the instance is stopped through VME and its disks are copied from the HVM node over
SSH), an **Inventory** page with the VMs of every source, and a new **Connections** page (Sources and Targets, one Add
connection, test results kept). Preflight stops a job whose instance name already exists in VME. Windows legacy mode sets
bootstatuspolicy IgnoreAllFailures on the converted disk and waits until every node of the cluster can be reached.

Earlier, 0.9.14: a **new look** (DESIGN.md version 2: brand blue, Switzer, status chips with glyphs, the step strip on
every job) and an **Overview** home page that shows what needs you first. The job log can be copied or downloaded in
full. Windows legacy mode (Windows older than Server 2012) checks the disk bus of the running instance and switches it
to SATA again when VME put it back on VirtIO.

New in 0.9.13: **Import files**, a source without vCenter: upload an OVA, OVF or VMDK from the browser (in pieces that
resume after a dropped connection) or read it from an NFS or SMB share mounted read-only, then pick **Import library** as
the source in New migration. A disk inside an OVA is read in place, without unpacking. An update (`.nlu`) on the
appliance now also updates the appliance's own files (console, systemd units, sysctl) and restores them on rollback.

New in 0.9.12: a **settings file** (System page) carries the connections, guest accounts, HVM hosts, pins and settings to a
new worker, encrypted with a password you choose; the Toolkit runs the **precheck by address** and the multi-disk and
older-Linux checks over SSH or WinRM for source VMs whose VMware Tools do not run; WinRM runs work on Windows Server 2012
R2 and 2008 R2 again. Details in [CHANGELOG.md](CHANGELOG.md).

New in 0.9.1: **updates from the web** (System page) and the appliance console from a signed bundle, with a backup of the
replaced version, automatic rollback and a restore list (see [Updates from a signed bundle](#updates-from-a-signed-bundle)).
Also: a fix for `install.sh --update` stopping silently, a network check after provisioning, a Windows static IP step that
retries on later boots, and speeds in Mb/s. Details in [CHANGELOG.md](CHANGELOG.md).

New in 0.9.0:

- **Static IPs carry over.** The guest IP settings are read from VMware Tools before shutdown and written for the new NIC: on Linux the MAC bindings go and the old interface name is kept, on Windows a first-boot step sets the address on the new adapter. See [Static IP addresses](#static-ip-addresses).
- **Windows Server 2008 R2 and older** run in legacy mode (SATA disk, e1000 NIC, no VirtIO). The kit precheck, which needs PowerShell 3, is skipped for them with a clear message.
- **Long jobs no longer time out on a fixed clock.** Provisioning waits as long as VME shows progress, with an upper bound that grows with the disk size, and continues when the instance is already running on the HVM host while VME still says Finalizing. Limits are set under Worker, **Job limits**.
- **Resume** a job that failed at upload, provisioning or the host step, without reading and converting the disks again.
- **Space checks** before the run (temp disk datastore, VME datastore) and a watch during the copy that stops the job before the datastore fills. The wizard shows an estimated duration.
- **Shared disks and clusters** (multi-writer disks, Pacemaker, SBD) are blocked with the partner VM named. **Domain controllers, DNS and Entra Connect** are detected; Entra sync can be paused before shutdown, and a DC's source NICs are disconnected so the old copy cannot come back on the network.
- **Disks left on the worker** that this tool does not track are listed under Worker and can be detached.
- **Admin password stored as a hash**, saved credentials can be removed in one step (Connections), and the appliance gets per-person accounts, a GRUB lock, SSH that turns itself off and a lab or production size at deployment.

New in 0.9.2: the **VME agent** is installed from the worker after a migration (WinRM or SSH, with the guest account of the job), and **Toolkit, VME agents** installs it into any VM on VME, several at once. See [VME agent](#vme-agent).

New in 0.8.0: an **appliance OVA** with a console on the VM screen (network, host name, password, network test, time, SSH), built with `appliance/build-ova.sh`. See [appliance/README.md](appliance/README.md).

New in 0.7.0: **kit and virtio-win versions** on the Worker page (upload, keep side by side, pick the one in use; see [Kit and driver versions](#kit-and-driver-versions)), and finished **Toolkit runs can be removed**, one at a time or all finished runs of a tab.

Fixed in 0.6.4: `vme-linux-legacy.sh` no longer flags open-vm-tools (it stays idle outside VMware by itself), so a current distro such as Ubuntu 24.04 comes out clean; only VMware's own Tools package is switched off. The kit scripts ship executable.

Fixed in 0.6.3: `vme-linux-legacy.sh` stopped with "syntax error near unexpected token `;;`" on bash 3.2 (SLES 11, RHEL 5), which cannot parse a `case` inside `$( )`.

New in 0.6.2: **older Linux** (SLES 10/11, RHEL and CentOS 5 to 7 and similar) is prepared for VME during the precheck and can be checked from a new Toolkit tab: the VMware display driver in `xorg.conf`, VMware Tools at boot, NIC names pinned to the VMware MAC, and `HWADDR` in ifcfg. See [Older Linux](#older-linux).

New in 0.6.1: **instance names** (Review and run, stage 4) take a prefix, a suffix and a per-VM name, with letters, digits and `-` only; spaces and `_` in a VM name become `-`. VM names with spaces on an HVM node are read correctly, and a job that stopped at the HVM host step can repeat just that step (**Retry host step**).

New in 0.6.0: **multi-disk VMs** migrate with all their disks, **SLES 11** is switched to SATA disks and an e1000 NIC, and a **Toolkit** menu runs the kit's multi-disk check and SLES 11 convert on demand (for VMs moved by Veeam, Zerto or VME's own migration plan). Both job features use SSH to a VME node, saved under Connections, HVM hosts.

```
 Browser ──HTTP──▶ Ubuntu worker VM (this tool) ──HTTPS──▶ vCenter / ESXi  (inventory, power, /folder, SOAP for HotAdd)
                         │                         └─HTTPS──▶ VME Manager      (target options, image upload, provisioning)
                         ├─ HotAdd: the source VM disk is attached to the worker (non-persistent), read as /dev/sdX
                         ├─ Stream: nbdkit + qemu-img read /folder over HTTPS and convert on the fly
                         └─ Export: full VMDK download to the work folder, then qemu-img convert
```

Independent tool, not affiliated with or endorsed by HPE or Broadcom. VMware, vSphere and HPE VM Essentials are trademarks of their owners.

## Transfer methods

Chosen per job in the **Transfer** step of New migration. "Automatic" tries the order below and uses the first one available for each VM; the per-VM check table shows the choice and the reason before any job is created.

| Method | How it works | Needs | Work space |
|---|---|---|---|
| NFS mount | The NFS datastore is mounted read-only on the worker and read in place | NFS datastore configured under Storage | ~1x disk (qcow2) |
| HotAdd | The source VMDK is attached to the worker VM as *independent-nonpersistent* and read from storage like a local disk | Worker detected, worker host sees the VM's datastore, free SCSI slot, server running as root | ~1x disk |
| Stream | `nbdkit` (curl plugin) opens the flat file over HTTPS byte ranges; `qemu-img` writes the qcow2 as data arrives | `nbdkit` package | ~1x disk |
| Export | Full VMDK download, then convert | Nothing extra | ~2x disk |

Every method is **cold**: the source VM stays off during the transfer.

**Read straight from the ESXi host.** For Stream and Export from vCenter, when the ESXi host the VM runs on is also saved under Connections (matched by name or IP, or by "This host's name in vCenter"), data is read from the host directly instead of through the vCenter proxy.

**Work location.** Temporary files go to the work folder (worker disk, SMB share or NFS) or to a **temporary vdisk**: a thin disk created on a datastore you pick, attached to the worker, formatted ext4, then detached and deleted after the job. "Automatic" uses the work folder when it has room.

### HotAdd: safety and requirements

- The source disk is attached in `independent_nonpersistent` mode; any write is discarded on detach. On the worker the device is also set read-only (`blockdev --setro`).
- The disk is detached right after conversion, and always when a job fails or is cancelled. After a server restart, leftover disks are detached automatically. If a detach fails, the disk shows up on the **Worker** page with a "Detach now" button. To detach by hand: Edit Settings on the worker VM, remove that hard disk with *Remove from virtual machine*, and do **not** choose to delete files.
- "Power on source VM" detaches the disk before powering the VM on.
- Disks are identified in Linux by **SCSI address**, not by size: the vSphere unit equals the Linux target (`lsblk -o NAME,HCTL`). vSphere controllers are matched to Linux SCSI hosts by driver (`vmw_pvscsi`, `mptspi`, `mptsas`) and by the disks already present. If a disk of a different size appears at that address, the job stops.
- The **LSI Logic Parallel** controller does not tell Linux when a disk is removed, so old devices can linger (stale devices) and block a new disk at the same address. Before attaching, the tool removes Linux devices whose address is empty in vSphere, as long as they are not mounted or used by LVM, and logs it. On detach, devices are also removed by address.
- Recommended: add a **second SCSI controller of type VMware Paravirtual** to the worker. The tool prefers PVSCSI; its driver reports hot-add and hot-remove to Linux.
- Disk attaches run one at a time even when several jobs run in parallel, so two jobs never pick the same slot.
- The worker is recognized by its BIOS UUID (`/sys/class/dmi/id`). Click **Detect worker VM** on the Worker page after adding a source.
- Extra vCenter/ESXi privileges: `VirtualMachine.Config.AddExistingDisk`, `AddNewDisk`, `RemoveDisk`, `Datastore.AllocateSpace` (for the temporary vdisk).
- The SOAP client for HotAdd and ESXi has only been tested against a simulated endpoint; **try it in a lab** with non-production VMs before using it on important VMs.

## What a job does

| Step | What happens |
|---|---|
| Preflight | Reads the VM details. Blocks on: snapshots, RDM, suspended VM, unmapped port group, not enough work space, and (multi-disk or SLES 11) no reachable HVM host. Warns about old OS versions, UEFI and the MAC change. |
| Precheck VirtIO | Runs the precheck kit inside the source VM through VMware Tools (see below). Required mode stops the job before shutdown on a FAIL. |
| Shutdown | Guest shutdown through VMware Tools, waiting up to the timeout. Forced power off only when that option is ticked. Skipped when the VM is already off. |
| Download / Attach disk | Export: downloads the descriptor and `-flat.vmdk` through `/folder`. Stream: prepares the URL. HotAdd: attaches the disk to the worker. The temporary vdisk is created here. |
| Convert | `qemu-img convert -O qcow2 -o compat=1.1 -m 8 -W` (thin). With compression: `-c` (zlib) or `compression_type=zstd`, without `-W`. The virtual size is checked against the source disk. HotAdd disks are detached afterwards. For Windows, VirtIO drivers are injected into the qcow2 (see below). |
| Upload | `POST /api/virtual-images`, then the qcow2 upload into that image. |
| Provision | `POST /api/instances` with that image and one empty volume per data disk, then wait for `running` (up to 30 minutes). With **Stop it** after creation: `PUT /api/instances/:id/stop`, then wait for `stopped`. |
| HVM host | Only for VMs with data disks or SLES 11. The instance is stopped (VME stop, or `virsh destroy` after 5 minutes), each data disk is written into its volume, SLES 11 is switched to SATA and e1000, then the instance is started again (`PUT /api/instances/:id/start`) unless **Stop it** was chosen. See "Multi-disk VMs" and "SLES 11". |
| Clean up | Deletes the job's work folder (unless "Keep the VMDK/qcow2 files" is ticked). Failed or cancelled job folders and VME images are managed under Storage, Migration leftovers. |

A **dry run** (the default for every new plan) runs only preflight and precheck. The source VM is not touched.

**Rollback**: the source VM is never deleted or changed other than being shut down. When a job fails or is cancelled after shutdown, a **Power on source VM** button appears on the job page.

## Worker requirements

- An Ubuntu 24.04 VM (recommended; 22.04 works, but its nbdkit lacks parallel connections) on a network that reaches vCenter/ESXi and VME Manager on port 443. For HotAdd, the worker must be a VM in a cluster that sees the source VM's datastore.
- Size: 4 vCPU / 8 GB RAM for a lab or a few VMs, 8 vCPU / 16 GB for production waves. Turn on "Expose hardware assisted virtualization to the guest" so virt-v2v can use KVM.
- Node.js 22+, `qemu-utils`, `nbdkit`, `e2fsprogs`, plus `nfs-common` / `cifs-utils` when used. `install.sh` installs all of them.
- Work space: ~1x the provisioned disk size for HotAdd/Stream, ~2x for Export, or use a temporary vdisk.
- A vCenter user with: inventory read, `VirtualMachine.Interact.PowerOff/PowerOn`, `Datastore.Browse` + `Datastore.FileManagement` (for `/folder`). For precheck: `VirtualMachine.GuestOperations.Query/Modify/Execute` and `VirtualMachine.Interact.Reset` (reboot after fixes).
- For precheck, the worker must reach the **ESXi host** the source VM runs on, on port 443 (guest file upload and download go through the host, not vCenter).
- A VME Manager API token (User Settings, API Access) or the username and password of a user allowed to create virtual images and provision instances.
- For VMs with more than one disk and for SLES 11: SSH (port 22) from the worker to the VME nodes, as root or a user with sudo (the same password is used for sudo), with TCP forwarding allowed in sshd (the default). Saved under Connections, HVM hosts.

## Installation

Two ways: the **appliance** (the OVA in vCenter, or the qcow2 as a VME virtual image; set the password on the VM
console, done; build both with `sudo ./appliance/build-ova.sh`, see [appliance/README.md](appliance/README.md)), or
**install.sh** on a Linux VM you prepare yourself, below.

Everything on a prepared VM goes through one script, `install.sh` (Ubuntu 22.04/24.04, Debian 12, Rocky/RHEL 9; needs internet access for OS and npm packages).

**First time:**

```bash
tar xzf vme-migrator.tar.gz          # for example in your home folder
sudo ./vme-migrator/install.sh
```

The script installs qemu-utils, nbdkit, NFS/SMB clients, rsync, libguestfs, virt-v2v and Node.js 22, copies the app to `/opt/vme-migrator`, builds it, **asks for the admin password** (typed twice), and starts the `vme-migrator` systemd service. If an old server started by hand is using the same port, the script offers to stop it. Data from the old layout (`/opt/vme-migrator/data`) is moved automatically.

The package, folder and service keep the `vme-migrator` name so updates from earlier versions work in place.

**Once installed**, the same script shows a menu:

```bash
sudo /opt/vme-migrator/install.sh
```

| Choice | What it does |
|---|---|
| Update | Looks for `vme-migrator*.tar.gz` in home, Downloads and /tmp (or the package folder it runs from), shows the versions, backs up the installed version to `/var/backups/vme-migrator`, replaces the app, builds and restarts. If the build fails, the old version is restored automatically. |
| Repair | Reinstalls dependencies, deletes `node_modules` and build output and builds again, rewrites the service, fixes config file permissions, restarts. |
| Change admin password | Asks for the new password twice, saves it, restarts the service. |
| Status | Version, service state, URL, data and work folders with free space. |
| Uninstall | Removes the service and `/opt/vme-migrator`. Deleting data (job history, saved connections) is asked separately and needs `delete` typed to confirm. |

Update, repair, password change and uninstall warn first when jobs are running.

Without the menu (for automation): `--install`, `--update [file.tar.gz]`, `--repair`, `--password`, `--status`, `--uninstall [--purge]`, plus `-y` to skip confirmations.

File locations:

| Path | Contents |
|---|---|
| `/opt/vme-migrator` | The app (replaced on update) |
| `/var/lib/vme-migrator/data` | Job history and encrypted vCenter/VME credentials |
| `/var/lib/vme-migrator/work` | Default work folder (temporary VMDK/qcow2) |
| `/etc/vme-migrator.env` | Configuration, including the admin password hash (root only) |
| `/var/log/vme-migrator-install.log` | Install, update and repair log |

App log: `journalctl -u vme-migrator -f`.

Configuration lives in `/etc/vme-migrator.env` (created by `install.sh`; example in `deploy/vme-migrator.env.example`). After changing it: `sudo systemctl restart vme-migrator`.

| Variable | Default | Purpose |
|---|---|---|
| `VMM_ADMIN_PASSWORD_HASH` | (required) | UI login password as a scrypt hash (`scrypt:16384:8:1:<salt>:<hash>`). `install.sh` writes it and converts an older plain `VMM_ADMIN_PASSWORD` on update. |
| `VMM_ADMIN_PASSWORD` | | Plain password, still read when no hash is set (demo, development). |
| `VMM_PORT` / `VMM_HOST` | `8080` / `0.0.0.0` | Listen address. With `VMM_TLS=1` this HTTP port only redirects to HTTPS (and still serves 127.0.0.1). |
| `VMM_TLS` | off (`1` on the appliance and new installs) | HTTPS for the web interface with a self-signed certificate made on first start; the System page installs your own. |
| `VMM_HTTPS_PORT` | `443` | HTTPS port. If it is taken, the web interface stays on plain HTTP and the server log says why. |
| `VMM_HTTP_REDIRECT_PORT` | `80` | Plain HTTP port that only redirects to HTTPS; `0` turns it off. |
| `VMM_DATA_DIR` | `./data` | Job state and encrypted credentials (AES-256-GCM). |
| `VMM_WORK_DIR` | `./work` | Work folder for VMDK/qcow2. Point it at a large disk. |
| `VMM_MASTER_KEY` | auto | 32-byte encryption key (hex). Generated in `data/master.key` when empty. |
| `VMM_MAX_PARALLEL` | `1` | Number of jobs running at once. |
| `VMM_PRECHECK_CMD` | empty | Legacy precheck hook (see below). |
| `VMM_QEMU_IMG` | `qemu-img` | Path to the qemu-img binary. |
| `VMM_VIRTIO_WIN` | empty | virtio-win folder or ISO for the Windows driver step. |

The service runs as root because it mounts NFS/SMB shares and attaches HotAdd disks. Do not run the server by hand in an SSH session for real migrations; if the session drops, the process dies mid-job.

With `VMM_TLS=1` (the appliance and new installs) the UI serves HTTPS itself; see the System page for its certificate. A
reverse proxy in front of it must pass the `Host` header unchanged: requests that change something are refused when the
browser's `Origin` is not that host.

## Updates from a signed bundle

Besides `install.sh --update vme-migrator-<version>.tar.gz` (which builds on the machine and needs npm access), a release
can ship as an **update bundle** `nodelift-update-<version>.nlu`: the app already built, so no internet is needed.

- **System page** (web): upload the `.nlu`, check what it contains (version, changes, signing key), then **Install**.
  The admin password is asked again. Progress shows on the page; the service restarts for about a minute.
- **Appliance console**: F2, **Update**, pick a `.nlu` copied to a home folder (WinSCP over SSH), Check, password, Install.
- **Shell**: `sudo /opt/vme-migrator/install.sh --update nodelift-update-<version>.nlu`.

Every route runs `scripts/apply-update.sh`: it checks the bundle again, saves the running version under
`/var/lib/vme-migrator/update/backups` (the three newest are kept), swaps the app files, starts the service and waits for
the new version to answer. If it does not answer within 90 s, the saved version is put back and started. The System page
lists the saved versions with a **Restore** button (password again). Jobs, connections and settings are never touched.
The update is refused while jobs run. Log: `/var/lib/vme-migrator/update/update.log`.

**Signing.** Only bundles signed with a trusted Ed25519 key install. Trusted public keys are the `.pub` files in
`release-keys/` (shipped with the app) and in `/etc/vme-migrator/release-keys/` (per machine). The private key never
leaves the release owner's machine.

```bash
node scripts/release-key.mjs <name>                  # once: <name>.key (private) and <name>.pub
scripts/build-update.sh --key <name>.key             # from git HEAD: dist-package/nodelift-update-<version>.nlu
node scripts/sign-update.mjs <file.nlu> <name>.key   # or sign an unsigned bundle later
```

The bundle carries the Node.js major version it was built with (22) and is refused on a machine with another one.

## Storage: NFS datastores and the work folder

The **Source datastores** table lists every datastore of the source and how the worker reads disks from each:

- **Follow the transfer mode** (default): HotAdd, Stream or Export as chosen in New migration.
- **Read from an NFS mount**: NFS and NFS 4.1 datastores only. The worker mounts the same export ESXi uses, **read-only**, and qemu-img reads the disk from there. No download; ~1x the disk size of work space is enough.

Worker preparation for mount mode:

```bash
sudo apt install -y nfs-common
```

The NFS export must allow the worker IP (read-only at least). On NetApp or other NAS, add the worker IP to the same export policy or rule as the ESXi hosts.

**Mount** can only mount by itself when the server runs as root (the default service, or `sudo`). As a normal user it shows the `mount` command to run by hand; also add the `/etc/fstab` line shown in the dialog so the mount survives a reboot. **Test access** matches the VM folders on the mount against vCenter data, to confirm the mounted export really is that datastore.

VMs on VMFS or SAN can be moved to an NFS datastore with Storage vMotion (live) before the migration window.

### Work folder on a Windows share (SMB)

For Windows 10/11, which has no NFS server. On Windows, share the folder first (PowerShell as Administrator):

```powershell
New-SmbShare -Name vmmwork -Path E:\vmm-work -FullAccess "$env:USERDOMAIN\$env:USERNAME"
Enable-NetFirewallRule -DisplayGroup "File and Printer Sharing"
```

On the worker: `sudo apt install -y cifs-utils`. Then in the tool: Storage, Work folder, **Edit**, **Windows share (SMB)**; enter `\\IP\vmmwork` and the Windows username and password, then **Mount**, **Test write and speed**, **Use this folder**. The password is stored encrypted; at mount time it is written to a 0600 credentials file in the data folder and never appears on a command line.

### Work folder on NFS

Storage, **Work folder**, **Edit**, **NFS**: enter `server:/export`, the mount path (default `/mnt/vmm-work`) and a subfolder, then **Mount**, **Test write and speed**, **Use this folder**. The mount is read-write (`rw,vers=3,hard,nolock`).

- It can be a separate NAS, or an export that is also a VMware or HVM datastore. For the latter, always use a dedicated subfolder and a mount path different from the read-only source datastore mount.
- The export must grant write access to the worker IP. The server runs as root, so an export with `root_squash` refuses writes: use `no_root_squash` for the worker IP, or grant write access to the subfolder.
- The write test writes a 256 MB file and measures the speed (shown in Mb/s, like all speeds in the app). Below ~400 Mb/s, downloads and conversions slow down too.
- VMFS (SAN, iSCSI, FC) cannot be mounted on Linux, so it cannot be a work folder.

## Demo mode

```bash
npm run build
VMM_MOCK=1 npm start          # open http://localhost:8080
```

vCenter/VME data and disk transfers are simulated (8 sample VMs, including multi-disk, snapshot, Windows 2008 and UEFI cases). No password needed, and nothing is contacted.

## Before the first production migration: verify the payload

The vCenter endpoints are the standard vSphere 7/8 REST API. The VME side was written from the public Morpheus API documentation and **has not been tested against a real VME Manager 8.0.x**. Check these three things in a lab:

1. **Image key in the provisioning payload.** Create one HVM instance from a virtual image in the VME UI and look at its payload (DevTools, Network tab when clicking Complete, or `morpheus instances add ... --dry-run -O` in morpheus-cli). Find the key inside `config` that holds the image ID. The tool's default is `imageId`; if it differs, change it in Review and run, Instance in VME, Advanced.
2. **Virtual image fields.** `platform` and `uefi` in `server/src/vme.ts` (`buildVirtualImagePayload`) are marked `VERIFY`. Compare with `GET /api/virtual-images/<id>` of an image created by hand.
3. **Image upload.** The tool uses `POST /api/virtual-images/<id>/upload?filename=...` with a binary body. Test with a small qcow2.

**View payload** in the Summary panel shows the JSON that would be sent, without running anything.

## VirtIO precheck (precheck kit)

The tool ships a precheck kit in `precheck-kit/` (`vme-precheck-windows.ps1`, `vme-precheck-new-linux-distro.sh`, `vme-precheck-sles11-rhellold.sh`, `virtio-win-guest-tools.exe`). In the Precheck step the tool:

1. creates a temporary folder in the guest through VMware Tools Guest Operations,
2. uploads the script for the OS (plus the VirtIO installer for Windows when auto-fix is on),
3. runs the script in check mode (`-CheckOnly` / `--check`, English output), collects the output and reads the `OK: n FIXED: n WARN: n FAIL: n` line,
4. deletes the temporary folder.

Requirements:

- The source VM is **powered on** and VMware Tools is running.
- A guest account is saved under **Connections, Guest accounts** (stored encrypted). Windows: use the built-in `.\Administrator`. Other admin accounts hit UAC and the script fails on `#requires -RunAsAdministrator`. Linux: `root`, or a user with sudo (the password goes through a temporary 0600 file to `sudo -S` and is then deleted).
- One account per OS is picked automatically when only one exists.

Mode per job (Review and run step):

| Mode | FAIL | Account or VM not ready |
|---|---|---|
| Required (default) | job stops before shutdown | job stops |
| Warn only | continues with a warning | continues with a warning |
| Skip | not run | |

**Automatically fix the items the kit offers** (optional): the same as answering y/N in the kit. Tick the items that may be fixed (Windows: `storage`, `guesttools`; Linux: `virtio`, `agent`, `fstab`; SLES 11: `devicemap`, `menulst`, `modules`, `mkinitrd`, `udev`, `ifcfg`). When the first check offers a ticked item (an `[FIX]` line, FAIL or WARN), the tool runs the kit with `-Fix <item>` / `--fix=<item>`. When the kit actually changed something (FIXED > 0):

- **Linux**: the VM is rebooted through VMware Tools (Tools down within 3 minutes, back within 20) and checked again, to prove the new initramfs still boots.
- **Windows**: **not rebooted**. Windows (since 8/2012) re-evaluates boot-start drivers at every boot; without a VirtIO controller (always the case on VMware) it writes `StartOverride` again for `vioscsi`/`viostor` and the fix is undone. The symptom: drivers installed, VM rebooted on VMware, then a BSOD `INACCESSIBLE_BOOT_DEVICE` on VME. The tool checks again right away without a reboot, then shuts the VM down for migration.

When nothing changed, the reboot is skipped. Offered items that are not ticked are logged. A dry run only logs the items that would be fixed. Fixes change the guest (drivers, registry, initramfs, fstab, packages), so try them on a lab VM first.

Running the kit by hand on a Windows VM: after the storage fix, **do not reboot** before migrating. Shut the VM down directly. If it did reboot (Windows Update, for example), run the storage fix again before shutdown.

**Eject CD-ROM media** (Review and run option, off by default): an ISO or host drive in the source VM's CD-ROM is ejected through `ReconfigVM_Task` once the VM is powered off, after the precheck (the kit can use a mounted virtio-win ISO as a driver source). With the VM off no guest can lock the tray. Before 0.9.7 the eject ran before shutdown: a Linux guest that locked the tray made vSphere pause the VM on an "override the lock?" question. If vSphere still asks a question, the tool answers Yes, or the default choice when no Yes is offered, so the VM is never left paused. The previous ISO path is written to the job log. A failed eject does not stop the job, since CD-ROMs are not migrated. Needs `VirtualMachine.Config.EditDevice` (vCenter) or `VirtualMachine.Interact.DeviceConnection`.

The full precheck output opens from the job page, **Precheck output**.

### Kit and driver versions

Worker page, **Precheck kit and Windows drivers**. Upload a newer kit without waiting for an app update:

- a kit **.zip**: every file with a kit name inside it is taken, folders in the zip are ignored. A `virtio-win-guest-tools.exe` inside becomes a driver version too;
- **one script** under its kit name (for example a fixed `vme-linux-legacy.sh`): a new kit version made of the one in use plus that script;
- **`virtio-win-guest-tools.exe`**: a driver version, named after the installer's ProductVersion (for example virtio-win 0.1.285).

An upload is added next to the versions already there and is **not used until you click Use this version**, so the version that works stays one click away. Switching is refused while a migration runs, so one job never mixes two versions. Uploading files identical to an existing version adds nothing. A kit version that lacks a script uses the bundled one. The bundled version cannot be removed, and the version in use cannot be removed until another is picked. Every job records the kit and driver versions it ran with: in its log, and in the Precheck Kit and Windows Drivers columns of the CSV report.

Versions are stored in `/var/lib/vme-migrator/kit-versions/` and survive app updates. Files placed by hand in `/var/lib/vme-migrator/precheck-kit/` (the 0.5 method) still count as part of the bundled version.

The legacy `VMM_PRECHECK_CMD` hook still works (VM details as JSON on stdin, one line `{"status":"pass"|"warn"|"fail","detail":"..."}` on stdout). When set, it replaces the kit.

## VirtIO drivers for Windows (virt-v2v)

An option in Review and run (stage 3, Disk and drivers), **on by default** for Windows VMs. After conversion and before upload, the qcow2 is prepared so Windows boots from the VirtIO controller on VME. Only the qcow2 copy changes; the VMDK and the source VM are not touched.

Two steps, in order:

1. **`virt-v2v-in-place`** (libguestfs project, also used by Red Hat MTV for VMware to KVM migrations):
   - installs the `viostor` boot driver with its own driver package (`guestor.inf_tmp`) mapped directly to the VirtIO block PCI IDs (`DEV_1001`, `DEV_1042`), and replaces `viostor.sys` with the build for that Windows version;
   - copies all virtio-win drivers to `C:\Windows\Drivers\VirtIO`;
   - installs first-boot scripts (through `rhsrvany.exe`): `pnputil` for the other drivers, a PnP wait, and the qemu-guest-agent install. Windows may restart a few times on its first boot in VME.
2. **Registry alignment** (`server/scripts/vme-winfix.py`): virt-v2v sets `Start=0` but leaves `StartOverride` in place. Windows obeys `StartOverride`, so a VM that booted on VMware after the drivers were installed still stops with `INACCESSIBLE_BOOT_DEVICE`. This step removes `StartOverride` and sets `vioscsi`/`viostor` to boot-start in every ControlSet (the original hive is copied to `SYSTEM.vmm-bak`), then reads the hive back from disk. If `viostor` is still not boot-start, the job stops before upload.

**Driver source**, searched in order:

- `VMM_VIRTIO_WIN` (folder or ISO), when set in `/etc/vme-migrator.env`;
- the official ISO at `/usr/share/virtio-win/virtio-win.iso`, or the folder `/usr/share/virtio-win`;
- **`virtio-win-guest-tools.exe` from the precheck kit** (default). The tool extracts the driver and qemu-ga MSIs from that bundle into `/var/lib/vme-migrator/virtio-win/<hash>/` with an ISO-like layout (`viostor/2k19/amd64/...`), so the driver version injected into the disk matches the one the kit installs in the source VM. Replace the exe in the kit folder to use another version; the tree is rebuilt automatically.

Worker requirements (installed by `install.sh`): `virt-v2v`, `rhsrvany`, `python3-guestfs`, `msitools`, `cabextract`, and a kernel in `/boot` for the libguestfs appliance. Without KVM on the worker, the appliance runs emulated, at roughly 2 to 5 minutes per VM. Status shows on the Worker page, row "VirtIO drivers for Windows". When not ready, Windows jobs stop at preflight (before the source VM is shut down); a dry run only logs it.

Limits inherited from virt-v2v: Windows shut down with Fast Startup or hibernation, system disks on Dynamic Disks, and BitLocker without a key cannot be processed. Group Policy or antivirus that blocks driver installation can make the first-boot scripts fail.

## Multi-disk VMs

A VME virtual image fills only the root disk of an instance, so data disks take a second path:

1. Every source disk is read and converted to qcow2 with the job's transfer method, one disk at a time. A HotAdd disk is detached as soon as it is converted.
2. Disk 1 is uploaded as the virtual image. The instance is created with one extra volume per data disk, sized like the source disk rounded up to whole GB, on the same datastore (`volumes[]` with `rootVolume: false`, marked VERIFY in `server/src/vme.ts`).
3. VME starts every new instance once. The job stops it right away through VME; if VME has not stopped it after 5 minutes (a guest stuck at boot can ignore ACPI), the domain is powered off with `virsh destroy` on the node.
4. Over SSH on the node that runs the instance (the libvirt domain carries the instance name), the job reads `virsh dumpxml`, gets each volume's size with `qemu-img info`, and pairs volumes with source disks: root first, data volumes in the `disk-<n>` order of their file names (`/mnt/<datastore-uuid>/<instance>/hvm_<id>-disk-<n>-<hash>`). Each volume must be at least as large as its source disk and at most 2 GiB larger. If the count or a size does not fit, **nothing is written** and the job stops with the instance stopped.
5. Each data disk is written with `qemu-img convert -n` into the existing volume (qcow2 or raw, as found), followed by `qemu-img check`. The worker exports the converted disk read-only with `qemu-nbd` on 127.0.0.1; the node reads it through a reverse SSH tunnel, so only port 22 is needed and nothing is copied to the node first.
6. The instance is started again, unless **Stop it** was chosen.

Inside the guest:

- **Linux**: disk names change (sdb becomes vdb). With the multi-disk check on (Review and run, stage 3), the kit's `vme-disks-linux.sh --phase=before` runs during precheck: it records the layout in `/var/lib/vme-precheck/disk-layout.txt` and, with automatic fixes on, switches fstab to `UUID=`. `nofail` is never applied automatically: with a missing disk, a database could start on an empty folder.
- **Windows**: the default SAN policy can bring data disks up Offline. `vme-disks-windows.ps1 -Phase before` sets OnlineAll and records drive letters in `C:\ProgramData\vme-precheck\disk-layout.json`; the job also sets `SanPolicy = 1` offline in the converted system disk's registry (`vme-winfix.py --san-online`).
- After the job, run **Toolkit, Multi-disk check, After migration** against the new instance: it compares disks with the layout record, brings disks online, restores drive letters, activates LVM and mounts filesystems.

If the job stops in this step, the instance exists in VME (stopped, with empty or partly written data volumes) and the source VM is still off. Fix the cause and click **Retry host step** on the job: it repeats only this step and reuses that instance, as long as the converted data disks are still in the work folder (a temporary vdisk is deleted when a job fails, so with one, delete the instance and run the migration again). **Retry** starts the whole job again and creates a second instance. Or power the source VM back on to roll back.

The domain is looked up by the instance name. If no domain has exactly that name, one whose name differs only in case, spaces or punctuation is used, and the log says so. If none is found, the error lists the nodes checked and similar names.

## SLES 11

The SLES 11 kernel (2.6.27) has no `virtio_scsi`; on VME it boots from SATA (`ahci`) with an e1000 NIC. The precheck runs the kit's SLES 11 script for the guest side (device.map, menu.lst, fstab, `INITRD_MODULES`, `mkinitrd`, `ifcfg-eth0`).

With **Switch SLES 11 instances to SATA disks and an e1000 NIC** on (default for SLES 11 VMs), the job stops the new instance and edits its libvirt definition on the node: every VirtIO or SCSI disk moves to SATA (VirtIO `vdX` targets get free `sdX` names; a SATA CD-ROM keeps its own), the NIC model becomes e1000, its `queues` driver line and PCI address go. The original definition is saved once to `~/vm-xml/<instance>.xml.bak` on the node, the same file the kit's convert script uses, so the kit's `--rollback` (Toolkit, SLES 11 convert, Roll back) restores it. The result is read back: every disk must be SATA.

## Older Linux

A Linux guest that lived on VMware for years carries VMware-only settings. On VME they show up as a login prompt where the desktop should be (`(EE) No devices detected`, `no screens found`, GDM gives up), or an interface named `eth4` that the IP settings do not cover. `precheck-kit/vme-linux-legacy.sh` (added by this tool, not part of the original kit) checks and fixes four of them:

| Item | Before (on VMware) | After (on VME) | Key |
|---|---|---|---|
| `xorg.conf` (or `xorg.conf.d`) loads `vmware`, `vmwlegacy` or `vmmouse` | covered by the first-boot step | writes a config with `vesa` (`cirrus` on a Cirrus card); VME's QXL card works with vesa | `firstboot` / `xorg` |
| VMware Tools starts at boot and can put its `xorg.conf` back | covered by the first-boot step | stopped from starting at boot (`chkconfig off`, `systemctl disable`, `update-rc.d disable`); not uninstalled | `firstboot` / `vmtools` |
| `70-persistent-net.rules` pins the VMware MAC to `eth0` | NIC entries cleared, so udev names the VME NIC `eth0` | old entries dropped, current NICs renumbered from `eth0` (next reboot) | `netrules` |
| RHEL-family `ifcfg` with the VMware `HWADDR` (interface stays down) | `HWADDR=` commented out | same, for a MAC that is gone | `hwaddr` |

The X driver and VMware Tools are still in use while the VM runs on VMware, so the before phase does not touch them. `firstboot` installs a one-time boot step (a SysV init script with `X-Start-Before: xdm`, or a systemd unit `Before=display-manager.service`) that checks the DMI vendor: on VMware it does nothing; on the first boot elsewhere it applies `xorg` and `vmtools`, logs to `/var/lib/vme-precheck/firstboot.log`, and removes itself. Every changed file is copied to `/var/lib/vme-precheck/backup` first. The after phase also lists NICs that have no network config (skipped when netplan, NetworkManager or systemd-networkd manage the network).

In a migration job, **Prepare older Linux for VME** (Review and run, stage 1, on by default for Linux VMs) runs the before phase after the precheck and applies its fixes even with the precheck's auto-fix off, since none of them changes how the VM runs on VMware. A dry run only lists them. On a newer Linux the script finds nothing and reports OK.

By hand: `sudo bash vme-linux-legacy.sh --phase=before --check` (or `--yes`, or `--fix=firstboot,netrules`), and `--phase=after` on VME.

## Toolkit

A menu for the kit scripts outside a migration job: VMs moved by Veeam, Zerto or VME's migration plan, or an instance checked after a job. Each run starts with a check; fixes run only after you tick them and confirm. Runs and their full output stay on the page until the server restarts. A finished run can be removed with its **Remove** button, and **Remove N finished** clears the finished runs of the open tab (after a confirmation); a run in progress cannot be removed.

| Tab | Runs | Reaches the VM through |
|---|---|---|
| Multi-disk check, Before | `vme-disks-*` phase before, in the source VM | VMware Tools Guest Operations, with a guest account, or by address (SSH or WinRM) when the Tools do not run |
| Multi-disk check, After | `vme-disks-*` phase after, in the VM on VME | SSH port 22 (Linux, root or sudo) or WinRM port 5985 (Windows, built-in Administrator, needs `python3-winrm` on the worker) |
| Older Linux, Before / After | `vme-linux-legacy.sh`, Linux only | VMware Tools or SSH (before), SSH (after) |
| Precheck by address | the VirtIO precheck, check only, in a source VM whose VMware Tools do not run | SSH 22 or WinRM 5985; fixes are applied by a job through VMware Tools |
| SLES 11 convert | `hvm-sles11-rhellold-convert.sh` preview, apply, roll back | SSH to the HVM node |
| VME agents | agent check and install, any VM on VME | WinRM 5985 or SSH 22 from the worker; the VM reaches the Manager on 443 |

The kit's convert script changes **SCSI** disks only, which is what a Veeam restore creates. For an instance VME created (VirtIO disks), tick **Also switch VirtIO disks**: the same switch as the job runs, with the same backup file.

SSH host keys (HVM nodes and Linux guests) are pinned on first use. A changed key is refused until it is removed (HVM host dialog, or the button on the failed run).

## VME agent

VME Manager installs its agent from the Manager and often fails without a reason (WinRMAuthorizationError in the lab,
also on Linux). Nodelift installs it from the worker instead.

- **In a job** (wizard, Instance step, VME agent): *Install from the worker* (default for new jobs), *Prepare the
  script only*, or *Off*. The step runs after the host step, waits up to 15 min for WinRM or SSH, and never fails the
  job: a problem ends as a warning with the reason, and the job page offers **Download agent script**. When the worker
  cannot reach the VM at all, VME Manager is asked to install it from its side. Skipped when the instance is left off.
- **Toolkit, VME agents**: every VM VME manages, with its OS, IP (editable, needed when VME knows none) and agent
  state. Tick VMs, pick a Windows and a Linux account, then **Check only** or **Install**. Up to five run at once.

Each run: read the server from the VME API (OS, IP, apiKey), reach WinRM or SSH, sign in, check inside the VM (TLS 1.2
for .NET on Windows, curl or wget on Linux, DNS and port 443 to the Appliance URL, QEMU Guest Agent), save the guest
login on the server record, install (Windows: `MorpheusAgentSetup-4_5.msi` from the Manager with msiexec, like VME's own
script; Linux: the Manager's `agentInstall` script), then wait until VME shows the agent. The apiKey never appears in
logs or run output. The downloaded script holds it: delete the script after use.

VERIFY in the lab (`server/src/vme.ts`, `server/scripts/vme-agent-install.sh`): `PUT /api/servers/:id` accepting
`sshHost`, `PUT /api/servers/:id/install-agent`, `/api/appliance-settings`, the HVM filter of `/api/servers` (provisionTypeCode kvm), the
Linux `agentInstall` URL and the agent process name, and the MSI file name on other VME versions (`VMM_AGENT_MSI`).

## qcow2 compression

Per job in the Transfer step, **off** by default.

- **Off**: the fastest conversion, the largest file.
- **zlib**: a smaller file, much slower conversion (single-threaded). The upload to VME is faster when the link to VME is slow.
- **zstd**: faster than zlib with a similar ratio. Needs qemu-img 5.1+ (Ubuntu 22.04/24.04 have it). The Worker page shows whether it is supported; preflight refuses zstd jobs when it is not.

Compressed images are read normally by HVM. New writes on the instance disk are not compressed.

## Instance names

Review and run, stage 4. Each VM's instance is named **prefix + name + suffix**. The name is the VM name, or the one typed in the VM's row.

- Only letters, digits and `-`. No spaces, no `_`, no other symbols, and no `-` at either end; at most 63 characters.
- A VM name is cleaned automatically: every space, `_` or symbol becomes `-` (`HA-SUSE11-TEST- NMT_Test` becomes `HA-SUSE11-TEST-NMT-Test`). A typed prefix, suffix or name is not cleaned: a wrong character is shown in red and blocks the run.
- Two VMs that would end up with the same name are refused.

VME keeps the name as given and uses it as the libvirt domain name on the node, so a clean name keeps `virsh` and the kit scripts simple.

## After the instance is created

**Leave it on** (default) or **Stop it**. HVM always starts an instance during provisioning; with Stop it, the tool stops it through the API once it reports `running`. The guest still boots once. Use it when the instance needs checking before use, or to wait for a cutover window, not to prevent the first boot.

## Migration leftovers

Storage, **Migration leftovers** shows:

- **Job folders** in the work folder (failed or cancelled job folders are kept for troubleshooting). Delete them one by one or with **Delete all failed or cancelled**. Folders of running or successful jobs are not touched.
- **Virtual images in VME** created by this tool (named `<vm>-mig-<job id>`). Images with other names cannot be deleted from here, and images of a job that is still running are refused.

Test in a lab before deleting production images: delete one image, then power its instance off and on from VME. If VME uses the image as the base of the instance disk (linked clone), the instance can break once the image is gone.

## Static IP addresses

**Keep static IP** (stage 3, on by default) reads the addresses VMware Tools reports for each NIC before shutdown: IPv4 address and prefix, gateway, DNS servers and suffix. VMware Tools must be running. During conversion the disk is changed offline:

- **Linux**: `HWADDR`/`MACADDR` lines in ifcfg, `mac-address` in NetworkManager profiles and `macaddress` matches in netplan are removed, old udev persistent-net rules go, and for a single NIC a systemd `.link` file keeps the old interface name (`eth0`, `ens192`) on the new MAC. When no config file exists for the interface, one is written from the captured values. Every changed file keeps a `.nodelift-bak` copy.
- **Windows**: the old adapter's address is released in the registry (so the new adapter can take it without the "already assigned" warning), and a one-time service (`NodeliftFirstboot`, rhsrvany) runs a PowerShell 2 compatible script on first boot that sets the address, gateway and DNS on the new adapter. It removes itself once every adapter is set; when an adapter is missing on that boot (legacy mode switches the NIC to e1000 after the first boot), it tries again on the next boots, up to five. The log is `C:\Windows\Temp\nodelift-network.log`.

DHCP NICs are left alone. After provisioning, the job compares the network of each instance NIC (as VME reports it) with the one chosen in the wizard. On a mismatch the instance is stopped at once, so the guest does not take a DHCP address on the wrong VLAN; set the network in VME Manager and click **Resume**. When the new instance comes up on the same network as the source, power the source on only after the source VM's NICs are disconnected or its IP is changed; **Power on source** asks for that.

## Limits of this version

- **Multi-disk VMs need an HVM host.** The data disks are written through SSH to the VME node. Untested against a real VME build: the data volumes in the provisioning payload (`volumes[]`), and the volume file naming the pairing relies on (taken from a real `virsh dumpxml`; when a name has no `disk-<n>`, the target order is used). Try one multi-disk VM in a lab first and check the payload with View payload.
- **The first boot of a multi-disk or SLES 11 instance happens before the host step.** VME always starts a new instance; it runs briefly with empty data disks (or on VirtIO, for SLES 11) until the job stops it.
- **VMs with snapshots are blocked.** Delete or consolidate them in vCenter first.
- **VMFS/NFS datastores** (`VMFS`/`FLAT` extents) for Stream and Export. vSAN and vVol cannot be pulled through `/folder`; HotAdd can read them as long as the worker host sees the datastore (untested).
- **Cold only.** Downtime = shutdown + transfer + convert + upload + boot. A warm mode (snapshot + CBT) needs VDDK and does not exist yet.
- The MAC address changes (HVM cannot set a custom MAC at provisioning). **Keep static IP** carries the addresses over (see [Static IP addresses](#static-ip-addresses)); with more than one NIC on Linux, check the interface names after boot. The Windows first-boot step is untested on real guests so far.
- **Windows Server 2008 R2 and older** run on SATA and e1000 (legacy mode, no VirtIO). The kit precheck needs PowerShell 3 and is skipped for them; VirtIO drivers can be installed later by hand. Legacy mode can be forced on or off per job (stage 3).
- **Shared disks** (multi-writer, SCSI bus sharing) and **cluster nodes** (Pacemaker, Corosync, SBD, fence_vmware) are blocked. Migrate a cluster by rebuilding it on VME, not one node at a time.
- **Domain controllers** need Keep static IP. Migrate one DC at a time, check replication (`repadmin /replsummary`) before the next, and never power the old copy on after the new one is up.
- **Older Linux**: `vme-linux-legacy.sh` was tested on built file trees (SLES 11 SysV, RHEL 6 SysV, RHEL 7 systemd) with stubbed `chkconfig`/`systemctl`, not yet on real guests. On Ubuntu releases where GDM is an upstart job, the first-boot step can race the display manager on that one boot; restart the display or reboot once.
- VirtIO drivers must be in the guest before migration, and for Windows the storage driver (`viostor`/`vioscsi`) must be boot-start (`Start = 0` in the registry). The precheck checks this, auto-fix can install it while the VM is still on VMware, and the virt-v2v step completes it on the converted disk.
- Precheck needs the VM powered on. Power on a VM that is off, or use Warn only or Skip.

## Report

Jobs page, **Download CSV report**: a list of VMs (OS, sizing, source IP and network, target instance, status, duration). The columns follow the "migrated VM list" table of the project documentation.

## Fonts and licenses

The UI uses Switzer (Indian Type Foundry, ITF Free Font License) and IBM Plex Mono (IBM, SIL Open Font License 1.1), self-hosted. See `licenses/README.txt`; the Switzer licence still has to be checked for bundling in the appliance.

## Least-privilege accounts (verify in lab)

The tool does not need administrator accounts. These lists are a starting point and still have to be checked in a lab; missing privileges show up as a clear error in the job log.

vCenter role, assigned on the source VMs (or their folder) and on the worker VM:

- Virtual machine: Interaction: Power off, Power on, Connect devices (NIC disconnect for domain controllers); Guest operations: Program execution, Modification, Queries (precheck); Configuration: Add existing disk, Remove disk, Add new disk, Change settings (HotAdd and temp disk, on the worker); Provisioning: Allow disk access, Allow read-only disk access.
- Datastore: Browse datastore, Low level file operations (Stream, Export, temp disk), Allocate space (temp disk).
- System: View, Read (inventory).

VME: a user whose role allows reading clouds, groups, networks, plans and datastores, creating and deleting virtual images, and creating, starting and stopping instances in the target group. The HVM host step uses an SSH account with `sudo` for `virsh`, `qemu-img` and `qemu-nbd`.

## Code layout

```
server/src/
  index.ts      HTTP API, login, socket.io
  engine.ts     queue, transfer plan, job steps, disk detach
  source.ts     source interface, /folder download, ESXi source
  vcenter.ts    vSphere REST client (vCenter inventory)
  vim.ts        vim25 SOAP client (ESXi, HotAdd, temporary vdisk, Guest Operations)
  worker.ts     worker UUID detection, Linux disks, tool checks
  vme.ts        Morpheus API client, payload builders
  convert.ts    qemu-img and VMDK descriptor parser
  precheck.ts   precheck kit through Guest Operations, legacy hook, OS warnings
  v2v.ts        virt-v2v-in-place and the virtio-win driver source (scripts/virtio-tree.py)
  winfix.ts     Windows boot registry alignment (scripts/vme-winfix.py)
  netfix.ts     static IP carry-over and Windows legacy drivers (scripts/vme-guestnet.py)
  update.ts     signed update bundles: verify, status, history, backups (update-cli.ts for scripts)
  imports.ts    import library: OVA/OVF/VMDK files (tar index, OVF parse), resumable uploads, read-only shares
  ssh.ts        SSH sessions: pinned host keys, sudo, script runs with nohup, reverse port forwarding
  hvm.ts        HVM node: domains, volumes, data disk writes (qemu-nbd + tunnel), SATA/e1000 switch, volume copies
  vmesource.ts  a saved VME Manager read as a source: instances from the API, disks from the HVM node
  toolkit.ts    Toolkit runs: vme-disks before/after, precheck by address, SLES 11 convert, VME agents
  agent.ts      VME agent check and install from the worker (scripts/vme-agent-*.ps1/.sh)
  winrm.ts      WinRM runs through scripts/winrm-run.py
  store.ts      JSON state and credential encryption (sources, VME Managers, guest accounts, test results)
  settingsfile.ts  the settings file: export and import, encrypted with a password (scrypt, AES-256-GCM)
  guard.ts      login limit key (IPv6 by /64) and the Origin check on requests that change something
  mock.ts       simulated data and transfers
  report.ts     CSV export
precheck-kit/   precheck scripts and the VirtIO installer uploaded to guests
web/src/        React UI: pages/ (Overview, Inventory, New migration, Jobs, Import files, Toolkit, Connections, Storage, Worker, System),
                jobs.tsx (job status and the choices after a failure, shared by Overview and Jobs), help.tsx (Guide)
scripts/        package.sh (release package), build-update.sh, sign-update.mjs, release-key.mjs, apply-update.sh
release-keys/   public keys trusted to sign update bundles
.github/workflows/appliance.yml  builds the OVA and qcow2 when a release is published
licenses/       font licenses
```
