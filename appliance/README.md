# Nodelift appliance (OVA)

The same app, packaged as a VM for vSphere: Ubuntu 24.04, the web interface, and a console on the VM
screen for the first settings, the way an ESXi host has one. No commands are needed to deploy it.

## Build the OVA

On an Ubuntu 22.04 or 24.04 machine (a VM is fine) with root, about 20 GB free, and access to the Ubuntu
package mirror, `deb.nodesource.com` and `registry.npmjs.org`:

```bash
tar xzf vme-migrator-<version>.tar.gz
sudo ./vme-migrator/appliance/build-ova.sh
```

The result is `dist-appliance/nodelift-<version>.ova`. A build takes about 15 to 25 minutes, mostly
package downloads. Options (`--help` lists them all):

| Option | Default | |
|---|---|---|
| `--out DIR` | `./dist-appliance` | where the OVA goes |
| `--os-gb N` | 24 | system disk |
| `--work-gb N` | 200 | empty work disk, thin; formatted on first start |
| `--mirror URL` | `http://archive.ubuntu.com/ubuntu` | a local mirror if the machine has one |
| `--node-tar FILE` | | an official `node-v22.x-linux-x64.tar.xz` when NodeSource is not reachable |
| `--keep` | | keep the build folder for inspection |

The build changes nothing on the machine except installing `debootstrap`, `qemu-utils`, `gdisk`,
`dosfstools` and `mtools`. VDDK is not in the image (its licence does not allow redistribution); upload it
on the Worker page after deployment, like on any worker.

## What is in the OVA

- VM hardware version 17 (ESXi 7.0 and later), EFI firmware, 2 vCPU, 4 GB memory, PVSCSI, VMXNET3.
- Disk 1: the system. Disk 2: the work disk, thin and empty.
- Network adapter on the network you map to "Management" during deployment.
- vApp properties for the vCenter **Customize template** page: host name, domain, IP address with prefix,
  gateway, DNS servers, VLAN ID, NTP servers, time zone. Empty means DHCP on the first adapter.

## Deploy

1. vCenter, **Deploy OVF Template**, pick the `.ova`.
2. Map the network, then fill in **Customize template** (or leave it empty for DHCP).
3. Power on and open the VM console.
4. The console asks for the **password**. There is no default password. It becomes the password for the
   console (F2), the web interface, and user `nodelift` over SSH. The web interface starts only after this.
5. Open the address the console shows, in a browser.

The first start also gives the appliance its own SSH host keys, formats the work disk and mounts it on
`/var/lib/vme-migrator/work`, and grows the system partition if the disk was enlarged before power-on.
Its log is `/var/log/nodelift-firstboot.log`. The vApp properties are read on the first start only;
change settings later from the console.

On a standalone ESXi host the Customize template page is often missing: the appliance then starts with
DHCP, and the network is set from the console.

## The console

| Key | |
|---|---|
| F2 | Settings, after the password |
| F12 | Shut down or restart, after the password |
| Arrow keys, Tab | move; Enter opens or confirms; Esc goes back, and signs out from the menu |

Settings: Configure network (adapter, DHCP or static, gateway, DNS, search domain, VLAN), Host name and
domain, Test network, Time and NTP, Change password, View the service log, Restart the web service,
SSH access, Open a shell, Console colours.

- **Configure network** applies the change right away and asks to keep it. Without an answer within 60
  seconds the previous settings come back, so a wrong address cannot lock the appliance out.
- **Test network** checks the link, the address, the gateway, DNS, the clock, and the ports of every
  connection saved in the web interface (443 to vCenter, ESXi and VME Manager, 22 to HVM hosts), and any
  host you type.
- **SSH** is off until you turn it on here. Root cannot sign in over SSH; use `nodelift` and `sudo`.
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
