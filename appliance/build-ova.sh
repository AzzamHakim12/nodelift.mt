#!/usr/bin/env bash
# Build the Nodelift Migration Tools appliance (OVA for vCenter, qcow2 for HVM) on an Ubuntu 24.04 machine.
#
#   sudo ./appliance/build-ova.sh                       # uses the app in this folder
#   sudo ./appliance/build-ova.sh --out /srv/ova --work-gb 300
#
# Needs: Ubuntu 22.04/24.04 with root, about 25 GB free, and access to the Ubuntu package mirror, nodejs.org
# and registry.npmjs.org (or --node-tar with an official Node 22 linux-x64 tarball instead of nodejs.org).
# Nothing on this machine changes except the packages the build needs and the output folder.
#
# Result, in the output folder:
#   nodelift-<version>.ova    Ubuntu 24.04 minimal, EFI (the disk also boots on BIOS), VM hardware version 17 (ESXi 7.0 and later), PVSCSI, VMXNET3,
#                             a system disk and an empty thin work disk. Size picked at deployment: Lab (4 vCPU, 8 GB)
#                             or Production (8 vCPU, 16 GB).
#   nodelift-<version>.qcow2  the same system disk for a VME/HVM virtual image (UEFI or BIOS). Add the work disk to the VM.
#   SHA256SUMS                checksums of both.
#   The console on the VM screen asks for the password on first start; the web interface starts after that.
#
# Options:
#   --out DIR         where the .ova goes (default: ./dist-appliance)
#   --os-gb N         system disk size (default 40)
#   --work-gb N       empty work disk size, thin (default 200)
#   --mirror URL      Ubuntu mirror (default http://archive.ubuntu.com/ubuntu)
#   --node-tar FILE   node-v22.x-linux-x64.tar.xz to use instead of downloading it from nodejs.org
#   --proxy URL       HTTP proxy for the downloads during the build (not kept in the image)
#   --ca-cert FILE    extra CA certificate for a TLS-inspecting proxy, used during the build only
#   --formats LIST    ova, qcow2 or ova,qcow2 (default ova,qcow2)
#   --keep            keep the build folder (raw image, rootfs) for inspection

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_SRC="$(cd "$HERE/.." && pwd)"
OUT="$PWD/dist-appliance"
OS_GB=40
WORK_GB=200
MIRROR="http://archive.ubuntu.com/ubuntu"
NODE_TAR=""
KEEP=0
PROXY=""
CA_CERT=""
SUITE=noble
FORMATS="ova,qcow2"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --os-gb) OS_GB="$2"; shift 2 ;;
    --work-gb) WORK_GB="$2"; shift 2 ;;
    --mirror) MIRROR="$2"; shift 2 ;;
    --node-tar) NODE_TAR="$(readlink -f "$2")"; shift 2 ;;
    --proxy) PROXY="$2"; shift 2 ;;
    --ca-cert) CA_CERT="$(readlink -f "$2")"; shift 2 ;;
    --formats) FORMATS="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1"; exit 2 ;;
  esac
done

if [[ -t 1 ]]; then B=$'\e[1m'; G=$'\e[32m'; R=$'\e[31m'; N=$'\e[0m'; else B=""; G=""; R=""; N=""; fi
step() { printf '\n%s== %s%s\n' "$B" "$*" "$N"; }
ok()   { printf '   %sOK%s    %s\n' "$G" "$N" "$*"; }
die()  { printf '   %sFAIL%s  %s\n' "$R" "$N" "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run with sudo."
[[ "$OS_GB" =~ ^[0-9]+$ && "$OS_GB" -ge 24 ]] || die "--os-gb must be 24 or more."
[[ "$WORK_GB" =~ ^[0-9]+$ && "$WORK_GB" -ge 20 ]] || die "--work-gb must be 20 or more."
[[ -z "$NODE_TAR" || -f "$NODE_TAR" ]] || die "--node-tar: $NODE_TAR not found."
[[ -z "$CA_CERT" || -f "$CA_CERT" ]] || die "--ca-cert: $CA_CERT not found."
[[ "$FORMATS" =~ ^(ova|qcow2|ova,qcow2|qcow2,ova)$ ]] || die "--formats must be ova, qcow2 or ova,qcow2."
want() { [[ ",$FORMATS," == *",$1,"* ]]; }
if [[ -n "$PROXY" ]]; then export http_proxy="$PROXY" https_proxy="$PROXY" HTTP_PROXY="$PROXY" HTTPS_PROXY="$PROXY"; fi
VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$APP_SRC/package.json" | head -1)"
[[ -n "$VERSION" ]] || die "Cannot read the app version from $APP_SRC/package.json."
NAME="nodelift-$VERSION"

BUILD="$(mktemp -d /var/tmp/nodelift-build.XXXXXX)"
RAW="$BUILD/disk.raw"
ROOT="$BUILD/root"
LOOP=""
LOG="$BUILD/build.log"
mkdir -p "$OUT" "$ROOT"
OUT="$(cd "$OUT" && pwd)"

# Processes left running in the chroot (a package's daemon) keep its mounts busy.
kill_chroot() {
  local p r
  for p in /proc/[0-9]*; do
    r="$(readlink "$p/root" 2>/dev/null)" || continue
    [[ "$r" == "$ROOT" || "$r" == "$ROOT"/* ]] && kill -9 "${p#/proc/}" 2>/dev/null
  done
  return 0
}

# On an EFI build host, efivarfs (and other mounts) can appear under the chroot's /sys: unmount recursively.
unmount_chroot() {
  kill_chroot
  for m in dev/pts dev proc sys run; do
    mountpoint -q "$ROOT/$m" || continue
    umount -R "$ROOT/$m" 2>/dev/null || umount -R -l "$ROOT/$m"
  done
}

cleanup() {
  set +e
  unmount_chroot
  mountpoint -q "$ROOT/boot/efi" && umount -l "$ROOT/boot/efi"
  mountpoint -q "$ROOT" && umount -l "$ROOT"
  for l in ${EXTRA_LOOPS:-}; do losetup -d "$l" 2>/dev/null; done
  [[ -n "$LOOP" ]] && losetup -d "$LOOP" 2>/dev/null
  if [[ $KEEP == 1 ]]; then echo "   Build folder kept: $BUILD"; else rm -rf "$BUILD"; fi
}
trap cleanup EXIT

run() {  # run "label" cmd...  (output to the log; its tail is shown on failure)
  local label="$1"; shift
  echo "---- $label: $*" >> "$LOG"
  if ! "$@" >> "$LOG" 2>&1; then
    printf '   %sFAIL%s  %s. Last 30 lines of %s:\n' "$R" "$N" "$label" "$LOG" >&2
    tail -30 "$LOG" | sed 's/^/        /' >&2
    KEEP=1
    exit 1
  fi
}
BUILD_CA=/usr/local/share/ca-certificates/nodelift-build-ca.crt
in_root() {
  local extra=()
  [[ -n "$PROXY" ]] && extra+=(http_proxy="$PROXY" https_proxy="$PROXY")
  [[ -n "$CA_CERT" ]] && extra+=(NODE_EXTRA_CA_CERTS="$BUILD_CA")
  chroot "$ROOT" /usr/bin/env -i HOME=/root PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 \
    DEBIAN_FRONTEND=noninteractive "${extra[@]}" "$@"
}

step "Nodelift appliance $VERSION"
echo "   App:    $APP_SRC"
echo "   Output: $OUT ($FORMATS)"
echo "   Disks:  system ${OS_GB} GB, work ${WORK_GB} GB (thin, empty)"
echo "   Log:    $LOG"

step "Build tools"
export DEBIAN_FRONTEND=noninteractive
run "apt update" apt-get update -q
run "install build tools" apt-get install -y -q debootstrap qemu-utils gdisk dosfstools mtools e2fsprogs rsync xz-utils
ok "debootstrap, qemu-img, sgdisk"

step "Node.js"
if [[ -z "$NODE_TAR" ]]; then
  # Downloaded here, not inside the image: package repositories reached from the chroot were the usual failure.
  NODE_BASE="https://nodejs.org/dist/latest-v22.x"
  if curl -fsSL --retry 3 ${CA_CERT:+--cacert "$CA_CERT"} -o "$BUILD/SHASUMS256.txt" "$NODE_BASE/SHASUMS256.txt" 2>>"$LOG"; then
    NODE_FILE="$(awk '$2 ~ /^node-v22\.[0-9.]+-linux-x64\.tar\.xz$/ {print $2}' "$BUILD/SHASUMS256.txt" | head -1)"
    [[ -n "$NODE_FILE" ]] || die "No Node 22 linux-x64 tarball listed at $NODE_BASE."
    run "download $NODE_FILE" curl -fsSL --retry 3 ${CA_CERT:+--cacert "$CA_CERT"} -o "$BUILD/$NODE_FILE" "$NODE_BASE/$NODE_FILE"
    ( cd "$BUILD" && grep " $NODE_FILE\$" SHASUMS256.txt | sha256sum -c --status ) || die "Checksum of $NODE_FILE does not match."
    NODE_TAR="$BUILD/$NODE_FILE"
    ok "$NODE_FILE (checksum verified)"
  else
    die "Cannot reach $NODE_BASE. Download node-v22.x-linux-x64.tar.xz on another machine and pass it with --node-tar."
  fi
else
  ok "$(basename "$NODE_TAR") (given)"
fi

step "System disk"
truncate -s "${OS_GB}G" "$RAW"
run "partition" sgdisk -Z -n 1:1MiB:+512MiB -t 1:ef00 -c 1:EFI -n 2:0:0 -t 2:8300 -c 2:nodelift-root "$RAW"
# BIOS boot partition in the gap before 1 MiB: room for GRUB's core image, so the disk also boots without UEFI.
run "BIOS boot partition" sgdisk -a 1 -n 3:34:2047 -t 3:ef02 -c 3:bios-boot "$RAW"
LOOP="$(losetup -fP --show "$RAW")"
udevadm settle 2>/dev/null || sleep 2
P1="${LOOP}p1"; P2="${LOOP}p2"; EXTRA_LOOPS=""
if [[ ! -b "$P2" ]]; then
  # Containers often have no udev to create partition nodes: map each partition with its own offset.
  part_loop() { local start size; read -r start size < <(partx -g -o START,SECTORS -n "$1" "$RAW"); losetup -f --show -o $((start * 512)) --sizelimit $((size * 512)) "$RAW"; }
  P1="$(part_loop 1)"; P2="$(part_loop 2)"; EXTRA_LOOPS="$P1 $P2"
fi
run "format EFI" mkfs.vfat -F 32 -n EFI "$P1"
run "format root" mkfs.ext4 -q -L nodelift-root "$P2"
mount "$P2" "$ROOT"
mkdir -p "$ROOT/boot/efi"
EFI_COPY=0
if ! mount "$P1" "$ROOT/boot/efi" 2>>"$LOG"; then
  # Some kernels (containers) cannot mount FAT; the EFI file goes in with mtools at the end instead.
  EFI_COPY=1
  echo "   (FAT cannot be mounted here: the EFI files are copied with mtools at the end)"
fi
ok "GPT: EFI 512 MB, root ext4, BIOS boot"

step "Ubuntu 24.04 base"
run "debootstrap" debootstrap --variant=minbase --include=systemd-sysv,ca-certificates,curl,gnupg "$SUITE" "$ROOT" "$MIRROR"
for m in dev dev/pts proc sys run; do mount --bind "/$m" "$ROOT/$m"; mount --make-rslave "$ROOT/$m"; done
cat > "$ROOT/etc/apt/sources.list" <<EOF
deb $MIRROR $SUITE main restricted universe
deb $MIRROR $SUITE-updates main restricted universe
deb http://security.ubuntu.com/ubuntu $SUITE-security main restricted universe
EOF
rm -f "$ROOT/etc/resolv.conf"; cp -L /etc/resolv.conf "$ROOT/etc/resolv.conf"
printf 'nodelift\n' > "$ROOT/etc/hostname"
printf '127.0.0.1\tlocalhost\n127.0.1.1\tnodelift\n::1\tlocalhost ip6-localhost ip6-loopback\n' > "$ROOT/etc/hosts"
if [[ -n "$CA_CERT" ]]; then
  # Build-time trust only: removed again before the image is closed.
  mkdir -p "$ROOT/usr/local/share/ca-certificates" && cp "$CA_CERT" "$ROOT$BUILD_CA"
  printf 'Acquire::https::CaInfo "%s";\n' "$BUILD_CA" > "$ROOT/etc/apt/apt.conf.d/99nodelift-build-ca"
fi
run "apt update (image)" in_root apt-get update -q
run "kernel and system" in_root apt-get install -y -q --no-install-recommends \
  linux-image-virtual initramfs-tools grub-efi-amd64 grub-efi-amd64-bin grub-pc-bin efibootmgr qemu-guest-agent \
  systemd-resolved systemd-timesyncd netplan.io iproute2 iputils-ping openssh-server sudo locales tzdata \
  open-vm-tools python3 python3-urwid cloud-guest-utils kbd console-setup less nano
[[ -n "$CA_CERT" ]] && { run "trust the build CA" in_root update-ca-certificates; rm -f "$ROOT/etc/apt/apt.conf.d/99nodelift-build-ca"; }
ok "kernel, GRUB (EFI and BIOS), netplan, OpenSSH, open-vm-tools, qemu-guest-agent, Python with urwid"

step "Nodelift Migration Tools"
# systemd-resolved replaced resolv.conf with a link to a resolver that does not run inside the chroot.
rm -f "$ROOT/etc/resolv.conf"; cp -L /etc/resolv.conf "$ROOT/etc/resolv.conf"
mkdir -p "$ROOT/tmp/nodelift-src"
if [[ -f "$APP_SRC/MANIFEST" ]]; then
  # A release package: exactly its files, even when it was extracted over an older folder.
  rsync -a --files-from="$APP_SRC/MANIFEST" "$APP_SRC/" "$ROOT/tmp/nodelift-src/"
else
  rsync -a --exclude node_modules --exclude 'server/dist' --exclude 'web/dist' --exclude '/data' --exclude '/work' \
    --exclude '/dist-appliance' --exclude '.git' "$APP_SRC/" "$ROOT/tmp/nodelift-src/"
fi
if [[ -n "$NODE_TAR" ]]; then
  mkdir -p "$ROOT/usr/local"
  run "Node from $NODE_TAR" tar -xf "$NODE_TAR" -C "$ROOT/usr/local" --strip-components=1 --no-same-owner
fi
echo "---- install the app" >> "$LOG"
if ! in_root bash /tmp/nodelift-src/install.sh --install --appliance >> "$LOG" 2>&1; then
  # The installer writes its own log inside the image; that is where the cause is.
  printf '   %sFAIL%s  install the app. Last 40 lines of the installer log (%s):\n' "$R" "$N" /var/log/vme-migrator-install.log >&2
  tail -40 "$ROOT/var/log/vme-migrator-install.log" 2>/dev/null | sed 's/^/        /' >&2 || tail -30 "$LOG" | sed 's/^/        /' >&2
  KEEP=1
  exit 1
fi
# Built files only: no TypeScript sources and no build tools in the image. Updates come from a release package.
run "prune sources" in_root bash -c 'cd /opt/vme-migrator && npm prune --omit=dev --no-audit --no-fund --loglevel=error && rm -rf server/src web/src web/index.html web/vite.config.ts server/tsconfig.json web/tsconfig.json'
rm -rf "$ROOT/tmp/nodelift-src"
ok "Installed in /opt/vme-migrator, service off until the console sets the password"

step "Appliance"
rsync -a --exclude __pycache__ "$HERE/rootfs/" "$ROOT/"
chmod 755 "$ROOT/usr/sbin/nodelift-firstboot"
# Appliance accounts: nodelift (admin, sudo) and the users added in the console, all in nodelift-ops.
in_root groupadd -f nodelift-ops
in_root useradd -m -s /bin/bash -G sudo,nodelift-ops -c "Nodelift appliance" nodelift
in_root passwd -l nodelift >/dev/null
in_root passwd -l root >/dev/null
# Locked until the console sets the password; SSH stays off until it is turned on in the console, and only
# members of nodelift-ops may sign in.
printf 'PermitRootLogin no\nPasswordAuthentication yes\nAllowGroups nodelift-ops\n' > "$ROOT/etc/ssh/sshd_config.d/60-nodelift.conf"
# Idle shells close after 30 minutes, on the console and over SSH.
printf '# Nodelift: idle shells close after 30 minutes.\nTMOUT=1800\nreadonly TMOUT\nexport TMOUT\n' > "$ROOT/etc/profile.d/nodelift-idle.sh"
# The console on tty1 is the only local way in: no logins on tty2 to tty6.
mkdir -p "$ROOT/etc/systemd/logind.conf.d"
printf '[Login]\nNAutoVTs=0\nReserveVT=0\n' > "$ROOT/etc/systemd/logind.conf.d/60-nodelift.conf"
printf 'kernel.sysrq = 0\n' > "$ROOT/etc/sysctl.d/61-nodelift-sysrq.conf"
rm -f "$ROOT"/etc/ssh/ssh_host_*
in_root systemctl disable ssh.service ssh.socket >/dev/null 2>&1 || true
in_root systemctl enable nodelift-firstboot.service nodelift-console.service systemd-networkd.service systemd-resolved.service systemd-timesyncd.service open-vm-tools.service >/dev/null
in_root systemctl mask getty@tty1.service >/dev/null
ln -sf /run/systemd/resolve/stub-resolv.conf "$ROOT/etc/resolv.conf"
rm -f "$ROOT"/etc/netplan/*.yaml
in_root locale-gen en_US.UTF-8 >/dev/null 2>&1 || true
printf 'LANG=C.UTF-8\n' > "$ROOT/etc/default/locale"
ROOT_UUID="$(blkid -s UUID -o value "$P2")"; EFI_UUID="$(blkid -s UUID -o value "$P1")"
printf 'UUID=%s / ext4 errors=remount-ro 0 1\nUUID=%s /boot/efi vfat umask=0077 0 1\n' "$ROOT_UUID" "$EFI_UUID" > "$ROOT/etc/fstab"
cat > "$ROOT/etc/default/grub" <<'EOF'
GRUB_DEFAULT=0
GRUB_TIMEOUT_STYLE=hidden
GRUB_TIMEOUT=0
GRUB_DISTRIBUTOR="Nodelift"
GRUB_CMDLINE_LINUX_DEFAULT="quiet loglevel=3 consoleblank=0"
GRUB_CMDLINE_LINUX=""
GRUB_TERMINAL=console
EOF
run "initramfs" in_root update-initramfs -u -k all
mkdir -p "$ROOT/boot/grub"
# grub.cfg written here rather than by update-grub, which cannot see the disk from inside the build chroot.
# /boot/vmlinuz and /boot/initrd.img are links Ubuntu moves to each new kernel; on the appliance itself,
# update-grub runs normally after kernel updates and replaces this file with a full one.
# The boot entry runs without a password; editing it or opening the GRUB shell needs user nodelift's GRUB
# password, which the console writes to nodelift-password.cfg when the appliance password is set. Until then nobody
# can edit, so init=/bin/bash from the vCenter console is closed. No recovery entry.
cat > "$ROOT/boot/grub/grub.cfg" <<EOF
set timeout=0
set timeout_style=hidden
insmod part_gpt
insmod ext2
insmod gzio
insmod all_video
insmod password_pbkdf2
search --no-floppy --fs-uuid --set=root $ROOT_UUID
set superusers="nodelift"
if [ -f /boot/grub/nodelift-password.cfg ]; then source /boot/grub/nodelift-password.cfg; fi
menuentry 'Nodelift Migration Tools' --unrestricted {
  linux /boot/vmlinuz root=UUID=$ROOT_UUID ro quiet loglevel=3 consoleblank=0
  initrd /boot/initrd.img
}
EOF
# This grub.cfg uses the /boot/vmlinuz and /boot/initrd.img links, which follow kernel updates by themselves.
# update-grub would replace it with a generated file without the password, so it is diverted to a no-op.
in_root dpkg-divert --local --rename --add /usr/sbin/update-grub >/dev/null
printf '#!/bin/sh\necho "Nodelift: /boot/grub/grub.cfg is fixed (uses /boot/vmlinuz); update-grub is not used."\n' > "$ROOT/usr/sbin/update-grub"
chmod 755 "$ROOT/usr/sbin/update-grub"
# A standalone GRUB at the EFI fallback path (EFI/BOOT/BOOTX64.EFI): the VM boots without an NVRAM entry, every
# GRUB module is inside the file, and it reads the grub.cfg that update-grub keeps current on kernel updates.
printf 'search --no-floppy --fs-uuid --set=root %s\nconfigfile ($root)/boot/grub/grub.cfg\n' "$ROOT_UUID" > "$ROOT/tmp/early.cfg"
mkdir -p "$ROOT/boot/efi/EFI/BOOT"
run "GRUB (EFI)" in_root grub-mkstandalone -O x86_64-efi --modules="part_gpt ext2 search_fs_uuid configfile normal password_pbkdf2 test" \
  -o /boot/efi/EFI/BOOT/BOOTX64.EFI "boot/grub/grub.cfg=/tmp/early.cfg"
rm -f "$ROOT/tmp/early.cfg"
# The same disk on BIOS firmware (an HVM image without UEFI ticked): boot code in the MBR, GRUB's core image in the BIOS
# boot partition, modules next to grub.cfg. Only grub-pc-bin is installed, so no package update rewrites the MBR.
# Only root and prefix here: GRUB then loads normal.mod and reads grub.cfg as its main menu, so timeout=0 applies.
printf 'search --no-floppy --fs-uuid --set=root %s\nset prefix=($root)/boot/grub\n' "$ROOT_UUID" > "$ROOT/tmp/early-bios.cfg"
mkdir -p "$ROOT/boot/grub/i386-pc"
cp "$ROOT"/usr/lib/grub/i386-pc/*.mod "$ROOT"/usr/lib/grub/i386-pc/*.lst "$ROOT"/usr/lib/grub/i386-pc/boot.img "$ROOT/boot/grub/i386-pc/"
run "GRUB (BIOS) core image" in_root grub-mkimage -O i386-pc -d /usr/lib/grub/i386-pc -c /tmp/early-bios.cfg -p /boot/grub \
  -o /boot/grub/i386-pc/core.img biosdisk part_gpt ext2 search search_fs_uuid
run "GRUB (BIOS) boot sector" in_root /usr/lib/grub/i386-pc/grub-bios-setup --skip-fs-probe -d /boot/grub/i386-pc "$LOOP"
rm -f "$ROOT/tmp/early-bios.cfg"
ok "first boot step, console on tty1 only, SSH off (nodelift-ops only), GRUB locked, idle shells close after 30 min"

step "Clean up the image"
in_root apt-get clean
if [[ -n "$CA_CERT" ]]; then rm -f "$ROOT$BUILD_CA"; run "drop the build CA" in_root update-ca-certificates --fresh; fi
rm -rf "$ROOT"/var/lib/apt/lists/* "$ROOT"/tmp/* "$ROOT"/var/tmp/* "$ROOT"/root/.npm "$ROOT"/root/.cache
find "$ROOT/var/log" -type f -exec truncate -s 0 {} +
: > "$ROOT/etc/machine-id"; rm -f "$ROOT/var/lib/dbus/machine-id"
rm -f "$ROOT/var/lib/nodelift/firstboot.done" "$ROOT/etc/nodelift/console-auth.json" "$ROOT/boot/grub/nodelift-password.cfg"
sed -i '/^VMM_ADMIN_PASSWORD=/d; /^VMM_ADMIN_PASSWORD_HASH=/d' "$ROOT/etc/vme-migrator.env"
unmount_chroot
if [[ $EFI_COPY == 1 ]]; then
  run "copy EFI files" mcopy -s -o -i "$P1" "$ROOT"/boot/efi/* ::/
  find "$ROOT/boot/efi" -mindepth 1 -delete
else
  umount "$ROOT/boot/efi"
fi
# Discarded free space becomes holes in the image file, so it stays sparse and the VMDK stays small.
run "discard free space" fstrim "$ROOT"
umount "$ROOT"
run "check file system" e2fsck -fy "$P2"
for l in $EXTRA_LOOPS; do losetup -d "$l"; done; EXTRA_LOOPS=""
losetup -d "$LOOP"; LOOP=""
ok "machine-id, SSH host keys, logs and the password removed"

if want ova; then
step "OVA"
STAGE="$BUILD/ova"; mkdir -p "$STAGE"
DISK="$NAME-system.vmdk"
run "VMDK (streamOptimized)" qemu-img convert -p -f raw -O vmdk -o subformat=streamOptimized,compat6,adapter_type=lsilogic "$RAW" "$STAGE/$DISK"
OS_BYTES=$((OS_GB * 1024 * 1024 * 1024))
POP_BYTES="$(qemu-img info --output=json "$STAGE/$DISK" | sed -n 's/.*"actual-size": \([0-9]*\).*/\1/p' | head -1)"
FILE_BYTES="$(stat -c %s "$STAGE/$DISK")"
WORK_BYTES=$((WORK_GB * 1024 * 1024 * 1024))
sed -e "s/@NAME@/$NAME/g" -e "s/@VERSION@/$VERSION/g" -e "s/@DISK@/$DISK/g" -e "s/@FILE_BYTES@/$FILE_BYTES/g" \
    -e "s/@OS_BYTES@/$OS_BYTES/g" -e "s/@POP_BYTES@/${POP_BYTES:-$FILE_BYTES}/g" -e "s/@WORK_BYTES@/$WORK_BYTES/g" \
    "$HERE/nodelift.ovf.in" > "$STAGE/$NAME.ovf"
( cd "$STAGE" && for f in "$NAME.ovf" "$DISK"; do printf 'SHA256(%s)= %s\n' "$f" "$(sha256sum "$f" | cut -d' ' -f1)"; done > "$NAME.mf" )
# The descriptor must be the first file in an OVA, then the manifest, then the disk.
( cd "$STAGE" && tar --format=ustar -cf "$OUT/$NAME.ova" "$NAME.ovf" "$NAME.mf" "$DISK" )
rm -rf "$STAGE"
ok "$OUT/$NAME.ova ($(du -h "$OUT/$NAME.ova" | cut -f1))"
fi

if want qcow2; then
step "qcow2 (VME / HVM)"
# Compressed: the free space is already holes in the raw image, so the file holds only the used blocks.
run "qcow2" qemu-img convert -p -f raw -O qcow2 -c "$RAW" "$OUT/$NAME.qcow2"
ok "$OUT/$NAME.qcow2 ($(du -h "$OUT/$NAME.qcow2" | cut -f1))"
fi

( cd "$OUT" && sha256sum $(want ova && echo "$NAME.ova") $(want qcow2 && echo "$NAME.qcow2") > SHA256SUMS )
ok "$OUT/SHA256SUMS"
echo
want ova && echo "   vCenter: Deploy OVF Template with $NAME.ova, fill in Customize template (or leave it empty for DHCP),"
want ova && echo "   power on, then open the VM console: it asks for the password."
want qcow2 && echo "   VME: add $NAME.qcow2 as a virtual image (UEFI or BIOS), create an instance with 4 vCPU / 8 GB and a second disk of 100 GB or more"
want qcow2 && echo "   for the work folder, power on, then open the console: it asks for the password and sets the network."
true
