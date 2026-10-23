#!/bin/bash
# vme-precheck-sles11-rhellold.sh
# SLES 11 runbook phase 1: check and prepare the source VM on VMware before moving to HPE VME.
# On VME the disk is attached as SATA (ahci driver) and the NIC as e1000;
# change the VM definition on the VME host with hvm-sles11-rhellold-convert.sh.
#
#   bash vme-precheck-sles11-rhellold.sh            check, then ask per fix (y/N)
#   bash vme-precheck-sles11-rhellold.sh --check    check only, change nothing
#   bash vme-precheck-sles11-rhellold.sh --yes      check and apply every fix
#   bash vme-precheck-sles11-rhellold.sh --fix=modules,mkinitrd   apply selected fixes only
#   (keys: devicemap, fstab, menulst, modules, mkinitrd, udev, ifcfg; shown as [FIX] in --check)
#   Add --lang=id for Indonesian output (default: English).
#
# Snapshot the VM on VMware first. The script never reboots or restarts the network.
# Written for bash 3.2 (SLES 11 default).

MODE=ask
FIXES=""
VLANG=en
for arg in "$@"; do
  case "$arg" in
    --check)   MODE=check ;;
    --yes)     MODE=yes ;;
    --fix=*)   MODE=fix; FIXES=",${arg#--fix=}," ;;
    --lang=*)  VLANG="${arg#--lang=}" ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (use --check, --yes, --fix=..., --lang=en|id)"; exit 2 ;;
  esac
done

# T <indonesian> <english>
T() { if [ "$VLANG" = id ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

[ "$(id -u)" -eq 0 ] || { T "Jalankan sebagai root." "Run as root."; echo; exit 1; }
if [ ! -f /etc/SuSE-release ]; then
  T "Bukan SUSE. RHEL 5/6 belum didukung script ini; RHEL 7+ dan distro modern pakai vme-precheck-new-linux-distro.sh." \
    "Not SUSE. RHEL 5/6 is not supported by this script yet; for RHEL 7+ and modern distros use vme-precheck-new-linux-distro.sh."
  echo; exit 2
fi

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
# Fixes that change initrd configuration set WOULD_MKINITRD in check mode.
WOULD_MKINITRD=0
ask() {
  case "$MODE" in
    yes)   echo "   -> $1: $2 [$(T 'otomatis: ya' 'auto: yes')]"; return 0 ;;
    check)
      echo "   [FIX]   $1: $2"
      case "$1" in fstab|menulst|modules) WOULD_MKINITRD=1 ;; esac
      return 1 ;;
    fix)
      case "$FIXES" in
        *",$1,"*) echo "   -> $1: $2 [$(T dipilih selected)]"; return 0 ;;
      esac
      echo "   [FIX]   $1: $2 ($(T 'tidak dipilih' 'not selected'))"; return 1 ;;
  esac
  local a
  printf '   -> %s [y/N] ' "$2"
  read -r a </dev/tty
  case "$a" in y|Y|yes|Yes|ya|Ya|iya|Iya) return 0 ;; esac
  return 1
}

backup() {  # timestamped backup of a file
  local f=$1 b="$1.bak-vme-$(date +%Y%m%d%H%M%S)"
  cp -p "$f" "$b" && info "backup: $b"
}

KERNEL=$(uname -r)
INITRD="/boot/initrd-$KERNEL"
MENU=/boot/grub/menu.lst
DMAP=/boot/grub/device.map
SYSK=/etc/sysconfig/kernel
NEED_MKINITRD=0

echo "VME pre-migration check (SLES 11) | $(hostname) | $(date '+%F %T') | mode: $MODE"
T "PENTING: pastikan VM sudah di-snapshot di VMware sebelum menerapkan perbaikan." \
  "IMPORTANT: make sure the VM is snapshotted on VMware before applying fixes."; echo

# ---------------------------------------------------------------------------
head_ "1. $(T Sistem System) (runbook 1.1)"
info "OS     : $(head -1 /etc/SuSE-release)"
info "SP     : $(awk -F'= ' '/PATCHLEVEL/ {print $2}' /etc/SuSE-release)"
info "Kernel : $KERNEL"
grep -q 'VERSION = 11' /etc/SuSE-release || warn "$(T 'Bukan SLES 11. Script ini ditulis untuk SLES 11.' 'Not SLES 11. This script is written for SLES 11.')"
info "Root   : $(awk '$2=="/" {print $1}' /proc/mounts | tail -1)"
info "$(T 'Disk yang terlihat OS:' 'Disks seen by the OS:')"
for d in /sys/block/sd* /sys/block/hd* /sys/block/vd*; do
  [ -e "$d" ] || continue
  sz=$(( $(cat "$d/size") * 512 / 1024 / 1024 / 1024 ))
  info "  $(basename "$d")  ${sz} GB"
done

# ---------------------------------------------------------------------------
head_ "2. $(T 'Ruang /tmp, /var/tmp, /boot' 'Space in /tmp, /var/tmp, /boot')"
TMP_LOW=0
for m in /tmp /var/tmp /boot; do
  free=$(df -Pm "$m" | awk 'NR==2 {print $4}')
  info "$m $(T tersisa free:) ${free} MB"
  if [ "$m" = /boot ] && [ "$free" -lt 50 ]; then
    fail "$(T "/boot hampir penuh. Hapus kernel lama dengan rpm -e kernel-default-<versi> (jangan $KERNEL)." \
              "/boot is almost full. Remove old kernels with rpm -e kernel-default-<version> (not $KERNEL).")"
  elif [ "$m" = /tmp ] && [ "$free" -lt 500 ]; then
    TMP_LOW=1
  fi
done
if [ "$TMP_LOW" = 1 ]; then
  warn "$(T '/tmp di bawah 500 MB. mkinitrd akan memakai /root/tmp-initrd sebagai gantinya.' '/tmp has less than 500 MB. mkinitrd will use /root/tmp-initrd instead.')"
else
  ok "$(T 'Ruang cukup untuk mkinitrd' 'Enough space for mkinitrd')"
fi

# ---------------------------------------------------------------------------
head_ "3. $(T 'Rujukan disk by-id' 'by-id disk references') (runbook 1.2)"
BYID=$(grep -n "by-id" "$MENU" "$DMAP" /etc/fstab 2>/dev/null)
if [ -z "$BYID" ]; then
  ok "$(T 'Tidak ada rujukan by-id di menu.lst, device.map, fstab' 'No by-id references in menu.lst, device.map, fstab')"
else
  echo "$BYID" | sed 's/^/             /'

  # device.map: point to the current disk. On VME the SATA disk stays /dev/sda.
  if grep -q "by-id" "$DMAP" 2>/dev/null; then
    if ask devicemap "$(T 'Ganti rujukan by-id di device.map ke /dev/sdX?' 'Replace by-id references in device.map with /dev/sdX?')"; then
      backup "$DMAP"
      guessed=0; left=0
      for id in $(grep -o '/dev/disk/by-id/[^[:space:]]*' "$DMAP"); do
        tgt=$(readlink -f "$id" 2>/dev/null)
        if [ ! -b "$tgt" ]; then
          # Old physical disk ID (left over from P2V). Only the first disk can safely be assumed /dev/sda.
          if [ "$guessed" = 0 ] && grep -q "^(hd0)[[:space:]]*$id" "$DMAP"; then
            tgt=/dev/sda; guessed=1
          else
            info "$id $(T 'tidak bisa di-resolve, ganti manual' 'cannot be resolved, change it manually')"; left=1; continue
          fi
        fi
        sed -i "s|$id|$tgt|" "$DMAP"
        info "$id -> $tgt"
      done
      if [ "$left" = 0 ]; then fixed "device.map: $(grep -v '^#' "$DMAP" | tr '\n' ' ')"
      else fail "$(T 'Sebagian device.map masih by-id' 'Part of device.map still uses by-id')"; fi
    else
      fail "$(T 'device.map masih by-id. Muncul warning GrubDev2UnixDev dan bisa gagal boot di VME.' 'device.map still uses by-id. This causes GrubDev2UnixDev warnings and may fail to boot on VME.')"
    fi
  fi

  # fstab: replace by-id partitions with UUID when the link still resolves.
  if grep -q "^[[:space:]]*/dev/disk/by-id" /etc/fstab; then
    if ask fstab "$(T 'Ganti rujukan by-id di fstab ke UUID=?' 'Replace by-id references in fstab with UUID=?')"; then
      backup /etc/fstab
      left=0
      for id in $(awk '$1 ~ /^\/dev\/disk\/by-id\// {print $1}' /etc/fstab); do
        uuid=$(blkid -s UUID -o value "$(readlink -f "$id")" 2>/dev/null)
        if [ -n "$uuid" ]; then
          sed -i "s|^\([[:space:]]*\)$id\([[:space:]]\)|\1UUID=$uuid\2|" /etc/fstab
          info "$id -> UUID=$uuid"
        else
          info "$id $(T 'tidak bisa di-resolve, ganti manual (cek blkid)' 'cannot be resolved, change it manually (check blkid)')"; left=1
        fi
      done
      [ "$left" = 0 ] && fixed "$(T 'fstab memakai UUID' 'fstab now uses UUID')" || fail "$(T 'Sebagian fstab masih by-id' 'Part of fstab still uses by-id')"
      NEED_MKINITRD=1
    else
      fail "$(T 'fstab masih by-id. Rujukan ini putus di VME.' 'fstab still uses by-id. These references break on VME.')"
    fi
  fi

  # menu.lst: root= and resume= to the current partition names.
  if grep -E "(root|resume)=/dev/disk/by-id" "$MENU" >/dev/null 2>&1; then
    if ask menulst "$(T 'Ganti root=/resume= by-id di menu.lst ke /dev/sdXN?' 'Replace by-id root=/resume= in menu.lst with /dev/sdXN?')"; then
      backup "$MENU"
      left=0
      for id in $(grep -oE '(root|resume)=/dev/disk/by-id/[^[:space:]]*' "$MENU" | cut -d= -f2 | sort -u); do
        tgt=$(readlink -f "$id" 2>/dev/null)
        if [ -b "$tgt" ]; then
          sed -i "s|=$id|=$tgt|g" "$MENU"
          info "$id -> $tgt"
        else
          info "$id $(T 'tidak bisa di-resolve, ganti manual' 'cannot be resolved, change it manually')"; left=1
        fi
      done
      [ "$left" = 0 ] && fixed "$(T 'menu.lst memakai /dev/sdXN' 'menu.lst now uses /dev/sdXN')" || fail "$(T 'Sebagian menu.lst masih by-id' 'Part of menu.lst still uses by-id')"
      NEED_MKINITRD=1
    else
      fail "$(T 'menu.lst masih by-id. Kernel tidak menemukan root di VME.' 'menu.lst still uses by-id. The kernel will not find root on VME.')"
    fi
  fi
fi

# ---------------------------------------------------------------------------
head_ "4. INITRD_MODULES (runbook 1.3)"
# ahci is required: on VME the disk is attached as SATA. virtio as a fallback.
WANT="ahci virtio_pci virtio_blk virtio_net"
CUR=$(sed -n 's/^INITRD_MODULES="\(.*\)"/\1/p' "$SYSK")
info "$(T Sekarang Current): $CUR"

has_mod() { echo " $CUR " | grep -q " $1 "; }
MISSING=""; NOTAVAIL=""
for m in $WANT; do
  has_mod "$m" && continue
  if modinfo -k "$KERNEL" "$m" >/dev/null 2>&1; then MISSING="$MISSING $m"
  else NOTAVAIL="$NOTAVAIL $m"; fi
done
# virtio modules that do not exist for this kernel make mkinitrd FATAL (e.g. virtio_scsi on 2.6.27).
BROKEN=""
for m in $CUR; do
  case "$m" in virtio*) ;; *) continue ;; esac
  modinfo -k "$KERNEL" "$m" >/dev/null 2>&1 || BROKEN="$BROKEN $m"
done

[ -n "$NOTAVAIL" ] && warn "$(T "Tidak tersedia di kernel $KERNEL:$NOTAVAIL (dilewati)" "Not available for kernel $KERNEL:$NOTAVAIL (skipped)")"
if [ -n "$BROKEN" ]; then
  if ask modules "$(T "INITRD_MODULES berisi modul yang tidak ada di kernel ini:$BROKEN. Hapus dari daftar?" "INITRD_MODULES lists modules that do not exist for this kernel:$BROKEN. Remove them?")"; then
    [ -f "$SYSK.bak-vme" ] || cp -p "$SYSK" "$SYSK.bak-vme"
    for m in $BROKEN; do
      sed -i "/^INITRD_MODULES=/ { s/\"$m /\"/; s/ $m\"/\"/; s/ $m / /; s/\"$m\"/\"\"/ }" "$SYSK"
    done
    fixed "$(T 'Dihapus dari INITRD_MODULES' 'Removed from INITRD_MODULES'):$BROKEN"
    NEED_MKINITRD=1
  else
    fail "$(T "INITRD_MODULES berisi$BROKEN. mkinitrd akan FATAL." "INITRD_MODULES contains$BROKEN. mkinitrd will fail with FATAL.")"
  fi
fi

if [ -z "$MISSING" ]; then
  has_mod ahci && ok "$(T 'ahci dan modul virtio yang tersedia sudah ada di INITRD_MODULES' 'ahci and the available virtio modules are already in INITRD_MODULES')" \
               || fail "$(T 'ahci tidak tersedia. Disk SATA di VME tidak akan terbaca.' 'ahci is not available. The SATA disk on VME will not be readable.')"
elif ask modules "$(T "Tambahkan ke INITRD_MODULES:$MISSING?" "Add to INITRD_MODULES:$MISSING?")"; then
  [ -f "$SYSK.bak-vme" ] || cp -p "$SYSK" "$SYSK.bak-vme"
  sed -i "/^INITRD_MODULES=/ s/\"\$/$MISSING\"/" "$SYSK"
  sed -i '/^INITRD_MODULES=/ s/=" /="/' "$SYSK"
  fixed "$(T Ditambahkan Added):$MISSING (backup: $SYSK.bak-vme)"
  NEED_MKINITRD=1
else
  fail "$(T "Belum ada di INITRD_MODULES:$MISSING. Tanpa ahci VM gagal boot di VME (Could not find /dev/sdaX)." "Missing from INITRD_MODULES:$MISSING. Without ahci the VM fails to boot on VME (Could not find /dev/sdaX).")"
fi
info "$(T Hasil Result): $(grep ^INITRD_MODULES "$SYSK")"

# ---------------------------------------------------------------------------
head_ "5. Initrd (runbook 1.4 $(T dan and) 1.5)"
initrd_ok() {
  local c
  [ -s "$INITRD" ] || return 1
  c=$(lsinitrd "$INITRD" 2>/dev/null)
  echo "$c" | grep -q '/ahci\.ko' || return 1
  for m in virtio_pci virtio_blk; do
    modinfo -k "$KERNEL" "$m" >/dev/null 2>&1 || continue
    echo "$c" | grep -q "/$m\.ko" || return 1
  done
  return 0
}

if initrd_ok && [ "$NEED_MKINITRD" = 0 ] && [ "$WOULD_MKINITRD" = 0 ]; then
  ok "$INITRD $(T 'sudah memuat ahci dan virtio' 'already contains ahci and virtio')"
elif initrd_ok && [ "$NEED_MKINITRD" = 0 ]; then
  warn "$(T 'Initrd sekarang sudah memuat ahci/virtio, tapi harus dibangun ulang kalau perbaikan di atas diterapkan.' 'The current initrd already contains ahci/virtio, but it must be rebuilt if the fixes above are applied.')"
  ask mkinitrd "$(T 'Jalankan mkinitrd setelah perbaikan di atas?' 'Run mkinitrd after the fixes above?')" || true
else
  [ "$NEED_MKINITRD" = 1 ] && info "$(T 'Konfigurasi berubah, initrd harus dibangun ulang.' 'Configuration changed; the initrd must be rebuilt.')"
  initrd_ok || info "$(T 'Initrd sekarang belum memuat ahci/virtio.' 'The current initrd does not contain ahci/virtio yet.')"
  REMOTE=$(awk '$3 ~ /^(nfs|nfs4|cifs|smbfs)$/ {print $2}' /proc/mounts)
  if [ -n "$REMOTE" ]; then
    warn "$(T "Ada mount jaringan: $(echo $REMOTE). Kalau hang, mkinitrd bisa diam lama." "Network mounts present: $(echo $REMOTE). If one hangs, mkinitrd can stall for a long time.")"
    info "$(T 'Cek dari SSH kedua' 'Check from a second SSH session'): ps -eo pid,stat,wchan:30,cmd | grep -E 'mkinitrd| D '"
  fi
  if ask mkinitrd "$(T 'Jalankan mkinitrd sekarang? (bisa lama di server dengan uptime panjang)' 'Run mkinitrd now? (can take long on servers with long uptime)')"; then
    echo
    echo "   !! $(T "Setelah baris 'Root device:' muncul, JANGAN Ctrl+C. mkinitrd sedang menulis ke /boot." "Once the 'Root device:' line appears, DO NOT press Ctrl+C. mkinitrd is writing to /boot.")"
    echo "   !! $(T 'Sebelum baris itu muncul, Ctrl+C masih aman.' 'Before that line appears, Ctrl+C is still safe.')"
    echo
    OUT="$PWD/mkinitrd-$(date +%Y%m%d%H%M%S).out"
    if [ "$TMP_LOW" = 1 ]; then
      mkdir -p /root/tmp-initrd
      TMPDIR=/root/tmp-initrd mkinitrd 2>&1 | tee "$OUT"
      rc=${PIPESTATUS[0]}
      rm -rf /root/tmp-initrd
    else
      mkinitrd 2>&1 | tee "$OUT"
      rc=${PIPESTATUS[0]}
    fi
    echo
    if [ "$rc" -ne 0 ] || grep -q "FATAL" "$OUT"; then
      fail "$(T "mkinitrd gagal (lihat $OUT). Initrd lama mungkin masih dipakai; jangan reboot sebelum beres." "mkinitrd failed (see $OUT). The old initrd may still be in use; do not reboot until this is resolved.")"
    elif grep -q "GrubDev2UnixDev" "$OUT"; then
      fail "$(T 'mkinitrd selesai tapi ada warning GrubDev2UnixDev. Bereskan rujukan by-id (bagian 3) lalu ulangi.' 'mkinitrd finished with GrubDev2UnixDev warnings. Fix the by-id references (section 3) and run again.')"
    elif initrd_ok; then
      fixed "$(T 'Initrd dibangun ulang' 'Initrd rebuilt'): $(ls -lh "$INITRD" | awk '{print $5, $6, $7, $8}')"
    else
      fail "$(T 'Initrd selesai dibangun tapi ahci/virtio tidak ditemukan di dalamnya.' 'Initrd was rebuilt but ahci/virtio are not inside it.')"
    fi
  else
    fail "$(T 'Initrd belum memuat ahci/virtio. VM gagal boot di VME.' 'The initrd does not contain ahci/virtio. The VM will fail to boot on VME.')"
  fi
fi
info "$(T 'Isi initrd yang relevan:' 'Relevant initrd contents:')"
lsinitrd "$INITRD" 2>/dev/null | grep -oE '[a-z0-9_]+\.ko' | grep -E '^(ahci|virtio|mptspi|mptsas|vmw_pvscsi|ata_piix)' \
  | sort -u | tr '\n' ' ' | sed 's/^/             /'; echo

# ---------------------------------------------------------------------------
head_ "6. Network (runbook 1.6)"
ACTIVE=$(ip route 2>/dev/null | awk '/^default/ {print $5; exit}')
GW=$(ip route 2>/dev/null | awk '/^default/ {print $3; exit}')
ip -o -4 addr show scope global 2>/dev/null | awk '{print "             " $2 "  " $4}'
info "Gateway: ${GW:-$(T 'tidak ada' none)}   $(T 'Interface prod' 'Production interface'): ${ACTIVE:-$(T 'tidak terdeteksi' 'not detected')}"
info "ifcfg  : $(ls /etc/sysconfig/network/ifcfg-* 2>/dev/null | xargs -n1 basename | tr '\n' ' ')"
[ -s /etc/sysconfig/network/routes ] && info "routes : $(tr '\n' ' ' < /etc/sysconfig/network/routes)"
RULES=/etc/udev/rules.d/70-persistent-net.rules
NRULES=$(grep -c 'SUBSYSTEM' "$RULES" 2>/dev/null); NRULES=${NRULES:-0}
info "70-persistent-net.rules: $NRULES $(T entri entries)"

# ---------------------------------------------------------------------------
head_ "7. $(T 'Siapkan network untuk VME' 'Prepare network for VME') (runbook 1.7)"
# Rules are emptied so the NIC on VME is named eth0; the production IP must be in ifcfg-eth0.
NETDONE=1
if [ "$NRULES" -gt 0 ]; then
  if ask udev "$(T 'Kosongkan 70-persistent-net.rules (backup ke /root) supaya NIC di VME jadi eth0?' 'Empty 70-persistent-net.rules (backup to /root) so the NIC on VME becomes eth0?')"; then
    cp -p "$RULES" "/root/70-persistent-net.rules.bak-vme-$(date +%Y%m%d%H%M%S)"
    : > "$RULES"
    fixed "$(T '70-persistent-net.rules dikosongkan (backup di /root)' '70-persistent-net.rules emptied (backup in /root)')"
  else
    NETDONE=0
    warn "$(T 'Rules belum dikosongkan. Di VME NIC bisa dapat nama selain eth0 dan IP tidak naik.' 'Rules not emptied. On VME the NIC may get a name other than eth0 and the IP will not come up.')"
  fi
else
  ok "$(T '70-persistent-net.rules sudah kosong' '70-persistent-net.rules is already empty')"
fi

if [ -n "$ACTIVE" ] && [ "$ACTIVE" != eth0 ]; then
  SRC=/etc/sysconfig/network/ifcfg-$ACTIVE
  DST=/etc/sysconfig/network/ifcfg-eth0
  if [ ! -f "$SRC" ]; then
    warn "$(T "IP prod ada di $ACTIVE tapi $SRC tidak ditemukan. Buat ifcfg-eth0 manual." "The production IP is on $ACTIVE but $SRC was not found. Create ifcfg-eth0 manually.")"
  elif [ -f "$DST" ] && [ "$(grep '^IPADDR=' "$DST")" = "$(grep '^IPADDR=' "$SRC")" ] \
       && ! grep -qE '^(LLADDR|UNIQUE)=' "$DST"; then
    ok "$(T "ifcfg-eth0 sudah berisi IP prod dari $ACTIVE" "ifcfg-eth0 already holds the production IP from $ACTIVE")"
  elif ask ifcfg "$(T "IP prod ada di $ACTIVE. Salin $SRC ke ifcfg-eth0 (tanpa LLADDR/UNIQUE)?" "The production IP is on $ACTIVE. Copy $SRC to ifcfg-eth0 (without LLADDR/UNIQUE)?")"; then
    [ -f "$DST" ] && backup "$DST"
    grep -vE '^(LLADDR|UNIQUE)=' "$SRC" > "$DST"
    fixed "$(T "ifcfg-eth0 dibuat dari ifcfg-$ACTIVE (ifcfg-$ACTIVE tetap ada)" "ifcfg-eth0 created from ifcfg-$ACTIVE (ifcfg-$ACTIVE kept)")"
    info "$(T Isi Content): $(grep -E '^(BOOTPROTO|IPADDR|NETMASK|PREFIXLEN|STARTMODE)=' "$DST" | tr '\n' ' ')"
  else
    NETDONE=0
    warn "$(T 'IP prod belum ada di ifcfg-eth0. Di VME interface-nya eth0, jadi IP tidak naik.' 'The production IP is not in ifcfg-eth0 yet. On VME the interface is eth0, so the IP will not come up.')"
  fi
elif [ -f /etc/sysconfig/network/ifcfg-eth0 ] && grep -qE '^(LLADDR|UNIQUE)=' /etc/sysconfig/network/ifcfg-eth0; then
  if ask ifcfg "$(T 'ifcfg-eth0 terikat ke MAC lama (LLADDR/UNIQUE). Hapus baris itu?' 'ifcfg-eth0 is bound to the old MAC (LLADDR/UNIQUE). Remove those lines?')"; then
    backup /etc/sysconfig/network/ifcfg-eth0
    sed -i -r '/^(LLADDR|UNIQUE)=/d' /etc/sysconfig/network/ifcfg-eth0
    fixed "$(T 'LLADDR/UNIQUE dihapus dari ifcfg-eth0' 'LLADDR/UNIQUE removed from ifcfg-eth0')"
  else
    NETDONE=0
    warn "$(T 'ifcfg-eth0 masih terikat ke MAC lama.' 'ifcfg-eth0 is still bound to the old MAC.')"
  fi
elif [ "$ACTIVE" = eth0 ]; then
  ok "$(T 'IP prod sudah di eth0' 'The production IP is already on eth0')"
fi
[ "$NETDONE" = 1 ] && info "$(T 'Jangan rcnetwork restart atau reboot. Perubahan berlaku di boot berikutnya.' 'Do not run rcnetwork restart or reboot. Changes take effect on the next boot.')"

# ---------------------------------------------------------------------------
head_ "8. $(T 'Sisa baremetal (runbook 1.8, catat saja)' 'Bare-metal leftovers (runbook 1.8, note only)')"
SVC=$(chkconfig --list 2>/dev/null | grep -iE "multipath|hpasm|hp-health|hp-snmp" | awk '{print $1}' | tr '\n' ' ')
[ -n "$SVC" ] && info "$(T 'Agent HP/multipath' 'HP/multipath agents'): $SVC ($(T 'matikan setelah cutover, konfirmasi owner' 'disable after cutover, confirm with the owner'))" \
              || info "$(T 'Tidak ada agent HP/multipath' 'No HP/multipath agents')"
NETFS=$(awk '$3 ~ /^(nfs|nfs4|cifs|smbfs)$/ {print $2 " (" $3 ")"}' /etc/fstab | tr '\n' ' ')
[ -n "$NETFS" ] && info "$(T 'Mount jaringan di fstab' 'Network mounts in fstab'): $NETFS ($(T 'cek setelah boot di VME' 'check after booting on VME'))" \
                || info "$(T 'Tidak ada mount CIFS/NFS di fstab' 'No CIFS/NFS mounts in fstab')"
info "$(T 'Cek media di CD-ROM VMware secara manual, lepas sebelum backup.' 'Check the VMware CD-ROM for media manually and detach it before backup.')"

# ---------------------------------------------------------------------------
head_ "$(T Ringkasan Summary)"
echo "   OK: $OK   FIXED: $FIXED   WARN: $WARN   FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "   $(T 'BELUM SIAP. Bereskan item [FAIL] di atas.' 'NOT READY. Resolve the [FAIL] items above.')"
else
  echo "   $(T 'SIAP untuk backup/migrasi. Item [WARN] tetap ditinjau.' 'READY for backup/migration. Review the [WARN] items.')"
  echo "   $(T 'Jangan reboot VM source. Setelah restore di VME (powered off),' 'Do not reboot the source VM. After restoring on VME (powered off),')"
  echo "   $(T 'ubah disk ke SATA dan NIC ke e1000 dengan hvm-sles11-rhellold-convert.sh di host VME.' 'change the disk to SATA and the NIC to e1000 with hvm-sles11-rhellold-convert.sh on the VME host.')"
fi
echo "   Log: $LOG"
[ "$FAIL" -eq 0 ]
