# Changelog

Versions before 0.6.0 were not recorded here. From 0.9.1 each version lists Added, Changed and Fixed.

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
