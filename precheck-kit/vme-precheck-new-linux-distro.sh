#!/usr/bin/env bash
# vme-precheck-new-linux-distro.sh
# Pre-migration check for a Linux VM moving from VMware to HPE VME (HVM).
# Works for any migration method: VME Migration Plan, Veeam, Zerto.
#
#   sudo bash vme-precheck-new-linux-distro.sh            check, then ask per fix (y/N)
#   sudo bash vme-precheck-new-linux-distro.sh --check    check only, change nothing
#   sudo bash vme-precheck-new-linux-distro.sh --yes      check and apply every fix
#   sudo bash vme-precheck-new-linux-distro.sh --fix=virtio,fstab   apply selected fixes only
#   (keys: virtio, agent, fstab; shown as [FIX] <key> in --check mode)
#   Add --lang=id for Indonesian output (default: English).
#
# Output is also saved to a log file in the current folder. The script never reboots the VM.
set -uo pipefail

MODE=ask
FIXES=""
VLANG=en
for arg in "$@"; do
  case "$arg" in
    --check)   MODE=check ;;
    --yes)     MODE=yes ;;
    --fix=*)   MODE=fix; FIXES=",${arg#--fix=}," ;;
    --lang=*)  VLANG="${arg#--lang=}" ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (use --check, --yes, --fix=..., --lang=en|id)"; exit 2 ;;
  esac
done

# T <indonesian> <english>
T() { if [ "$VLANG" = id ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

[ "$(id -u)" -eq 0 ] || { T "Jalankan sebagai root (sudo)." "Run as root (sudo)."; echo; exit 1; }

# Without a terminal (e.g. ssh host 'bash -s' < script) the script cannot ask.
if [ "$MODE" = ask ] && ! (: </dev/tty) 2>/dev/null; then
  T "Tidak ada terminal interaktif, otomatis pakai mode --check." "No interactive terminal, switching to --check mode."; echo
  MODE=check
fi

LOG="$PWD/vme-precheck-$(hostname)-$(date +%Y%m%d-%H%M).log"
exec > >(tee -a "$LOG") 2>&1

OK=0; WARN=0; FAIL=0; FIXED=0
ok()    { echo "   [OK]    $*"; OK=$((OK+1)); }
warn()  { echo "   [WARN]  $*"; WARN=$((WARN+1)); }
fail()  { echo "   [FAIL]  $*"; FAIL=$((FAIL+1)); }
fixed() { echo "   [FIXED] $*"; FIXED=$((FIXED+1)); }
info()  { echo "           $*"; }
head_() { echo; echo "== $*"; }

# ask <key> <question>. The key is used by --fix=... and shown as [FIX].
ask() {
  case "$MODE" in
    yes)   echo "   -> $1: $2 [$(T 'otomatis: ya' 'auto: yes')]"; return 0 ;;
    check) echo "   [FIX]   $1: $2"; return 1 ;;
    fix)   case "$FIXES" in
             *",$1,"*) echo "   -> $1: $2 [$(T dipilih selected)]"; return 0 ;;
             *)        echo "   [FIX]   $1: $2 ($(T 'tidak dipilih' 'not selected'))"; return 1 ;;
           esac ;;
  esac
  local a
  printf '   -> %s [y/N] ' "$2"
  read -r a </dev/tty
  [[ "$a" =~ ^([Yy]|[Yy]es|[Ii]ya|[Yy]a)$ ]]
}

# SLES 11 (mkinitrd, no dracut/os-release) has its own script.
if [ -f /etc/SuSE-release ] && grep -q 'VERSION = 11' /etc/SuSE-release; then
  T "Terdeteksi SLES 11. Pakai vme-precheck-sles11-rhellold.sh untuk OS ini." \
    "SLES 11 detected. Use vme-precheck-sles11-rhellold.sh for this OS."; echo
  exit 2
fi
[ -f /etc/os-release ] || { T "/etc/os-release tidak ada, distro tidak dikenali." "/etc/os-release not found, unknown distro."; echo; exit 2; }
. /etc/os-release
FAM=other
case " $ID ${ID_LIKE:-} " in
  *" debian "*|*" ubuntu "*)            FAM=deb ;;
  *" rhel "*|*" fedora "*|*" centos "*) FAM=rhel ;;
  *" suse "*|*" sles "*)                FAM=suse ;;
esac

pkg_install() {
  case "$FAM" in
    deb)  apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" ;;
    rhel) if command -v dnf >/dev/null; then dnf install -y "$@"; else yum install -y "$@"; fi ;;
    suse) zypper -n install "$@" ;;
    *)    return 1 ;;
  esac
}

echo "VME pre-migration check | $(hostname) | $(date '+%F %T') | mode: $MODE"

# ---------------------------------------------------------------------------
head_ "1. $(T 'Sistem operasi' 'Operating system')"
info "OS     : ${PRETTY_NAME:-$ID}"
info "Kernel : $(uname -r)"
[ "$FAM" = other ] && warn "$(T "Distro '$ID' belum dikenali script ini, perbaikan otomatis dinonaktifkan." \
                                "Distro '$ID' is not recognized by this script; automatic fixes are disabled.")"
kmaj=$(uname -r | cut -d. -f1); kmin=$(uname -r | cut -d. -f2)
if [ "$kmaj" -lt 3 ] || { [ "$kmaj" -eq 3 ] && [ "$kmin" -lt 4 ]; }; then
  warn "$(T 'Kernel lebih tua dari 3.4: virtio_scsi tidak ada. Disk di VME harus tipe VirtIO (bukan VirtIO SCSI).' \
            'Kernel older than 3.4: no virtio_scsi. Disks on VME must use VirtIO (not VirtIO SCSI).')"
else
  ok "$(T 'Versi kernel mendukung VirtIO' 'Kernel version supports VirtIO')"
fi

# ---------------------------------------------------------------------------
head_ "2. Pending reboot"
latest=$(ls /lib/modules 2>/dev/null | sort -V | tail -1)
if [ -f /var/run/reboot-required ] || { [ -n "$latest" ] && [ "$latest" != "$(uname -r)" ]; }; then
  warn "$(T "Ada reboot tertunda (kernel terbaru terpasang: $latest)." "A reboot is pending (newest installed kernel: $latest).")"
  info "$(T 'Reboot dulu di VMware dan pastikan VM sehat sebelum migrasi.' 'Reboot on VMware first and make sure the VM is healthy before migrating.')"
else
  ok "$(T 'Tidak ada reboot tertunda' 'No pending reboot')"
fi

# ---------------------------------------------------------------------------
head_ "3. $(T 'Ruang /boot' '/boot space')"
boot_free=$(df -Pm /boot | awk 'NR==2 {print $4}')
if [ "${boot_free:-0}" -lt 100 ]; then
  warn "$(T "/boot tersisa ${boot_free} MB. Rebuild initramfs bisa gagal; hapus kernel lama dulu." \
            "/boot has ${boot_free} MB free. Rebuilding initramfs may fail; remove old kernels first.")"
else
  ok "$(T "/boot tersisa ${boot_free} MB" "/boot has ${boot_free} MB free")"
fi

# ---------------------------------------------------------------------------
head_ "4. $(T 'Driver VirtIO di initramfs' 'VirtIO drivers in initramfs')"
MODS="virtio_pci virtio_blk virtio_scsi virtio_net"

initrd_list() {
  case "$FAM" in
    deb) lsinitramfs "/boot/initrd.img-$1" 2>/dev/null ;;
    *)   lsinitrd -k "$1" 2>/dev/null ;;
  esac
}

# Print modules missing for kernel $1 (empty = complete).
missing_for() {
  local k=$1 content m out=""
  content=$(initrd_list "$k")
  for m in $MODS; do
    grep -q "/${m}\.ko" "/lib/modules/$k/modules.builtin" 2>/dev/null && continue
    grep -q "/${m}\.ko" <<<"$content" && continue
    out+="$m "
  done
  echo "${out% }"
}

check_virtio() {
  local k miss bad=0 n=0
  for kdir in /lib/modules/*/; do
    [ -d "$kdir" ] || continue
    k=$(basename "$kdir")
    [ -n "$(initrd_list "$k")" ] || continue
    n=$((n+1))
    miss=$(missing_for "$k")
    if [ -z "$miss" ]; then
      echo "           $k : $(T lengkap complete)"
    else
      echo "           $k : $(T kurang missing) $miss"; bad=1
    fi
  done
  if [ "$n" -eq 0 ]; then echo "           $(T 'tidak ada initramfs yang bisa diperiksa' 'no initramfs could be inspected')"; return 1; fi
  return $bad
}

fix_virtio() {
  case "$FAM" in
    deb)
      local conf=/etc/initramfs-tools/modules
      cp -n "$conf" "$conf.bak-vme"
      for m in $MODS; do grep -qx "$m" "$conf" || echo "$m" >> "$conf"; done
      update-initramfs -u -k all ;;
    rhel|suse)
      command -v dracut >/dev/null || { echo "dracut not found"; return 1; }
      echo "add_drivers+=\" $MODS \"" > /etc/dracut.conf.d/vme-virtio.conf
      dracut -f --regenerate-all ;;
    *) return 1 ;;
  esac
}

if check_virtio; then
  ok "$(T 'virtio_pci, virtio_blk, virtio_scsi, virtio_net ada di semua kernel' 'virtio_pci, virtio_blk, virtio_scsi, virtio_net present for every kernel')"
elif ask virtio "$(T 'Driver VirtIO belum lengkap. Tambahkan ke initramfs sekarang?' 'VirtIO drivers incomplete. Add them to the initramfs now?')"; then
  if fix_virtio >/dev/null 2>&1 && check_virtio; then
    fixed "$(T 'Driver VirtIO ditambahkan ke initramfs semua kernel' 'VirtIO drivers added to the initramfs of every kernel')"
  else
    fail "$(T 'Gagal melengkapi driver VirtIO (modul mungkin tidak tersedia di kernel ini)' 'Could not complete VirtIO drivers (modules may not exist for this kernel)')"
  fi
else
  fail "$(T 'Driver VirtIO belum lengkap. VM bisa gagal boot di VME (dracut emergency).' 'VirtIO drivers incomplete. The VM may fail to boot on VME (dracut emergency).')"
fi

# ---------------------------------------------------------------------------
head_ "5. QEMU guest agent"
# The binary lives in /usr/bin (SUSE/RHEL) or /usr/sbin (Debian/Ubuntu); also check the package database.
has_qga() {
  command -v qemu-ga >/dev/null 2>&1 && return 0
  [ -x /usr/bin/qemu-ga ] || [ -x /usr/sbin/qemu-ga ] && return 0
  case "$FAM" in
    deb) dpkg-query -W -f='${Status}' qemu-guest-agent 2>/dev/null | grep -q "install ok installed" ;;
    rhel|suse) rpm -q qemu-guest-agent >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}
if has_qga; then
  ok "$(T 'qemu-guest-agent terpasang' 'qemu-guest-agent installed')"
elif ask agent "$(T 'qemu-guest-agent belum ada. Install sekarang (butuh akses repo)?' 'qemu-guest-agent missing. Install it now (needs repository access)?')"; then
  PKGLOG=$(mktemp)
  if pkg_install qemu-guest-agent >"$PKGLOG" 2>&1; then
    systemctl enable qemu-guest-agent >/dev/null 2>&1
    fixed "$(T 'qemu-guest-agent terpasang (aktif otomatis setelah jalan di VME)' 'qemu-guest-agent installed (starts automatically once running on VME)')"
    rm -f "$PKGLOG"
  else
    warn "$(T 'Install qemu-guest-agent gagal. Tidak menghalangi boot, tapi tanpa agent ini VME tidak tahu IP VM, dan install VME agent butuh IP itu. Perbaiki repo lalu jalankan lagi:' 'qemu-guest-agent install failed. This does not block booting, but without it VME cannot see the VM IP, which the VME agent install needs. Fix the repository and run this again:')"
    info "$(T 'Pesan terakhir package manager:' 'Last package manager output:')"
    grep -v '^[[:space:]]*$' "$PKGLOG" | tail -3 | sed 's/^/             /'
    case "$FAM" in
      suse)
        if [ -z "$(zypper -q lr 2>/dev/null)" ] || grep -qiE 'no repositories|not found in package names' "$PKGLOG"; then
          info "$(T 'Penyebab umum: SUSE belum diregistrasi, jadi tidak ada repo. Pilihan:' 'Common cause: SUSE is not registered, so there are no repositories. Options:')"
          info "  - $(T registrasi register): SUSEConnect -r <registration-code>"
          info "  - $(T 'SLE 15, pakai ISO Full (attach ke VM)' 'SLE 15, use the Full ISO (attach it to the VM)'): zypper ar -c \"dvd:/Module-Basesystem?devices=/dev/sr0\" sle-basesystem"
          info "  - $(T 'SLE 12, pakai ISO instalasi' 'SLE 12, use the install ISO'): zypper ar -c \"dvd:/?devices=/dev/sr0\" sle-dvd"
        fi ;;
      rhel)
        if grep -qiE 'not registered|no match for argument|no package|no enabled repositor' "$PKGLOG"; then
          info "$(T 'Penyebab umum: RHEL belum diregistrasi atau repo AppStream tidak aktif. Pilihan:' 'Common cause: RHEL is not registered or the AppStream repo is disabled. Options:')"
          info "  - $(T registrasi register): subscription-manager register"
          info "  - $(T 'pakai ISO instalasi sebagai repo lokal (paket ada di AppStream)' 'use the install ISO as a local repo (package is in AppStream)')"
        fi ;;
      deb)
        if grep -qiE 'unable to locate|could not resolve|failed to fetch|temporary failure' "$PKGLOG"; then
          info "$(T 'Penyebab umum: VM tidak bisa menjangkau mirror apt (internet/proxy/mirror lokal).' 'Common cause: the VM cannot reach an apt mirror (internet/proxy/local mirror).')"
        fi ;;
    esac
    rm -f "$PKGLOG"
  fi
else
  warn "$(T 'qemu-guest-agent belum ada (tidak menghalangi boot, tapi VME tidak dapat info IP/status).' 'qemu-guest-agent missing (does not block booting, but VME cannot read IP/status).')"
fi

# ---------------------------------------------------------------------------
head_ "6. $(T 'fstab dan root device' 'fstab and root device')"
BAD_DEV=$(awk '$1 ~ /^\/dev\/(sd|hd|xvd)[a-z]+[0-9]*$/ {print $1}' /etc/fstab)
if [ -z "$BAD_DEV" ]; then
  ok "$(T 'fstab tidak memakai nama device /dev/sdX' 'fstab does not use /dev/sdX device names')"
else
  info "$(T 'Baris yang memakai nama device (akan jadi /dev/vdX di VME):' 'Lines using device names (they become /dev/vdX on VME):')"
  grep -E '^[[:space:]]*/dev/(sd|hd|xvd)[a-z]+' /etc/fstab | sed 's/^/             /'
  if ask fstab "$(T 'Ganti ke UUID? (backup fstab dibuat otomatis)' 'Switch to UUID? (fstab is backed up automatically)')"; then
    bak="/etc/fstab.bak-vme-$(date +%Y%m%d%H%M%S)"
    cp /etc/fstab "$bak"
    allok=1
    for dev in $BAD_DEV; do
      uuid=$(blkid -s UUID -o value "$dev" 2>/dev/null)
      if [ -n "$uuid" ]; then
        sed -i "s|^\([[:space:]]*\)$dev\([[:space:]]\)|\1UUID=$uuid\2|" /etc/fstab
        info "$dev -> UUID=$uuid"
      else
        info "$dev: $(T 'UUID tidak ditemukan, baris dibiarkan' 'UUID not found, line left unchanged')"; allok=0
      fi
    done
    if [ "$allok" = 1 ]; then fixed "$(T 'fstab memakai UUID' 'fstab now uses UUID') (backup: $bak)"
    else warn "$(T 'Sebagian baris fstab belum diganti' 'Some fstab lines were not changed') (backup: $bak)"; fi
  else
    fail "$(T 'fstab memakai nama device. VM bisa gagal mount/boot di VME.' 'fstab uses device names. The VM may fail to mount/boot on VME.')"
  fi
fi
if grep -Eq 'root=/dev/(sd|hd|xvd)[a-z]' /proc/cmdline; then
  warn "$(T 'Kernel cmdline memakai root=/dev/sdX. Ganti ke root=UUID=... di konfigurasi GRUB secara manual.' 'Kernel cmdline uses root=/dev/sdX. Change it to root=UUID=... in the GRUB configuration manually.')"
fi

# ---------------------------------------------------------------------------
head_ "7. Network ($(T 'catat untuk setelah migrasi' 'note for after migration'))"
if command -v ip >/dev/null; then
  ip -o -4 addr show scope global | awk '{print "           " $2 "  " $4}'
  info "Gateway: $(ip route | awk '/^default/ {print $3; exit}')"
else
  warn "$(T "Perintah 'ip' tidak ada, catat konfigurasi network secara manual." "The 'ip' command is not available; record the network configuration manually.")"
fi
if ls /etc/netplan/*.yaml >/dev/null 2>&1 || ls /etc/sysconfig/network-scripts/ifcfg-* >/dev/null 2>&1 \
   || ls /etc/NetworkManager/system-connections/* >/dev/null 2>&1; then
  info "$(T 'Nama NIC biasanya berubah di VME (mis. ens192 -> enp1s0).' 'NIC names usually change on VME (e.g. ens192 -> enp1s0).')"
  info "$(T 'Siapkan akses console untuk menyesuaikan konfigurasi network setelah boot.' 'Have console access ready to adjust the network configuration after boot.')"
fi

# ---------------------------------------------------------------------------
head_ "8. $(T 'CD-ROM dan disk' 'CD-ROM and disks')"
media=$(lsblk -dnbo NAME,TYPE,SIZE 2>/dev/null | awk '$2=="rom" && $3>0 {print $1}')
if [ -n "$media" ]; then
  warn "$(T "Ada media di CD-ROM ($media). Lepas ISO di vCenter sebelum migrasi." "Media in CD-ROM ($media). Detach the ISO in vCenter before migrating.")"
else
  ok "$(T 'Tidak ada ISO ter-attach' 'No ISO attached')"
fi
total=$(lsblk -dnbo NAME,TYPE,SIZE | awk '$2=="disk" && $1 !~ /^(zram|loop)/ {s+=$3} END {printf "%.0f", s/1024/1024/1024}')
info "$(T "Total kapasitas disk: ${total} GB (siapkan ruang ini di datastore tujuan, disk dibuat thick)" "Total disk capacity: ${total} GB (reserve this on the target datastore; disks are created thick)")"
lsblk -dno NAME,SIZE,TYPE | awk '$3=="disk" && $1 !~ /^(zram|loop)/ {print "             " $1 "  " $2}'

# ---------------------------------------------------------------------------
head_ "$(T Ringkasan Summary)"
echo "   OK: $OK   FIXED: $FIXED   WARN: $WARN   FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "   $(T 'BELUM SIAP migrasi. Bereskan item [FAIL] di atas.' 'NOT READY for migration. Resolve the [FAIL] items above.')"
else
  echo "   $(T 'SIAP migrasi. Item [WARN] tidak menghalangi, tapi tetap ditinjau.' 'READY for migration. [WARN] items do not block, but review them.')"
  [ "$FIXED" -gt 0 ] && echo "   $(T 'Ada perubahan: reboot sekali di VMware untuk memastikan VM tetap boot normal.' 'Changes were made: reboot once on VMware to confirm the VM still boots normally.')"
fi
echo "   Log: $LOG"
[ "$FAIL" -eq 0 ]
