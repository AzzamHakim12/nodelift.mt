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

## Updates (0.9.1)

- **Bundle format:** a tar with `nodelift-update/manifest.json`, `manifest.sig` and `payload.tar.gz` (the built app,
  pruned to production dependencies, no sources). Ed25519 signs the manifest bytes; the manifest holds the payload's
  SHA-256, so one signature covers everything. Node's own crypto verifies, no extra dependency.
- **Trust:** `.pub` files in `release-keys/` (shipped) and `/etc/vme-migrator/release-keys/` (per machine). No key, no
  update. The private key stays on Azzam's machine; sessions build unsigned bundles only.
- **Node major must match** (22): the payload carries native modules built for it.
- **apply-update.sh** does the work for every route (web, console, install.sh). The web service starts it with
  `systemd-run` from a copy in the update folder, so it survives the service restart and the folder swap. It verifies
  again, backs up the full app (with node_modules, since the appliance cannot rebuild), stops, `rsync --delete`, starts,
  and waits up to 90 s for `/api/session` to report the new version; otherwise it restores the backup. Backups are
  pruned to three only after success, so a rollback never deletes the backup it restores.
- **Password again** for install, restore and credential removal; three wrong answers in 10 minutes lock for 5 minutes.
  The lock is in memory (a restart clears it), which is acceptable because restarting needs root.
- **install.sh fix:** with `set -euo pipefail`, a `grep -v` that matched nothing ended the script silently after the
  service was stopped. Pipelines that can legitimately match nothing are wrapped (`{ grep ... || true; }`), and an ERR
  trap now prints the line and how to start the service.
- **Network check after provisioning:** compares VME's `interfaces[].network.id` with the wizard's mapping (as a set).
  Mismatch: stop the instance, fail the step, Resume starts it and checks again. VME not listing interfaces: logged as
  not checked, never a guess.
- **Windows first boot:** the service deletes itself only when every adapter got its address (EnableStatic 0 or 1),
  otherwise it counts attempts in `attempts.txt` and gives up after five boots.
- **Speeds in Mb/s** (decimal bits) everywhere, to compare with link speeds and iperf3; sizes stay in bytes.

## VME agent (0.9.2)

- **Pushed from the worker, not from the Manager.** VME's own Install Agent connects from the Manager and failed in the
  lab without a reason (WinRMAuthorizationError, also on Linux). The worker already reaches guests over WinRM and SSH
  (Toolkit), so it signs in, checks from inside the VM and installs; each stage reports what it found.
- **Same install as VME's script:** Windows downloads `MorpheusAgentSetup-4_5.msi` from the Appliance URL and runs
  msiexec with apiKey, host, `.\LocalSystem`, vmMode, verifySsl false; Linux runs the Manager's `agentInstall` script.
  Templates in `server/scripts/vme-agent-*`, filled per server; the file is removed from the VM after the run.
- **apiKey:** read from `GET /api/servers/:id`, kept in memory for the run, replaced by `***` in every output line, and
  never sent to the browser in lists. Only the Download agent script response carries it (the user needs it there).
- **Job step never fails the job:** the migration is done by then. A problem is a warning with the reason and the script.
  Only when the worker cannot reach the VM at all is VME Manager asked (`install-agent`), since it may sit on another
  network. Skipped when the instance is left off. Missing option on older jobs means off; new jobs default to install.
- **Five installs at once** in the Toolkit: enough for a batch, light on the worker and the Manager.
- **Network check source:** VME 9.0.1 lists interfaces on the server, not the instance, so `getInstance` falls back to
  the server (through the instance's container).
- **Estimate by used data:** the hard test (1 TB disk, about 600 GB used, about 3 h on 1 Gb) showed disk size overstates
  the time; learned speed and estimate both use committed space when vCenter reports it.
- **Not done in 0.9.2** (moved to 0.9.3 to keep the batch shippable): precheck over WinRM/SSH, the no-license VMware
  mode, the SSH-from-ESXi read method, QEMU Guest Agent for Linux at convert.
- **Release key:** the first key pair is void because its private key was sent in a chat; `hfzhakim-2026` (fingerprint
  2b6b9fc2aeb070ff) replaces it. Only the .pub is in the repo.
- **0.9.3, which VMs are listed:** `computeServerType.provisionTypeCode` "kvm" (RA-Win2025: code `morpheusWindowsVm`,
  "KVM Windows Instance", parent `hvm01`). VMware cloud VMs and ESXi hosts that VME also returns are left out. Without
  a provision type, the code must start with morpheus, kvm or mvm. The list pages through `/api/servers` until a page
  is empty or `meta.total` is reached, since VME may cap `max`.
- **0.9.3, key name:** release keys are named after the product and year (`nodelift-2026.pub`), one key per year,
  replaced early only when it leaks. Not one key per version: an appliance accepts only keys it already has, so each new
  key would have to ship one release earlier, and a skipped release would block updates. The key is the same as
  `hfzhakim-2026`; keys are matched by content, so the old file name in `/etc/vme-migrator/release-keys/` is listed once
  and can be removed.
- **0.9.4, MD4 for NTLM:** Ubuntu 24.04 ships python3-winrm 0.4.3 with ntlm-auth 1.5.0, which calls
  `hashlib.new('md4')`; OpenSSL 3 refuses it. Enabling OpenSSL's legacy provider would change the whole appliance, so
  `winrm-run.py` carries a pure-Python MD4 (RFC 1320 vectors in `npm test`) and patches `hashlib.new` for 'md4' only,
  only inside that helper process, and only when OpenSSL has no MD4. Azzam's Go precheck app never had the problem: Go
  brings its own MD4.
- **0.9.4, cache:** `index.html` is sent with `no-cache`; hashed assets keep normal caching. The web build carries its
  version (`__APP_VERSION__`); when `/api/status` reports another one, a notice offers a reload.
- **Tests:** `npm test` builds the server and runs `server/test/*.test.mjs` with node:test against the built files. No
  test framework dependency.
- **0.9.5, script templates:** placeholders are replaced as whole lines (`$p = __PORT__`), each must occur exactly once,
  and any `__NAME__` left afterwards stops the run (`fillTemplate` in `agent.ts`). Comments never name a placeholder.
  The 0.9.4 bug (first match in a comment) cannot come back silently: `npm test` fills every template and fails on
  leftovers.
- **0.9.5/0.9.6, reinstall:** an existing agent is removed first, by its MSI uninstall entry in the registry only.
  `Win32_Product` (which VME's own script uses) is avoided: reading it makes Windows re-check, and possibly repair, every
  MSI product on the VM. No entry, or the service still there after 30 s: the install stops. `msiexec /i` over an
  existing product would only repair it and keep the old apiKey.
- **0.9.6, WinRM command length:** pywinrm sends each PowerShell command as UTF-16 base64, about 2.7 times its length;
  Windows refuses command lines over 8191 characters. Uploads go in 2000-character pieces (about 5600 on the line) and
  `winrm-run.py` refuses any command that would exceed 8000. `npm test` measures this with the real pywinrm encoding.
- **What the tests cannot cover:** PowerShell does not run in the build session, so the Windows scripts are tested by
  their filled text only. Their first real run is Check only in the lab; it changes nothing in the VM.

## 0.9.7

- **SLES 11 detection:** `guestFullName` (VMware Tools) decides when it names a SUSE release; the configured `guestId`
  only when Tools gave nothing. vCenter types are often left at an older release after an in-place upgrade.
- **ISO eject:** after power-off. With the VM off no guest can lock the tray, so vSphere asks nothing. Any question that
  still comes is answered (Yes, else the default choice) and the eject failure is logged: a paused source VM is worse
  than an ISO left in a drive that is not migrated anyway.
- **btrfs roots:** libguestfs lists snapper snapshots (`/.snapshots/N/snapshot`) as roots; they are dropped before the
  "one operating system" check. Two real systems on one disk still stop the network step.
- **Agent step:** `justStarted` lets the job's agent run continue when VME's power state still says off right after the
  host step started the instance; the WinRM/SSH port check and login decide. The Toolkit keeps the strict check.
- **QEMU Guest Agent for Linux at convert:** skipped. Offline installation needs the package and its dependencies for
  each distribution and release; virt-v2v also takes them from the guest's repositories.

## 0.9.8

- **Guest addresses:** one check (`server/src/guestip.ts`) for every address the worker may connect to for a guest:
  no 0.x, 127.x, 169.254.x, 224.x and above, `::`, `::1`, fe80::, ff00::, `localhost`, and none of the worker's own
  interface addresses. VME data is filtered where it is read (`toServer`, instance connection info), so the Toolkit never
  shows 0.0.0.0; the job logs which addresses it skipped and why. A typed host name is still allowed (not resolved).
- **VME API errors while waiting:** an exception from `getInstance` is never a status. It is retried every 10 s, logged
  once (info), warned after 5 min, and fails the step only after the stall limit (Worker page, Job limits) with a message
  about reaching VME Manager. Only a status string returned by VME can fail provisioning.
- **Features moved to 0.9.9:** none could be proven here, and each would ship untested (see ROADMAP).

## 0.9.9

- **Kit advice lines:** the kit prints its advice as indented lines under a WARN or FAIL. They are kept with the finding
  (up to 12, entries starting with two spaces in `lines`) and logged as info right after it; lines under OK and the
  summary are dropped. The Toolkit shows them under the finding in the mono face, since they hold commands.
- **Precheck over the network:** only when VMware Tools reports it cannot run Guest Operations (`ToolsNotReady`), and only
  the check. The fixes stay on the VMware Tools path: the Windows ones need the 30 MB guest tools installer in the VM,
  and a fix the job cannot verify the same way is worse than a listed one. The address is the first usable IPv4 vCenter
  reports; without one the job says so instead of guessing.
- **qcow2 appliance:** same image as the OVA, converted from the same raw disk (compressed). First boot already falls
  back to DHCP without OVF properties, and open-vm-tools does nothing off VMware, so the image needs no second variant.
  On VME the worker loses HotAdd and the temporary vdisk; Stream, Export and NFS mount cover the read.

## 0.9.10

- **HTTPS opt-in on upgrade:** new installs and the appliance get `VMM_TLS=1`; an upgrade never changes the address
  people use (a closed port 443 or a firewall would lock them out). The HTTP port keeps answering 127.0.0.1, because
  install.sh and `apply-update.sh` check the service there. When 443 cannot be bound, the app falls back to plain HTTP
  instead of not starting.
- **Own certificate in the data folder** (`data/tls`, key 0600), next to the credential key. Our self-signed one is
  renewed at start when the worker's addresses changed; an installed one is never touched.
- **Pinning (TOFU) instead of strict checks:** labs use self-signed vCenter, ESXi and VME certificates, so strict
  checking would break them. The first certificate per host and port is kept; a different one is refused until
  trusted in Connections. nbdkit cannot pin, so the worker checks the pin itself just before nbdkit connects.
  The agent install scripts inside guests still use `curl -k` / an accept-all callback, as VME's own scripts do.
- **Login limit in memory:** a restart clears it; that is acceptable for one admin account behind a password.
- **BIOS boot without grub-pc:** only `grub-pc-bin` is installed and the core image is written once at build time with
  `grub-bios-setup`, so no package update rewrites the MBR; the BIOS GRUB reads the same fixed `grub.cfg` as EFI.
- **CSP allows inline styles** (React style attributes) and nothing from other origins.

## 0.9.11

- **No TLS session reuse on pinned connections:** a resumed TLS 1.2 or 1.3 session brings no certificate, so the pin
  cannot be checked on it. A full handshake per connection costs a few milliseconds and keeps the check on every one.
  The pinning tests now open several connections in a row to the same host.
- **Two cookie names:** `__Host-vmm_session` over HTTPS, `vmm_session` over HTTP, both accepted. One name for both made
  the browser drop the HTTP cookie while a Secure one existed. HSTS is gone because HTTPS can be switched off.
- **Mount roots:** /mnt, /media, /srv and the work folder; everything else is refused after resolving symlinks, and
  `nosuid,nodev` is always added. A lab setup with a share elsewhere has to move it (the error says where).
- **Secrets follow the host:** an empty password or token on an edited connection keeps the saved one only when the
  host (and port, for HVM hosts) or the Manager URL is unchanged.


## 0.9.12

- **Settings file, not a copy of state.json:** the worker's `master.key` never leaves it. The file is the decrypted
  settings sealed with a password the user picks (scrypt N=2^15, AES-256-GCM with the format name as associated data).
  The reader refuses scrypt costs above N=2^17, so a crafted file cannot tie up the worker. Import replaces rather than
  merges (one clear result), runs the same checks as the forms (host names, mount roots), clears the detected worker VM
  per source (a new worker is another VM), and is refused while jobs run or disks are attached.
- **What stays on the worker:** jobs, the work folder and its mount, kit versions, the web certificate and the admin
  password. They belong to the machine, not to the project.
- **nbdkit through a loopback proxy:** nbdkit-curl has no certificate pinning (only `cainfo`, which also checks the
  name and fails on IP addresses). The worker runs an HTTP proxy on 127.0.0.1 for the job's host; its upstream
  connections use the same pinned connector as every other call. The earlier separate check stays, for a clear error.
- **Agent scripts check the Manager certificate:** the worker reads it at the Appliance URL (pinned or CA-checked) and
  puts its SHA-1 (Windows callback) and public key hash (`curl --pinnedpubkey`) into the script. Old curl (before
  7.44) and an unreachable Manager fall back to the unchecked download with a line saying so. The agent itself keeps
  VME's `verifySsl=false`; that is VME's own setting.
- **Origin check:** a request with an Origin header must name the host it was sent to; `Sec-Fetch-Site` other than
  same-origin or none is refused. No Origin passes (curl, install.sh, the update check). A reverse proxy that rewrites
  `Host` breaks this, which the README says.
- **Login limit:** IPv6 by /64; at most 10,000 tracked addresses (expired first, then oldest). Several admins behind
  one NAT address still share one limit: a correct password during a lockout would reopen guessing.
- **.NET below 4.6 is a warning, not a stop:** the 1603 failure was seen once on 4.5.1 (2012 R2); until the lab confirms
  that 4.8 fixes it, the install still runs and the failure message names the likely fix.
- **Release candidate version:** the candidate is built as plain 0.9.12. The update compare reads `0.9.12-rc1` as
  0.9.12 anyway, and three-part versions were kept on purpose (0.9.11 was handled the same way).

## 0.9.13

- **Import source, read in place:** an OVA is a tar; the disk inside is passed to qemu-img as a byte range of the
  archive (`json:` spec, `raw` driver with offset and size under the `vmdk` driver). No unpack, no second copy; the
  work folder only needs room for the qcow2. Checked byte for byte against an unpacked convert.
- **What a file may point at:** a VMDK descriptor's extents and an OVF's file references must be plain names in the
  same folder; `/dev`, absolute paths and `..` are refused. A file never makes the worker read outside the library.
- **Shares are read-only:** NFS options must include `ro`, SMB is always mounted `ro`. The import never writes to a
  customer's backup share. Uploads go to `<work>/imports`; only uploads can be deleted from the page.
- **Uploads in pieces:** the server holds the offset; a piece at the wrong offset gets 409 with the right one, so a
  reload or a second tab cannot corrupt the file. One piece at a time per upload. The SHA-256 is computed while the
  pieces arrive, or in the background after a restart.
- **Files jobs skip the precheck and the shutdown:** there is no running VM. Windows still gets VirtIO through the
  convert step; Linux needs the modules in its initramfs before the export (Toolkit, Precheck by address on the
  original VM). No static IP is carried over: a file has none to read.
- **Appliance layer in the update, by file list, not by package:** the update copies the files of `appliance/rootfs`
  from the bundle over `/`, file by file (directories keep their owner and mode), after saving the files it replaces
  and the list of files it adds. Rollback restores those and removes the added ones; rolling back also saves the
  current files, so going forward again works. It runs only where `nodelift-console.service` exists (not on a plain
  install). Missing packages from `appliance/packages.txt` are installed only after the new version answers, and a
  failure there does not fail the update (the appliance may have no mirror).
- **The installed script runs the update:** the System page and the console run the `apply-update.sh` of the version
  already installed (it is the trusted one that checks the signature). So the appliance files are first updated by the
  update after 0.9.13. For the hop to 0.9.13, `--appliance-files` applies the installed version's files by hand.
- **Console restart after the script ends:** the console runs the update as its own child; it is restarted by a
  `systemd-run` timer 5 seconds later, and only when its files changed.
- **Appliance images in GitHub Actions, from the release package:** the build uses the tar.gz attached to the release
  (it holds `virtio-win-guest-tools.exe`, which is not in git), so the images match the package byte for byte in the
  app. The session cannot run or push workflows; Azzam pushes it and checks the first run.

## 0.9.14

- **Design direction version 2 (DESIGN.md, Azzam):** brand blue, three status colours, Switzer and IBM Plex Mono. The
  redesign keeps every page, panel and action; it changes looks and layout only. Existing class names were kept where
  possible and restyled, so the pages did not need rewriting; Overview and Jobs were rebuilt.
- **Overview shows only real data:** counts, chips and names come from the jobs and the saved connections. There are
  no stored connection test results, so the "Before the next batch" panel says what is saved, not what passed.
- **Legacy mode trusts the running domain, not the one it changed:** VME may start the instance on another node or
  write its definition again. After the start the job reads the running domain; if its disks are not SATA it switches
  them on that node and starts the domain with virsh. A later start from VME Manager may undo this again, so the log
  says how to repeat it (Toolkit, SLES 11 convert).
- **msahci needs more than Start=0 on Windows before 8:** the controller only gets a boot driver through the
  CriticalDeviceDatabase, so the entries for QEMU's ICH9 AHCI (8086:2922, class 010601) are added when missing.

## 0.10.0

- **Warm before Nutanix** (Azzam, 23 Dec 2026). Release candidate first.
- **No VDDK.** Changed areas come from QueryChangedDiskAreas (vSphere API), the data from the snapshot's disk attached to
  the worker with HotAdd (independent-nonpersistent). So warm needs HotAdd; Stream and Export are refused for it.
- **The instance is created from an empty image, then stopped.** VME starts every new instance once; an empty disk has
  nothing to boot, so that start writes nothing that the syncs would not know about. Every disk, the system disk too,
  is then written into the volumes through the HVM host like the data disks of a cold job.
- **Snapshots live only during a copy.** Each copy takes a snapshot, reads it and removes it; the CBT change id is kept.
  Leftovers named `nodelift-<job id>` are removed before the next copy, at Cancel, when a job fails, and after a restart
  that cut a cutover short.
- **Delta as a sparse qcow2, merged with qemu-img commit on the node.** The worker writes the changed areas into an
  empty qcow2 through qemu-nbd (a small NBD client in the server), the node gets an exact copy of that file next to the
  volume, rebases it onto the volume and commits it. Only qemu-img is needed on the node, as for the data disks.
- **Areas are widened to whole 64 KiB clusters.** A partial write into an unallocated cluster of a qcow2 without backing
  is padded with zeros; committed, those zeros would overwrite real data. Found by the test with real qemu-img.
- **Change ids move only after a copy reached the node.** A failed sync is retried after at most 10 minutes and copies
  the same areas again; merging the same data twice is harmless.
- **The cutover fixes run on an overlay of the worker's system disk copy.** The copy gets every delta too, so at the
  cutover it equals the instance's root volume. virt-v2v, the registry pass and the static IP write into an overlay;
  only that overlay goes to the node. The deltas never undo the fixes.
- **One warm operation at a time** on the worker (syncs and cutovers queue), so a schedule of many VMs cannot overload
  vCenter or the node. A syncing job holds no job slot.
- **A cutover that fails before the shutdown goes back to Syncing**, so a refused shutdown does not throw the copy away.
- **Every sudo command is wrapped in `sh -c`** (lab, 24 Dec 2026): `sudo a && b` ran b as the login user, which broke the
  first sync on a GFS2 datastore. One wrapper in ssh.ts covers every caller.
- **The node is probed before the base copy and before the cutover's shutdown** (create and remove a file next to each
  volume), so a node that cannot take a delta never leaves the source VM off.
- **Cutover downtime counts, VME's status does not** (Azzam: "RTO jangan lama"). After the fixes the domain is started
  through VME, with `virsh start` after 20 s if VME does nothing; the job ends when the domain runs, not when VME's
  status says running.
- **The empty warm instance is powered off with virsh at once**: there is no guest to answer a shutdown.
- **Warm Linux sources are not rebooted after the precheck fixes**; the changed initramfs is synced and used at the
  first boot on VME.

## 0.9.16

- **0.9.16 and 0.9.17 merged into one release** (Azzam, 23 Dec 2026), shipped as a release candidate first: the body of
  POST /api/instances changes for Windows legacy and SLES 11 jobs.
- **SATA and e1000 asked for at creation, virsh kept as the fallback:** the controller type comes from the layout's
  provision type (`controllerTypes` of GET /api/provision-types, the one whose code, category or name says SATA) and the
  NIC type from `networkTypes` of GET /api/options/zoneNetworkOptions (plain e1000 before e1000e: Windows older than 2012
  has no e1000e driver). Each volume gets `controllerMountPoint: "-1:0:<type>:<unit>"` (-1 asks for a new controller),
  each NIC `networkInterfaceTypeId`. Field names from the morpheus-cli provisioning helper, marked VERIFY. Past six
  volumes (SATA has six ports) nothing is sent for the disks. If VME ignores the fields, the running-domain check of
  0.9.14 still switches the domain, so the job cannot get worse than 0.9.15.
- **No stop after the first boot when both were set and there are no data disks:** the first boot is already on SATA, so
  the stop, switch and start only cost time. Data disks still need the stop to be written.
- **Toolkit cards open the tool below, not in a dialog** (DESIGN.md 9.4 asks for a small dialog): VME agents and SLES 11
  convert are table forms that do not fit a small dialog, and the result panel beside the form shows the run live.
- **The wizard summary is on steps 1 to 3 only:** the review step already has a full summary beside it.
- **Fixed reconnect interval of 5 s** (socket.io `randomizationFactor: 0`), so the banner can count down to the real next
  attempt. Screen readers get the interval once, not a number that changes every second.
- **Console theme keys stay `ink` and `paper`** with the labels Dark and Light, so a saved theme and `--theme` keep
  working. The light `ok` green is one shade darker than the web's to keep 4.5:1 on the Light Blue canvas.

## 0.9.15

- **0.9.15 to 0.9.17 merged into one release** (Azzam, 23 Dec 2026). It ships as a release candidate first because it
  connects to more VME Managers and reads volumes from HVM nodes over SSH.
- **Several VME Managers, the first one is the default:** a state or settings file from 0.9.14 has one VME; it gets the
  id `vme`. HVM hosts and jobs without a VME id belong to the first VME. Removing the first VME pins the hosts and jobs
  that relied on the default to it first, so they never move to another Manager silently. A VME with HVM hosts cannot be
  removed until its hosts are removed or moved.
- **A VME Manager is a source without a second set of credentials:** the source id `vme:<id>` uses the saved VME
  connection and its HVM hosts. Instances come from the API (only those on HVM nodes); disks are read on the node that
  runs the domain, while it is shut off, as a byte copy of the volume (`cat` over SSH into the work folder), then
  converted locally. qemu-nbd on the node was not used: it is not certain to be installed and would need another port
  or tunnel. A volume with a backing file is refused rather than flattened on the node.
- **VME source skips the precheck and the driver injection:** the guest already runs on VME with VirtIO. Static IPs are
  not read; Windows gets a warning because a new MAC means a new adapter without the old address.
- **Instance name checked at preflight:** `GET /api/instances?phrase=` and an exact, case-insensitive comparison. A dry
  run warns, a real run stops before the source VM is touched.
- **Legacy mode and SLES 11 need every node reachable:** VME may start the instance on any node, and the bus check runs
  where it runs. A node that does not answer (wrong IP, changed host key) holds the job at preflight. Data-disk-only
  jobs keep going with the nodes that answer.
- **bootstatuspolicy IgnoreAllFailures on legacy Windows:** set offline on every Windows boot loader entry of every BCD
  store found (System Reserved, EFI partition or C:\Boot), with a backup next to it. The first start by VME is on VirtIO
  and fails; without this the next boot opens Startup Repair (lab, 2026-12-23). Tested against a real hivex hive in
  `server/test/bcd_policy_check.py`.
- **SATA controller through the VME API deferred:** VME records the volume on SATA 0:0 after the switch (Reconfigure
  dialog, lab), but the API field names are not known. The job logs VME's device record so the next version can set the
  controller at provisioning instead of switching it afterwards.
- **Test results are kept per connection** (time, passed or failed, message without secrets) and shown on Connections and
  Overview; a failed one counts on the Connections nav item.
- **Inventory hands its selection to New migration with a browser event:** the wizard stays mounted, so a stored value
  read at mount time would be missed.
- **Overview Environment panel (Azzam, 23 Dec 2026):** one cheap call (`/api/health`: disks, worker VM records,
  changed certificates, pending update) plus the saved test results; the VM and instance counts come from the inventory
  calls and are kept for five minutes so the page does not ask vCenter on every visit. Long job lists are cut at six
  (done) and five (queued) with a link to Jobs.
