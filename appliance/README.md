# Nodelift appliance (OVA and qcow2)

The same app, packaged as a VM: Ubuntu 24.04, the web interface, and a console on the VM screen for the first
settings, the way an ESXi host has one. No commands are needed to deploy it. One build writes both files: an
OVA for vCenter and a qcow2 for a VME (HVM) virtual image.

## Build

On an Ubuntu 22.04 or 24.04 machine (a VM is fine) with root, about 25 GB free, and access to the Ubuntu
package mirror, `nodejs.org` and `registry.npmjs.org`. Build from a release package (it carries a MANIFEST,
so exactly its files go into the image):

```bash
tar xzf vme-migrator-<version>.tar.gz
sudo ./vme-migrator/appliance/build-ova.sh
```

The result is in `dist-appliance/`: `nodelift-<version>.ova`, `nodelift-<version>.qcow2` and `SHA256SUMS`. A
build takes about 15 to 25 minutes, mostly package downloads. Options (`--help` lists them all):

| Option | Default | |
|---|---|---|
| `--out DIR` | `./dist-appliance` | where the OVA goes |
| `--os-gb N` | 40 | system disk (24 or more) |
| `--work-gb N` | 200 | empty work disk, thin; formatted on first start |
| `--mirror URL` | `http://archive.ubuntu.com/ubuntu` | a local mirror if the machine has one |
| `--node-tar FILE` | | an official `node-v22.x-linux-x64.tar.xz` when nodejs.org is not reachable |
| `--formats LIST` | `ova,qcow2` | `ova` or `qcow2` alone to write only one |
| `--ca-cert FILE` | | CA certificate of a TLS-inspecting proxy, trusted during the build only |
| `--keep` | | keep the build folder for inspection |

The build changes nothing on the machine except installing `debootstrap`, `qemu-utils`, `gdisk`,
`dosfstools` and `mtools`. VDDK is not in the image (its licence does not allow redistribution); upload it
on the Worker page after deployment, like on any worker.

Node.js is downloaded on the build machine (checksum checked against `SHASUMS256.txt`), not from inside the
image. When the app install fails, the last lines of the installer log are printed.

The Ubuntu packages of the image are listed in `packages.txt`.

**GitHub Actions:** `.github/workflows/appliance.yml` runs this build when a release is published (or by hand for a
tag) and attaches `nodelift-<version>.ova`, `.qcow2` and `nodelift-<version>-appliance.sha256` to the release. Attach
`vme-migrator-<version>.tar.gz` before publishing: the build uses it, because `virtio-win-guest-tools.exe` is not in
git. GitHub refuses assets of 2 GiB or more; the workflow stops with a message if an image is that large.

## What is in the OVA

- VM hardware version 17 (ESXi 7.0 and later), EFI firmware, PVSCSI, VMXNET3, nested virtualization on
  (virt-v2v runs a small VM).
- Size picked on the deployment wizard's **Configuration** page: **Lab** (4 vCPU, 8 GB) or **Production**
  (8 vCPU, 16 GB, the default).
- Disk 1: the system (40 GB). Disk 2: the work disk, thin and empty.
- Built files only: no TypeScript sources and no build tools. Updates come from a signed update bundle (`.nlu`, no
  internet needed) or a release package (`install.sh --update vme-migrator-<version>.tar.gz`, needs npm access);
  **Repair** without a package is refused. From 0.9.13 a `.nlu` also updates the appliance's own files (this
  folder's `rootfs/`: console, first-boot script, systemd units, sysctl) and installs packages from `packages.txt`
  that the appliance lacks, when a package mirror is reachable. Rollback puts the old files back. The update to
  0.9.13 itself is run by the older installed script and skips this; run
  `sudo /opt/vme-migrator/scripts/apply-update.sh --appliance-files` once afterwards on an appliance built before 0.9.10.
- Release keys: the public keys in `release-keys/` of the package it was built from. Another key can be added on a
  running appliance in `/etc/vme-migrator/release-keys/`.
- Network adapter on the network you map to "Management" during deployment.
- vApp properties for the vCenter **Customize template** page: host name, domain, IP address with prefix,
  gateway, DNS servers, VLAN ID, NTP servers, time zone. Empty means DHCP on the first adapter.

## Deploy

1. vCenter, **Deploy OVF Template**, pick the `.ova`.
2. Map the network, then fill in **Customize template** (or leave it empty for DHCP).
3. Power on and open the VM console.
4. The console asks for the **password**. There is no default password. It becomes the password for the
   console (F2), the web interface (stored as a hash), user `nodelift`, and the GRUB lock. The web interface
   starts only after this.
5. Open the address the console shows, in a browser.

The first start also gives the appliance its own SSH host keys, formats the work disk and mounts it on
`/var/lib/vme-migrator/work`, and grows the system partition if the disk was enlarged before power-on.
Its log is `/var/log/nodelift-firstboot.log`. The vApp properties are read on the first start only;
change settings later from the console.

On a standalone ESXi host the Customize template page is often missing: the appliance then starts with
DHCP, and the network is set from the console.

## Deploy on VME (qcow2)

1. VME Manager, **Library**, **Virtual Images**: add a QCOW2 image with `nodelift-<version>.qcow2`, OS Ubuntu
   64-bit. The disk boots with UEFI and with BIOS (since 0.9.10); UEFI is the better choice. The appliance does not
   use cloud-init. Optionally set the image's minimum memory to 8 GB, so smaller plans are not offered.
2. Create an instance from it on an HVM cluster. The qcow2 carries no hardware settings, so pick a plan with 4 vCPU
   and 8 GB for a lab (8 vCPU and 16 GB for production), or fill in CPU and **Memory** in a custom plan: an empty
   memory field makes VME fail with "Memory size must be specified". Add a second disk of 100 GB or more: the first
   start formats it as the work disk. Without it the work folder stays on the 40 GB system disk.
3. Power on and open the console. It asks for the password, as above, and the network is set there (DHCP
   until then): there is no Customize template page on VME. qemu-guest-agent is in the image (since 0.9.10), so VME
   sees the IP address and the instance becomes Running.
4. Open the address the console shows: `https://<ip>` (since 0.9.10). The browser warns once about the
   self-signed certificate; the System page takes one from your own CA instead.

What differs from the OVA: **HotAdd** and the **temporary vdisk** need the worker to be a VM in the vCenter it
reads from, so on VME the job reads with **Stream**, **Export** or an **NFS mount** (Storage page), and Auto picks
one of those. The Worker page says the worker runs on KVM. Everything else (precheck through VMware Tools,
shutdown, convert, upload, the HVM host step, the VME agent) works the same. Pick compression **zstd** in the
wizard: Export reads the whole disk, and an uncompressed qcow2 can be twice the size to upload.

## The console

| Key | |
|---|---|
| F2 | Settings, after the password |
| F12 | Shut down or restart, after the password |
| Arrow keys, Tab | move; Enter opens or confirms; Esc goes back, and signs out from the menu |

Settings: Configure network (adapter, DHCP or static, gateway, DNS, search domain, VLAN), Host name and
domain, Test network, Time and NTP, Change password, View the service log, Restart the web service,
Update, Users, SSH access, Open a shell, Shell access, Console colours.

- **Configure network** applies the change right away and asks to keep it. Without an answer within 60
  seconds the previous settings come back, so a wrong address cannot lock the appliance out.
- **Test network** checks the link, the address, the gateway, DNS, the clock, and the ports of every
  connection saved in the web interface (443 to vCenter, ESXi and VME Manager, 22 to HVM hosts), and any
  host you type.
- **Update** installs a signed update bundle (`.nlu`) copied to a home folder (WinSCP over SSH) or uploaded on the
  System page of the web interface. The bundle is checked first, the appliance password is asked, and the running
  version is saved and comes back by itself if the new one does not start. Same as the web System page; see
  "Updates from a signed bundle" in the main README.
- **Users**: one account per person instead of a shared login, so the auth log shows who did what.
  **Operator** has no sudo and cannot read the saved credentials; **Admin** has sudo. `nodelift` stays as
  the appliance account.
- **SSH** is off until you turn it on here, and turns itself off again after 30 minutes. Only the accounts
  under Users can sign in (group `nodelift-ops`); root cannot.
- **Open a shell** shows a normal login prompt: sign in with your own account, root is locked. **Shell
  access** turns the option off for sites where nobody should work on the appliance locally.
- Idle shells close after 30 minutes. There are no logins on tty2 to tty6 and SysRq is off, so the
  console on tty1 is the only local way in.
- **GRUB** boots without a password, but editing a boot entry (for example `init=/bin/bash` from the
  vCenter console) asks for user `nodelift` and the appliance password. `update-grub` is replaced by a
  no-op because the fixed `grub.cfg` follows kernel updates through `/boot/vmlinuz`.
- Console actions (password, users, SSH, shell) are logged to the journal with the tag `nodelift-console`.
- Three wrong passwords in a row lock the sign-in for 30 seconds. The console signs out after five
  minutes without a key press.
- Colours follow DESIGN.md: ink (dark, the default) or paper (light), the same tokens as the web app.

To look at the console on any Linux machine without changing anything:
`PYTHONPATH=appliance/rootfs/usr/lib/nodelift/console python3 -m nodelift_console --demo` (add `--fresh`
for the first-start screen; needs `python3-urwid`).

## Files

```
appliance/build-ova.sh                       the build
appliance/nodelift.ovf.in                    OVF descriptor template (hardware, vApp properties)
appliance/rootfs/usr/lib/nodelift/console/   the console (Python, urwid)
appliance/rootfs/usr/sbin/nodelift-firstboot first start: properties, work disk, host keys
appliance/rootfs/etc/systemd/system/         nodelift-console.service (tty1), nodelift-firstboot.service
```
