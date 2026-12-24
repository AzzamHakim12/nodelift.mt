# Changelog

Versions before 0.6.0 were not recorded here. From 0.9.1 each version lists Added, Changed and Fixed.

## 0.10.0

Release candidate first: it snapshots running source VMs and merges changes into instance volumes on the HVM node.
Warm migration was moved ahead of the Nutanix source by Azzam (23 Dec 2026).

### Added
- Warm migration, VMware (vCenter or ESXi) to VME. New migration, Transfer, Migration type: Warm, with "Sync every"
  15 min to 4 hours. The instance is created from an empty image (nothing boots) and stopped. A snapshot of the running
  VM is read with HotAdd and written into the instance's volumes on the HVM node, then removed. Each sync takes a new
  snapshot, reads only the areas Changed Block Tracking reports since the last copy, and merges them into the volumes
  with qemu-img commit. CBT is turned on for the VM when it is off. No VDDK.
- Jobs: status Syncing, a Warm migration panel with last copy, next sync, the copies, "Sync now" and "Cut over now".
  The cutover shuts the VM down, runs a final sync, injects the Windows drivers and the static IP on an overlay of the
  worker's copy of the system disk, merges that into the instance, and starts it. Cancel between syncs keeps the
  source running and removes the job's snapshots and files.
- Guide: Warm migration.

### Changed
- Choosing Warm turns on the precheck with fixes, so the VirtIO drivers go into the running guest. For a warm job a
  Linux source is not rebooted after the fixes.
- A warm dry run checks CBT, HotAdd and the HVM host, and copies nothing.
- A syncing job counts as active: its connections, credentials and job folder cannot be removed, and it cannot be
  deleted or retried until it is cancelled. It holds no job slot.

### Fixed
- Cutover start (lab, 24 Dec 2026): VME's status still said running for the instance powered off with virsh, so its
  start did nothing and the job failed after waiting 2.5 minutes. The start now goes through VME and, if no node runs
  the domain within 20 s, starts it with virsh where it is defined. A warm cutover does not wait for VME's status once
  the domain runs. Cold jobs get the same fallback.
- A warm job's empty instance is powered off with virsh as soon as VME has started it, instead of waiting 5 minutes for
  a shutdown that no guest can answer.
- A failed warm job no longer offers Resume; its message says how to start the instance by hand.
- The duration estimate ignores warm jobs and jobs slower than 1 MB/s (it showed "about 5161183.3 h"), and is not shown
  for a warm job.
- Commands run with sudo on an HVM node now run as root as a whole (`sudo sh -c '...'`). Before, in `a && b` only `a`
  ran as root. The first 0.10.0 RC failed every sync in the lab with "Could not create ... nodelift-delta: Permission
  denied" because qemu-img ran as the login user.
- A warm job checks that the HVM node can create a file next to each volume before the base copy and again before the
  cutover shuts the source down. If it cannot, nothing is copied, or the cutover stops and the job keeps syncing with
  the source VM running.
- HotAdd check: when vCenter returns no host for the worker VM, the message says so and points to Detect, instead of a
  raw SOAP parse error.
- Not released before: a sync that wrote part of a 64 KiB qcow2 cluster would have put zeros over the rest of that
  cluster in the volume. Changed areas are read as whole clusters (found by the new test with real qemu-img).

## 0.9.16

Release candidate first: it changes what is sent to the VME API when an instance is created. 0.9.16 and 0.9.17 of the
plan were merged into this version (Azzam, 23 Dec 2026).

### Added
- Windows legacy mode and SLES 11: the instance is created with a SATA controller and an e1000 NIC through the VME API
  (`controllerMountPoint` on each volume, `networkInterfaceTypeId` on each NIC), so its first boot is already on them
  and Windows does not fall into Startup Repair. The job log names the controller and NIC types VME offered. When VME
  offers neither, or the instance has more than six volumes, the host step switches them with virsh as before.
- New migration: a "This batch" summary beside the form on the first three steps (DESIGN.md 9.2): jobs to create, run
  mode, source, the ticked VMs, target, read method, and what happens to the source VM.
- Disconnected banner: "Reconnecting in N s." with a fixed 5 second retry.

### Changed
- With SATA and e1000 set by VME and no data disks, the instance is no longer stopped after its first boot: the host
  step checks the running domain and switches it only if VME put it back on VirtIO.
- Toolkit: one card per tool (Precheck by address first, in blue) instead of tabs; the runs list shows the target in
  mono.
- Menu: fits a 1280x720 screen without scrolling. Guide moved under System; the footer reads admin and Sign out, then
  Theme.
- Appliance console: the DESIGN.md version 2 colours (black and Deep Navy with the bright blue accent, or Light Blue with
  Vibrant Blue). The themes are named Dark and Light; a theme saved by an older console still loads.

### Fixed
- New migration footer said "terblokir" instead of "blocked".
- The host step no longer prints "Original definition kept at ..." when nothing was changed.

## 0.9.15

Release candidate first: it adds connections to more VME Managers and reads VME instances over SSH. 0.9.15, 0.9.16 and
0.9.17 of the plan were merged into this version (Azzam, 23 Dec 2026).

### Added
- Several VME Managers, each with a name and the HVM hosts of its own cluster. New migration picks the VME Manager the
  instances go to; each job records it. A state or settings file from 0.9.14 keeps its one VME as the first, with its
  HVM hosts and jobs.
- VME as a source (VME to VME, cold): every saved VME Manager is also listed as a source. The instance is stopped
  through VME (powered off on its node after the timeout if allowed), each volume is copied from the HVM node over SSH,
  converted and uploaded to the target VME. No precheck and no driver injection: the guest already runs on VME. A
  volume with a backing file (snapshot or linked clone) is refused.
- Inventory page: the VMs of every source in one place, grouped by source, with search. The VMs ticked in one source
  open in New migration already selected.
- Connections: one Add connection button, Sources and Targets (each VME Manager with its HVM hosts), and the result of
  every Test kept with its time. The Connections nav item counts failed tests.
- Overview: the Environment panel replaces "Before the next batch". It lists every source with its VM count, every
  VME Manager with its instance count and HVM hosts, the last test of each, the worker VM per vCenter (with Detect worker
  VM when it is missing), the worker's disks, virt-v2v and a pending update, and a "needs attention" list on top.
- Job log: what VME records about the disk controllers and NIC of a Windows legacy instance, to find out whether a start
  from VME Manager keeps SATA.

### Changed
- Preflight checks that the instance name is free in the target VME. Before, VME refused the name only after the convert
  and the upload. A dry run reports it as a warning.
- Windows legacy mode and SLES 11 wait at preflight until every saved node of the cluster answers, because VME may start
  the instance on any of them. The message names each node that failed and why.
- Windows legacy mode sets bootstatuspolicy IgnoreAllFailures on every Windows boot entry of the BCD store, so the first
  start on VirtIO (which fails) no longer sends the next boot into Startup Repair (lab, 2026-12-23).
- A failed check of the running domain names the HVM hosts it could not reach.
- Toolkit, VME agents and Storage, migration leftovers work with every saved VME Manager.
- Overview: Done today is a table of at most six rows and Queued shows five, each with a link to all jobs, so a busy day
  no longer pushes the rest of the page down. Inventory is the last item under Migrate.

### Fixed
- The End of the project button no longer stretches across the panel.

## 0.9.14

Release candidate first: it changes what the job does on the HVM host after VME starts an instance (SSH, virsh).

### Changed
- New look from DESIGN.md version 2 (Azzam, 23 Dec 2026): brand palette (Vibrant Blue, Light Blue, Deep Navy) with
  one colour per status, Switzer for UI text and IBM Plex Mono for machine text (the serif is retired), status chips
  with a label and a glyph, the rail on the canvas beside one white panel, nav in three groups (Migrate, Get ready,
  Appliance) with count badges, larger page headlines. Light and dark both follow the system setting.
- New home page **Overview**: what needs you (failed jobs with their choices: Resume, Power on source VM, Retry), what
  runs, what waits, what finished today with the instance name and IP to copy, and what is saved for the next batch.
- Jobs: filter tabs with counts, search by VM name, steps as a timeline, the step strip with a legend line, copy boxes
  for instance name, IP and ID, Remove from queue for a queued job.
- Space meters turn amber at 70% and red at 90% and print the percentage.
- The wordmark is text only, as DESIGN.md asks; the logo files stay in `web/public/`.

### Added
- Job log: Copy log and Download log take the whole log, not only the lines in view; level toggles for info, warn
  and error; the log follows the end while the job runs.

### Fixed
- Windows legacy mode: the job checks the running domain after VME starts the instance. When VME started it on
  another node or brought back its own definition (disk on VirtIO, lab 2026-12-23), the domain is switched to SATA and
  e1000 again on that node and started with virsh; if that fails, the job fails instead of reporting Done.
- Windows legacy mode on the converted disk: a missing msahci service is created and the CriticalDeviceDatabase gets
  the entries for QEMU's SATA controller; a Windows without any AHCI driver is refused before the upload.
- Imported files with Windows legacy mode no longer say that VirtIO drivers are injected.

## 0.9.13

### Known issue
- Windows Server 2008 R2 and other Windows legacy-mode VMs may not boot after migration: in the lab the instance ended
  with its disk still on VirtIO although the job reported the SATA switch done. Do not migrate Windows older than
  Server 2012 with this version; the fix comes with the next batch.

### Added
- Import files (new page): OVA, OVF and VMDK files as a migration source, without vCenter. Upload from the browser in
  32 MiB pieces that resume after a dropped connection or a closed page, with a free-space check and a SHA-256 of each
  file; or add an NFS export or SMB share, mounted read-only under `/mnt/nodelift-import`. In New migration the source
  is **Import library**.
- A disk inside an OVA is read in place by qemu-img (a byte range of the archive), so nothing is unpacked first. VM
  name, OS, vCPU, memory, firmware, disks and networks come from the OVF. A lone VMDK gets them from **VM settings**.
  Sparse, streamOptimized, and descriptor plus `-flat` VMDKs are read.
- An update bundle installed on the appliance also replaces the appliance's own files (console, first-boot script,
  systemd units, sysctl), saves the ones it replaces with the app backup, and installs packages from
  `appliance/packages.txt` that an older appliance lacks (only when a package mirror is reachable; the update is
  complete without them). The console restarts with its new version a few seconds after the update.
  The update that installs 0.9.13 is still run by the installed version's script, so it does not do this yet; from
  0.9.13 on every update does. Once after that update, `sudo /opt/vme-migrator/scripts/apply-update.sh
  --appliance-files` does the same for the installed version (needed only on an appliance built before 0.9.10, whose
  console and packages are older).
- GitHub Actions workflow `appliance.yml`: when a release is published, builds the OVA and qcow2 from the release's
  `vme-migrator-<version>.tar.gz` and attaches them with their checksums.

### Changed
- Jobs from the import library skip the precheck, the shutdown and the download steps, and carry no static IP (files
  have none); the wizard says so in each step.
- Rollback and the automatic restore after a failed start put the appliance files back too.

### Fixed
- In a dialog with more than one field, each key typed in a later field moved the focus back to the first one
  (0.9.12).
- Tables inside a panel could widen the page on a phone (a hidden column label escaped the scroll area).

## 0.9.12

Release candidate first: it changes WinRM, SSH, the nbdkit read path and the agent scripts, so it is tested on the lab
worker before it is pushed.

### Added
- Settings file on the System page: the vCenter, ESXi and VME connections, guest accounts, HVM hosts, pinned
  certificates and SSH host keys, datastore read settings and job limits in one file, encrypted with a password you
  choose (scrypt, AES-256-GCM). Export and import ask for the admin password; import replaces what is saved and is
  refused while jobs run or disks are attached. Jobs, the work folder, kit versions and the web certificate stay.
- Toolkit, Precheck by address: the VirtIO precheck over SSH or WinRM for a source VM whose VMware Tools do not run,
  check only. The multi-disk and older-Linux checks before migration can reach the VM by address too.
- The precheck and the VME agent check show the .NET Framework version on Windows and warn below 4.6: the agent MSI
  failed with error 1603 on Server 2012 R2 with .NET 4.5.1 in the lab. A 1603 failure names the fix.

### Changed
- Installing a web certificate, making a new self-signed one and trusting a changed vCenter, ESXi or VME certificate
  ask for the admin password again.
- nbdkit reads a host with a pinned certificate through a loopback proxy in the worker, so the connection that carries
  the password is the one whose certificate is checked.
- The agent install scripts download from the Manager only when it shows the certificate the worker sees (SHA-1 on
  Windows, `curl --pinnedpubkey` on Linux). A curl too old for that, or a Manager the worker cannot reach, downloads as
  before and says so.
- Requests that change something, and the live updates, are refused when the browser says they come from another
  origin. A reverse proxy must pass the `Host` header unchanged.
- Login limit: IPv6 addresses count by their /64, the list of addresses is capped, and the plain admin password is
  compared without revealing its length through timing.
- A refused root login over SSH says that many distributions refuse password login for root and suggests a sudo account.
- ws 8.23.1 and engine.io 6.6.13 (advisories GHSA-37g9-w4hg-h9qr and GHSA-v775-f652-7rv6).

### Fixed
- Every WinRM run failed on Windows Server 2012 R2 and 2008 R2 ("Add-Content: A parameter cannot be found"): the upload
  used a PowerShell 5 parameter. The agent check also called that a login failure; it now says the run failed.
- The "Toolkit, VME agents" link on a job page opens the VME agents tab.

### Tests
- PowerShell 2 upload commands, .NET names, root hint, IPv6 limit key, Origin check, settings file (sealing, wrong
  password, changed file, cost limits, invalid content), export and import between two servers, the nbdkit proxy with
  ranges, redirects and a changed certificate, a Stream read end to end with nbdkit 1.36 into qcow2, Manager keys
  against openssl, agent scripts, precheck by address (49 tests).

## 0.9.11

Fixes for 0.9.10 found in the lab and in the independent security review. Install it on every 0.9.10 worker.

### Fixed
- Connections to vCenter, ESXi and VME with "Allow self-signed certificates" failed after the first one with
  "sent no certificate". A resumed TLS session carries no certificate, so the pin could not be checked; pinned
  connections no longer reuse TLS sessions.
- Login looped back to the login page after a worker switched from HTTPS to HTTP: browsers refuse a plain-HTTP cookie
  that would replace a Secure one with the same name. The HTTPS session cookie now has its own name
  (`__Host-vmm_session`).
- No HSTS header any more: it could keep a browser on HTTPS for a year after HTTPS was turned off.
- When HTTPS cannot start, the System page shows why instead of only "plain HTTP".
- Shares (NFS, SMB, work folder) are mounted only under /mnt, /media, /srv or the work folder, with symlinks resolved,
  and always with `nosuid,nodev`. Before, a share could be mounted over a system folder such as /etc/cron.d.
- A saved password or token is no longer reused when the host or VME Manager URL of a connection is changed: it has to
  be entered again, so it is never sent to a host someone just typed in.
- Unmount works only on NFS or SMB shares in those places; a kit version id can no longer point outside the kit folder.

### Tests
- Several connections in a row to a pinned host, both cookie names, secrets on a changed host, mount points with
  symlinks, kit ids (37 tests).

## 0.9.10

### Added
- HTTPS for the web interface: `https://<ip>` without a port. A self-signed certificate is made on first start
  (renewed when the worker's address changes); the System page shows it and installs one from your own CA.
  Port 80 and the old port 8080 redirect to HTTPS; 8080 still answers 127.0.0.1 for install.sh and the update
  check. On by default on the appliance and new installs; an upgraded worker keeps its address until
  `VMM_TLS=1` is set (the System page says how). If port 443 is taken, the web interface stays on HTTP and the
  log says why.
- Self-signed certificates of vCenter, ESXi and VME are pinned on first contact, like SSH host keys. A changed
  certificate stops the connection with a clear message, and Connections offers "Trust the new certificate".
  Uploads to VME get their connection only after the pin matched; nbdkit downloads check the pin just before
  they start.
- Login limit: five wrong passwords from one address lock that address for 15 minutes. Failed logins are logged.
- Appliance: qemu-guest-agent in the image (VME sees the IP, the instance becomes Running), and the disk boots
  with BIOS as well as UEFI. The Worker page says when the worker runs on KVM (HVM) instead of showing an error.
- `npm test` fails on a high or critical advisory in the shipped packages (`scripts/audit.mjs`; skipped offline).

### Changed
- Security headers on every reply (CSP, `frame-ancestors 'none'`, `X-Frame-Options`, `nosniff`, HSTS on HTTPS),
  no `X-Powered-By`. Malformed requests get a short error; the detail goes to the server log.
- The session cookie carries `Secure` over HTTPS.
- appliance/README.md: deploying the qcow2 on VME (plan or Memory, second disk, zstd for Export).

### Fixed
- `fast-xml-parser` 4.5.0 to 5.12.1 (critical advisories; it reads vCenter replies) and `body-parser` 1.20.8 to
  1.20.9 (high, DoS before login). The vCenter reply parser gives the same result as before.

### Tests
- Parser regression with a vSphere reply, headers, malformed JSON, the login limit, HTTPS with redirects, own
  certificate and fallback, certificate pinning in all three connection paths, nothing sent to a host whose
  certificate changed (34 tests).

## 0.9.9

### Added
- Precheck over WinRM or SSH: when VMware Tools runs in the source VM but Guest Operations are not available,
  the job runs the kit's check over WinRM (Windows) or SSH (Linux) on the IP vCenter reports. Check only: the
  fixes it offers are listed, not applied, because they need VMware Tools. The multi-disk and older-Linux checks
  still need Guest Operations and say so.
- The appliance build writes a qcow2 next to the OVA, for a VME virtual image (UEFI), plus `SHA256SUMS`.
  `--formats ova` or `--formats qcow2` writes one of them. On VME the worker reads with Stream, Export or an
  NFS mount; HotAdd and the temporary vdisk need a worker VM in vCenter.

### Fixed
- The kit's advice under a WARN or FAIL (for example the SUSEConnect and `zypper ar` lines for qemu-guest-agent)
  now reaches the job log and shows under its finding in the Toolkit. Before, the WARN line ended in a colon
  with nothing after it.
- A precheck extra check (multi-disk, older Linux) that could not run left "check inside the VM..." as the
  step detail; it now says the check was not run.

### Tests
- The advice lines with the lab output, and a demo job on a VM without Guest Operations (29 tests).

## 0.9.8

### Fixed
- The VME agent step and Toolkit, VME agents never use an address that cannot be the VM: 0.0.0.0, 127.x,
  169.254.x, broadcast, multicast, or an address of the worker itself. VME lists 0.0.0.0 for a VM without
  QEMU Guest Agent; on Linux that address reaches the worker, so the job tried SSH to its own appliance.
  Such addresses are dropped from VME data and the job's candidates, and an entered one is refused with
  the reason. Without a usable address the run stops before anything is changed.
- A lost VME API call while the job waits for the new instance no longer fails the job. Since 0.9.0 the
  error text became the status and "Connect Timeout Error" matched the failure check. Now the call is
  retried, logged, and the step fails only on a status VME reports, or when VME Manager has not answered
  for the stall limit. Stopping an instance after provisioning retries the same way.
- Linux precheck kit: when installing qemu-guest-agent fails it no longer suggests skipping guest tools. It
  says why the agent matters (VME needs it to see the VM IP) and gives the repository fix; for SUSE that is
  registration, or the Full ISO's Module-Basesystem (SLE 15) or the install ISO (SLE 12) as a repository.

### Tests
- The address check, VME server and instance data with 0.0.0.0, an entered 0.0.0.0, a demo job with the
  lab's exact timeout text, and the kit wording (27 tests).

## 0.9.7

### Fixed
- SLES 11 is decided by the OS VMware Tools reports before the guest type set in vCenter. A SLES 15 VM
  whose vCenter type was left at SLES 11 no longer gets the SATA/e1000 switch.
- Static IP on SLES/openSUSE with btrfs snapshots: the snapper snapshots are no longer counted as more
  operating systems ("found 2"); the live root is used.
- The job's VME agent step no longer stops at "The VM is not powered on" while VME's power state lags
  behind an instance the job just started; the SSH/WinRM check decides.

### Changed
- CD-ROM media is ejected after the source VM is powered off, not before: a running Linux guest could lock
  the tray, and vSphere then paused the VM on an "override the lock?" question until someone answered it.
  If vSphere still asks a question, it is answered Yes, or with its default choice when no Yes is
  offered, so the VM is never left paused.

### Tests
- The four fixes, and a whole demo migration job through the API (21 tests).

## 0.9.6

### Fixed
- Running a script over WinRM failed with "The command line is too long" once the script was larger than
  about 2 KB (the agent install, Multi-disk check After on Windows). Each upload piece became a command
  line of 10895 characters after pywinrm's UTF-16 base64 encoding; Windows allows 8191. Pieces are now
  2000 characters (about 5600 on the command line), and a longer command is refused before it is sent.

### Changed
- Reinstall over an old agent no longer uses Win32_Product (reading it makes Windows re-check every MSI
  product on the VM). Only the uninstall entry in the registry is used; without one, the install stops and
  says to uninstall by hand. The downloaded MSI is removed on every exit.

### Tests
- WinRM uploads of 300 B, 3.7 KB and 60 KB through the real pywinrm encoding (16 tests).

## 0.9.5

### Fixed
- The Windows agent check always reported "The VM cannot reach the Manager on port 443". The port was never
  filled into the check script (the first match of its placeholder sat in a comment), so the install
  stopped before it began. The check now also confirms the connection with EndConnect.

### Changed
- Script templates are filled line by line and refuse to run with any value left unfilled.
- Reinstall over an existing agent removes the old agent first; if it cannot be removed, the install stops
  with a clear message instead of repairing the old agent with its old key.

### Tests
- The filled templates, and the Linux check and install scripts run for real against local fake servers
  (13 tests).

## 0.9.4

### Fixed
- WinRM login from the worker failed with "unsupported hash type md4" on Ubuntu 22.04/24.04 (OpenSSL 3
  disables MD4, which NTLM needs). The WinRM helper now carries its own MD4 and uses it only when OpenSSL has
  none. This affected the VME agent install and Toolkit, Multi-disk check, After migration on Windows.
- Such worker-side errors no longer tell you to run Enable-PSRemoting in the VM.

### Added
- An open page shows "Nodelift was updated to X" with a Reload button when the server runs a newer version.
- First regression tests in the repo: `npm test` (MD4, HVM filter and paging, apiKey masking, script
  quoting, release key names).

### Changed
- The page is never served from the browser cache after an update.

## 0.9.3

### Fixed
- Toolkit, VME agents lists only VMs that run on the HVM nodes. VME also returns the VMs and ESXi hosts of
  a connected VMware cloud (vCLS, vCenter, nested ESXi); those are left out.
- The VM list reads every page of the VME API, so large environments are no longer cut short.

### Added
- Toolkit, VME agents: a Host column (HVM node and cloud), a "Powered on only" filter (on by default), a
  count line, and the QEMU Guest Agent state under the IP, so an empty IP explains itself.

### Changed
- The release key is named `nodelift-2026.pub` (same key as `hfzhakim-2026.pub`). One key saved under two
  names is listed once.

## 0.9.2

### Added
- VME agent after migration: a new job step installs the agent from the worker over WinRM (Windows) or
  SSH (Linux) with the job's guest account, after checking TLS 1.2, DNS and port 443 to the Appliance URL
  from inside the VM. Options: install, prepare the script only, off. It never fails the job; on a
  problem the job ends with a warning, the reason, and a Download agent script link. When the worker
  cannot reach the VM, VME Manager is asked to install it.
- Toolkit, VME agents (new tab): every VM in VME with its agent state; check or install on several VMs
  at once (five in parallel), any VM on VME, migrated by Nodelift or not. The IP can be typed when VME
  does not know it. The apiKey is never shown in logs or run output.
- Release key `hfzhakim-2026.pub` is shipped in `release-keys/`.

### Changed
- Network check reads the interfaces from the server object when the instance has none (VME 9.0.1), and
  the IPs VME reports there too.
- The duration estimate uses the space the VM really uses on its datastore instead of the disk size.

### Fixed
- OVA build: chroot mounts are bound as slaves and unmounted recursively, and processes left in the
  chroot are stopped first, so the build no longer stops at `umount sys` on an EFI build host.

## 0.9.1

### Added
- Updates from the web: System page (new) takes a signed bundle (.nlu), checks the signature, checksum
  and Node.js version, and installs it after the admin password is entered again. Progress on the page,
  the replaced version saved, and an automatic rollback when the new version does not start. The three
  newest earlier versions can be restored from the same page. The appliance console has the same Update
  menu, and `install.sh --update file.nlu` works too.
- Bundles are built with `scripts/build-update.sh` and signed with `scripts/sign-update.mjs`; only keys in
  `release-keys/` or `/etc/vme-migrator/release-keys/` are trusted.
- Network check after provisioning: when VME puts a NIC on another network than the one chosen, the
  instance is stopped before the guest takes a DHCP address there; fix the network in VME, then Resume.

### Changed
- Remove saved credentials asks for the admin password instead of typing FORGET.
- Windows static IP: the first-boot step keeps trying on the next boots (up to 5) until every adapter is
  set, instead of removing itself after the first boot. That first boot can come before the e1000 NIC
  of legacy mode exists.
- Speeds are shown in Mb/s and Gb/s (decimal bits, like switches and iperf3) instead of MB/s.

### Fixed
- `install.sh --update` stopped without a message after the backup (and left the service stopped) when no
  old files had to be removed. Any unexpected stop now says where and how to start the service. The update
  also converts a plain admin password to a hash, as documented.

## 0.9.0
- Provisioning wait fails only on no progress, with an upper bound scaled by the OS disk, and
  continues when the instance already runs on the HVM host while VME says Finalizing. The image
  status is polled after the upload. Limits under Worker, Job limits.
- Resume a job that failed at upload, provisioning or the host step; the temp disk is kept for it.
- Space checks before the run (temp disk datastore, VME datastore), a datastore watch that stops the
  copy at 5% free, and an estimated duration in the wizard. Compression advice for disks of 1 TiB+.
- Shared disks (multi-writer, bus sharing) and cluster nodes (Pacemaker, Corosync, SBD) blocked,
  with the partner VM named.
- Disks on the worker that the tool does not track are listed and can be detached (files kept).
- Static IP carry-over for Linux (ifcfg, NetworkManager, netplan, udev, interface name kept) and
  Windows (first-boot service, old adapter IP released).
- Windows Server 2008 R2 and older: legacy mode (SATA, e1000, no VirtIO); the kit precheck is
  skipped with a PowerShell 2 explanation instead of the wrong UAC hint.
- Domain controller, DNS and Entra Connect detection; Entra sync pause before shutdown; DC source
  NICs disconnected; Power on source asks for confirmations.
- Admin password stored as a scrypt hash; Connections, Remove saved credentials.
- Appliance: Lab or Production size at deployment, 40 GB system disk, nested virtualization, built
  files only, console Users (operator, admin), shell via login, Shell access option, SSH for listed
  users only and off after 30 minutes, GRUB edit lock, no extra VTs, SysRq off, idle shell timeout.
- Packaging: `scripts/package.sh` with a MANIFEST; install.sh and build-ova.sh copy by MANIFEST; Node
  downloaded with checksum; installer log shown when the OVA build fails.
- New logo (wordmark and mark) in the sidebar, login page and favicon.

## 0.8.0
- Appliance OVA (`appliance/build-ova.sh`): Ubuntu 24.04, EFI, PVSCSI, VMXNET3, a thin work disk,
  vApp properties for the vCenter Customize template page.
- Console on the VM screen: password on first start, network (DHCP or static, VLAN, rollback after
  60 s), host name, network test, time and NTP, SSH, service log, shell, ink and paper colours.
- First boot: own SSH host keys, deployment settings, work disk formatted and mounted, root grows.

## 0.7.0
- Kit and virtio-win versions on the Worker page: upload, keep side by side, pick the one in use.
- Finished Toolkit runs can be removed, one at a time or all finished runs of a tab.
- Worker page describes what each kit file is for instead of its file name.

## 0.6.4
- `vme-linux-legacy.sh` no longer flags open-vm-tools. Kit scripts ship executable.

## 0.6.3
- `vme-linux-legacy.sh` runs on bash 3.2 (no `case` inside `$( )`).

## 0.6.2
- Older Linux (SLES 10/11, RHEL and CentOS 5 to 7) prepared during the precheck and from a Toolkit
  tab: xorg driver, VMware Tools at boot, NIC names, `HWADDR`.

## 0.6.1
- Instance names with prefix, suffix and per-VM name (letters, digits, `-`).
- HVM domain names with spaces are read correctly. "Retry host step" for jobs that stopped there.

## 0.6.0
- Multi-disk VMs, SLES 11 switched to SATA and e1000, Toolkit menu (multi-disk check, SLES 11
  convert). Both use SSH to an HVM node.
