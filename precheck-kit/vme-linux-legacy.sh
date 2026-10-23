#!/usr/bin/env bash
# vme-linux-legacy.sh
# Older Linux moving from VMware to HPE VME (HVM): the parts of a VMware guest that break on new hardware.
#
#   sudo bash vme-linux-legacy.sh --phase=before            check, then ask per fix (y/N)
#   sudo bash vme-linux-legacy.sh --phase=after --check     check only, change nothing
#   sudo bash vme-linux-legacy.sh --phase=before --yes      check and apply every fix
#   sudo bash vme-linux-legacy.sh --phase=after --fix=xorg,vmtools   apply selected fixes only
#   (before keys: firstboot, netrules, hwaddr; after keys: xorg, vmtools, netrules, hwaddr)
#   Add --lang=id for Indonesian output (default: English).
#
#   X display driver  xorg.conf with the VMware driver (vmware, vmwlegacy, vmmouse) finds no screen on VME.
#   VMware Tools      started at boot, it puts its own xorg.conf back.
#   udev NIC names    70-persistent-net.rules keeps the VMware MAC, so the NIC on VME becomes eth1, eth4...
#   ifcfg HWADDR      a RHEL-family ifcfg bound to the VMware MAC: the interface does not come up on VME.
#
# The X driver and VMware Tools are still in use while the VM runs on VMware, so the before phase leaves
# them alone: "firstboot" installs a one-time boot step that applies the after-phase fixes (xorg, vmtools)
# on the first boot outside VMware (DMI vendor), then removes itself. Backups go to
# /var/lib/vme-precheck/backup. Written for bash 3.2 (SLES 11, RHEL 5) and newer. Never reboots the VM.
set -uo pipefail

PHASE=""
MODE=ask
FIXES=""
VLANG=en
FIRSTBOOT=0
for arg in "$@"; do
  case "$arg" in
    --phase=*)   PHASE="${arg#--phase=}" ;;
    --check)     MODE=check ;;
    --yes)       MODE=yes ;;
    --fix=*)     MODE=fix; FIXES=",${arg#--fix=}," ;;
    --lang=*)    VLANG="${arg#--lang=}" ;;
    --firstboot) FIRSTBOOT=1 ;;
    -h|--help)   sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg"; exit 2 ;;
  esac
done

T() { if [ "$VLANG" = id ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

case "$PHASE" in
  before|after) ;;
  *) T "Pilih --phase=before (sebelum migrasi) atau --phase=after (sesudah migrasi)." \
       "Choose --phase=before (before migration) or --phase=after (after migration)."; echo; exit 2 ;;
esac

# VME_ROOT prefixes every path; it exists only for the kit's own tests.
R="${VME_ROOT:-}"
[ -n "$R" ] || [ "$(id -u)" -eq 0 ] || { T "Jalankan sebagai root (sudo)." "Run as root (sudo)."; echo; exit 1; }
if [ "$MODE" = ask ] && ! (: </dev/tty) 2>/dev/null; then MODE=check; fi

STATE_DIR=$R/var/lib/vme-precheck
BK=$STATE_DIR/backup
XCONF=$R/etc/X11/xorg.conf
XDIR=$R/etc/X11/xorg.conf.d
NR=$R/etc/udev/rules.d/70-persistent-net.rules
IFD_RH=$R/etc/sysconfig/network-scripts
IFD_SUSE=$R/etc/sysconfig/network
DEB_IF=$R/etc/network/interfaces
HOOK_BIN=$R/usr/local/sbin/vme-linux-legacy.sh
HOOK_UNIT=$R/etc/systemd/system/vme-legacy-firstboot.service
HOOK_INIT=$R/etc/init.d/vme-legacy-firstboot
# VMware's own Tools package only. open-vm-tools (vmtoolsd, vgauthd) checks the hypervisor itself and stays
# idle outside VMware, so it is left alone.
VMT_SVC="vmware-tools vmware-tools-services"
VMRE='^[[:space:]]*Driver[[:space:]]+"(vmware|vmwlegacy|vmmouse)"'

vendor() {
  local v=""
  [ -r "$R/sys/class/dmi/id/sys_vendor" ] && v=$(cat "$R/sys/class/dmi/id/sys_vendor" 2>/dev/null)
  if [ -z "$v" ] && [ -z "$R" ] && command -v dmidecode >/dev/null 2>&1; then v=$(dmidecode -s system-manufacturer 2>/dev/null | head -1); fi
  echo "$v"
}

# The boot step runs quietly and only outside VMware; an unknown vendor waits for the next boot.
if [ "$FIRSTBOOT" = 1 ]; then
  case "$(vendor)" in *VMware*|"") exit 0 ;; esac
  mkdir -p "$STATE_DIR"
  exec >> "$STATE_DIR/firstboot.log" 2>&1
  echo; echo "== $(date '+%F %T') first boot outside VMware"
fi

OK=0; WARN=0; FAIL=0; FIXED=0
ok()    { echo "   [OK]    $*"; OK=$((OK+1)); }
warn()  { echo "   [WARN]  $*"; WARN=$((WARN+1)); }
fail()  { echo "   [FAIL]  $*"; FAIL=$((FAIL+1)); }
fixed() { echo "   [FIXED] $*"; FIXED=$((FIXED+1)); }
info()  { echo "           $*"; }
head_() { echo; echo "== $*"; }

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
  case "$a" in y|Y|yes|ya|iya) return 0 ;; *) return 1 ;; esac
}

# Copy a file (following a symlink) into the backup folder and print where it went.
backup() {
  mkdir -p "$BK" || return 1
  local b
  b="$BK/$(echo "${1#$R/}" | tr / _).$(date +%Y%m%d-%H%M%S)"
  cp -pL "$1" "$b" 2>/dev/null && echo "$b"
}

distro() {
  local f
  for f in "$R/etc/SuSE-release" "$R/etc/redhat-release"; do [ -r "$f" ] && { head -1 "$f"; return; }; done
  if [ -r "$R/etc/os-release" ]; then sed -n 's/^PRETTY_NAME="*\([^"]*\)"*/\1/p' "$R/etc/os-release"; return; fi
  [ -r "$R/etc/lsb-release" ] && { sed -n 's/^DISTRIB_DESCRIPTION="*\([^"]*\)"*/\1/p' "$R/etc/lsb-release"; return; }
  echo unknown
}

# X configuration files that load a VMware driver.
x_files() {
  local f
  [ -e "$XCONF" ] && grep -qiE "$VMRE" "$XCONF" && echo "$XCONF"
  for f in "$XDIR"/*.conf; do [ -f "$f" ] && grep -qiE "$VMRE" "$f" && echo "$f"; done
}

# Generic driver for the card VME shows: cirrus for a Cirrus card when installed, else vesa (QXL and
# standard VGA both have a VESA mode). Empty when neither is installed: X then detects the card itself.
x_driver() {
  local d cirrus=0
  lspci 2>/dev/null | grep -qi 'vga.*cirrus' && cirrus=1
  for d in "$R/usr/lib64/xorg/modules/drivers" "$R/usr/lib/xorg/modules/drivers" "$R/usr/lib/x86_64-linux-gnu/xorg/modules/drivers"; do
    [ "$cirrus" = 1 ] && [ -f "$d/cirrus_drv.so" ] && { echo cirrus; return; }
    [ -f "$d/vesa_drv.so" ] && { echo vesa; return; }
  done
  echo ""
}

xorg_fix() {
  local f b drv
  drv=$(x_driver)
  for f in $(x_files); do
    b=$(backup "$f") || { fail "$(T "Gagal backup $f, tidak diubah" "Could not back up $f, left unchanged")"; continue; }
    rm -f "$f"
    if [ "$f" != "$XCONF" ]; then fixed "$(T "$f dipindah ke $b" "$f moved to $b")"; continue; fi
    if [ -n "$drv" ]; then
      printf '%s\n' "# Written by vme-linux-legacy.sh: the VMware display driver finds no screen on VME." \
        "# The original is $b" 'Section "Device"' '    Identifier "Card0"' "    Driver     \"$drv\"" 'EndSection' > "$f"
      fixed "$(T "xorg.conf sekarang memakai driver $drv (asli: $b)" "xorg.conf now uses the $drv driver (original: $b)")"
    else
      fixed "$(T "xorg.conf disingkirkan, X mendeteksi kartu sendiri (asli: $b)" "xorg.conf moved aside, X detects the card itself (original: $b)")"
    fi
  done
}

use_systemd() { [ -d "$R/run/systemd/system" ] && command -v systemctl >/dev/null 2>&1; }
sysv_links() { ls "$R"/etc/rc[2345].d/S*"$1" "$R"/etc/init.d/rc[2345].d/S*"$1" "$R"/etc/rc.d/rc[2345].d/S*"$1" 2>/dev/null; true; }
svc_enabled() {
  if use_systemd && systemctl is-enabled "$1.service" 2>/dev/null | grep -qx enabled; then return 0; fi
  sysv_links "$1" | grep -q .
}
vmt_list() { local s; for s in $VMT_SVC; do svc_enabled "$s" && echo "$s"; done; }

svc_disable() {
  if use_systemd && systemctl is-enabled "$1.service" 2>/dev/null | grep -qx enabled; then systemctl disable "$1.service" >/dev/null 2>&1; fi
  if sysv_links "$1" | grep -q .; then
    if command -v chkconfig >/dev/null 2>&1; then chkconfig "$1" off >/dev/null 2>&1
    elif command -v update-rc.d >/dev/null 2>&1; then update-rc.d "$1" disable >/dev/null 2>&1
    elif command -v insserv >/dev/null 2>&1; then insserv -r "$1" >/dev/null 2>&1
    fi
  fi
  if svc_enabled "$1"; then fail "$(T "$1 masih aktif saat boot" "$1 still starts at boot")"
  else fixed "$(T "$1 tidak lagi start saat boot (paket tetap terpasang)" "$1 no longer starts at boot (the package stays installed)")"; fi
}

any_exists() { local f; for f in "$@"; do [ -e "$f" ] && return 0; done; return 1; }
cur_ifaces() { local d; for d in "$R"/sys/class/net/*; do [ -e "$d/device" ] && basename "$d"; done; }
cur_macs() { local d; for d in "$R"/sys/class/net/*; do [ -e "$d/device" ] && tr 'A-F' 'a-f' < "$d/address"; done; }
nr_lines() { [ -f "$NR" ] && grep -E 'ATTR\{address\}==' "$NR" | grep -v '^[[:space:]]*#'; }
mac_in() { sed -n 's/.*ATTR{address}=="\([^"]*\)".*/\1/p' | tr 'A-F' 'a-f'; }
name_in() { sed -n 's/.*NAME="\([^"]*\)".*/\1/p'; }

# bash 3.2 (SLES 11, RHEL 5) cannot parse a case statement inside $( ), so the MAC tests live in functions.
has_mac() { case "$MACS" in *" $1 "*) return 0 ;; esac; return 1; }
stale_rules() { local l m; nr_lines | while read -r l; do m=$(echo "$l" | mac_in); has_mac "$m" || echo "$m -> $(echo "$l" | name_in)"; done; }
kept_rules() { local l m; nr_lines | while read -r l; do m=$(echo "$l" | mac_in); has_mac "$m" && echo x; done | grep -c x; }

hw_files() {
  local f
  for f in "$IFD_RH"/ifcfg-*; do
    case "$f" in *ifcfg-lo|*.bak|*~|*.orig|*.rpmsave|*.rpmnew) continue ;; esac
    [ -f "$f" ] && grep -qE '^[[:space:]]*HWADDR=' "$f" && echo "$f"
  done
}
hw_of() { sed -n "s/^[[:space:]]*HWADDR=[\"']*\([0-9A-Fa-f:]*\).*/\1/p" "$1" | head -1 | tr 'A-F' 'a-f'; }

hwaddr_fix() {
  local f b
  for f in "$@"; do
    b=$(backup "$f") || { fail "$(T "Gagal backup $f" "Could not back up $f")"; continue; }
    sed -i 's/^\([[:space:]]*\)HWADDR=/\1#HWADDR=/' "$f" && fixed "$(T "HWADDR di $(basename "$f") dijadikan komentar (asli: $b)" "HWADDR in $(basename "$f") commented out (original: $b)")"
  done
}

hook_installed() { [ -f "$HOOK_UNIT" ] || [ -f "$HOOK_INIT" ]; }
HOOK_CMD="/usr/local/sbin/vme-linux-legacy.sh --phase=after --fix=xorg,vmtools --firstboot --lang=$VLANG"

install_hook() {
  [ -r "$0" ] || { fail "$(T "Tidak bisa membaca script ini ($0) untuk dipasang" "Cannot read this script ($0) to install it")"; return; }
  mkdir -p "$(dirname "$HOOK_BIN")" && cp "$0" "$HOOK_BIN" && chmod 755 "$HOOK_BIN" || { fail "$(T "Gagal menyalin ke $HOOK_BIN" "Could not copy to $HOOK_BIN")"; return; }
  if use_systemd; then
    mkdir -p "$(dirname "$HOOK_UNIT")"
    printf '%s\n' '[Unit]' 'Description=VME migration: first boot outside VMware (X driver, VMware Tools)' \
      'After=local-fs.target' 'Before=display-manager.service' '' '[Service]' 'Type=oneshot' "ExecStart=$HOOK_CMD" '' \
      '[Install]' 'WantedBy=multi-user.target' > "$HOOK_UNIT"
    systemctl daemon-reload >/dev/null 2>&1
    systemctl enable vme-legacy-firstboot.service >/dev/null 2>&1
  else
    # chkconfig header for RHEL 5/6, LSB header for insserv (SLES) and update-rc.d (Debian, Ubuntu).
    printf '%s\n' '#!/bin/sh' '# chkconfig: 2345 08 92' '# description: VME migration: first boot outside VMware' \
      '### BEGIN INIT INFO' '# Provides:          vme-legacy-firstboot' '# Required-Start:    $local_fs' '# Required-Stop:' \
      '# X-Start-Before:    xdm gdm kdm lightdm' '# Default-Start:     2 3 4 5' '# Default-Stop:' \
      '# Short-Description: VME migration: first boot outside VMware' '### END INIT INFO' \
      "case \"\$1\" in start) $HOOK_CMD ;; esac" 'exit 0' > "$HOOK_INIT"
    chmod 755 "$HOOK_INIT"
    if command -v chkconfig >/dev/null 2>&1; then chkconfig --add vme-legacy-firstboot >/dev/null 2>&1
    elif command -v update-rc.d >/dev/null 2>&1; then update-rc.d vme-legacy-firstboot defaults >/dev/null 2>&1
    elif command -v insserv >/dev/null 2>&1; then insserv vme-legacy-firstboot >/dev/null 2>&1
    fi
  fi
  if svc_enabled vme-legacy-firstboot; then
    fixed "$(T "Langkah first-boot terpasang; jalan sekali di boot pertama di luar VMware" "First-boot step installed; it runs once, on the first boot outside VMware")"
  else
    fail "$(T "Langkah first-boot tersalin tapi tidak terdaftar saat boot" "First-boot step copied but not registered to run at boot")"
  fi
}

remove_hook() {
  if use_systemd; then systemctl disable vme-legacy-firstboot.service >/dev/null 2>&1; fi
  if [ -f "$HOOK_INIT" ]; then
    if command -v chkconfig >/dev/null 2>&1; then chkconfig --del vme-legacy-firstboot >/dev/null 2>&1
    elif command -v update-rc.d >/dev/null 2>&1; then update-rc.d -f vme-legacy-firstboot remove >/dev/null 2>&1
    elif command -v insserv >/dev/null 2>&1; then insserv -r vme-legacy-firstboot >/dev/null 2>&1
    fi
  fi
  rm -f "$HOOK_UNIT" "$HOOK_INIT" "$HOOK_BIN"
  echo "   $(T 'Langkah first-boot selesai dan dilepas.' 'First-boot step done and removed.')"
}

VEND=$(vendor)
ON_VMWARE=0
case "$VEND" in *VMware*) ON_VMWARE=1 ;; esac

echo "VME older Linux | $(hostname 2>/dev/null) | $(date '+%F %T') | $(T fase phase): $PHASE | $(T mode mode): $MODE"

head_ "1. $(T Platform Platform)"
info "OS: $(distro)"
info "Kernel: $(uname -r)"
info "$(T 'Vendor hardware' 'Hardware vendor'): ${VEND:-$(T 'tidak diketahui' 'unknown')}"
if [ "$PHASE" = before ] && [ "$ON_VMWARE" = 0 ]; then
  warn "$(T 'VM ini tidak terlihat berjalan di VMware. Fase before untuk VM yang masih di VMware; di VME pakai --phase=after.' 'This VM does not look like it runs on VMware. The before phase is for the VM still on VMware; on VME use --phase=after.')"
elif [ "$PHASE" = after ] && [ "$ON_VMWARE" = 1 ]; then
  warn "$(T 'VM ini masih berjalan di VMware. Fase after hanya mengecek di sini; perbaikan dijalankan setelah VM pindah ke VME.' 'This VM still runs on VMware. The after phase only checks here; the fixes run once the VM is on VME.')"
  MODE=check
else
  ok "$(T "Fase $PHASE sesuai platform" "The $PHASE phase matches the platform")"
fi

if [ "$PHASE" = before ]; then

head_ "2. $(T 'Tampilan X dan VMware Tools' 'X display and VMware Tools')"
XF=$(x_files); VT=$(vmt_list | tr '\n' ' ')
[ -n "$XF" ] && info "$(T 'Driver tampilan VMware di' 'VMware display driver in'): $(echo $XF)"
[ -n "$VT" ] && info "$(T 'Start saat boot' 'Starts at boot'): $VT"
if [ -z "$XF" ] && [ -z "$VT" ]; then
  ok "$(T 'Tidak ada driver tampilan VMware di config X dan VMware Tools tidak start saat boot' 'No VMware display driver in the X config and VMware Tools does not start at boot')"
elif hook_installed; then
  ok "$(T 'Langkah first-boot sudah terpasang' 'First-boot step already installed')"
else
  info "$(T 'Masih dipakai selama VM di VMware, jadi tidak diubah sekarang.' 'Still in use while the VM runs on VMware, so nothing is changed now.')"
  if ask firstboot "$(T 'Pasang langkah sekali jalan untuk boot pertama di luar VMware: X pindah ke driver generik, VMware Tools tidak start saat boot (di VMware tidak ada yang berubah)' 'Install a one-time step for the first boot outside VMware: X moves to a generic driver, VMware Tools stops starting at boot (nothing changes on VMware)')"; then
    install_hook
  elif [ -n "$XF" ]; then
    warn "$(T 'Tanpa langkah ini, GUI gagal di VME sampai diperbaiki dengan --phase=after' 'Without this step the GUI fails on VME until fixed with --phase=after')"
  else
    info "$(T 'Tanpa langkah ini, VMware Tools tetap terdaftar saat boot di VME (tidak dipakai, tidak merusak).' 'Without this step VMware Tools stays registered at boot on VME (unused, harmless).')"
  fi
fi

head_ "3. $(T 'Nama NIC (udev)' 'NIC names (udev)')"
N=$(nr_lines | grep -c . 2>/dev/null); N=${N:-0}
if [ ! -f "$NR" ] || [ "$N" -eq 0 ]; then
  ok "$(T 'Tidak ada MAC yang dikunci di 70-persistent-net.rules' 'No MAC address pinned in 70-persistent-net.rules')"
else
  nr_lines | while read -r l; do info "$(echo "$l" | mac_in) -> $(echo "$l" | name_in)"; done
  if ask netrules "$(T "Kosongkan $N entri NIC di 70-persistent-net.rules supaya NIC di VME kembali jadi eth0 (MAC VMware tidak ikut pindah)" "Clear the $N NIC entries in 70-persistent-net.rules so the NIC on VME is eth0 again (the VMware MAC does not move)")"; then
    if b=$(backup "$NR"); then
      grep -vE 'ATTR\{address\}==' "$b" > "$NR"
      fixed "$(T "Entri NIC dihapus (asli: $b); udev menulis entri baru di boot pertama di VME" "NIC entries removed (original: $b); udev writes new ones on the first boot on VME")"
    else
      fail "$(T "Gagal backup $NR" "Could not back up $NR")"
    fi
  else
    warn "$(T 'NIC di VME akan mendapat nama baru (eth1 dan seterusnya); config IP untuk eth0 tidak terpakai' 'The NIC on VME gets a new name (eth1 and up); the IP config for eth0 is not used')"
  fi
  [ "$N" -gt 1 ] && warn "$(T "$N NIC: tanpa entri ini, urutan nama di VME mengikuti urutan PCI. Cek NIC mana di network mana setelah migrasi." "$N NICs: without these entries, names on VME follow PCI order. Check which NIC is on which network after migration.")"
fi

head_ "4. ifcfg HWADDR"
HW=$(hw_files)
if [ -z "$HW" ]; then
  ok "$(T 'Tidak ada ifcfg yang dikunci ke MAC' 'No ifcfg file is bound to a MAC address')"
else
  for f in $HW; do info "$(basename "$f"): HWADDR $(hw_of "$f")"; done
  if ask hwaddr "$(T 'Jadikan komentar baris HWADDR= (MAC VMware); di VME interface-nya tidak akan naik' 'Comment out the HWADDR= lines (VMware MAC); on VME the interface would not come up')"; then
    hwaddr_fix $HW
  else
    warn "$(T 'Interface dengan HWADDR VMware tidak akan naik di VME' 'Interfaces with a VMware HWADDR will not come up on VME')"
  fi
fi

else

head_ "2. $(T 'Driver tampilan X' 'X display driver')"
XF=$(x_files)
if [ -z "$XF" ]; then
  ok "$(T 'Tidak ada driver tampilan VMware di config X' 'No VMware display driver in the X config')"
else
  info "$(T 'Driver VMware di' 'VMware driver in'): $(echo $XF)"
  if ask xorg "$(T 'Ganti driver tampilan VMware dengan driver generik (backup disimpan)' 'Replace the VMware display driver with a generic one (backup kept)')"; then
    xorg_fix
    [ "$FIRSTBOOT" = 1 ] || info "$(T 'Restart tampilan: rcxdm restart (SLES), systemctl restart display-manager, atau reboot.' 'Restart the display: rcxdm restart (SLES), systemctl restart display-manager, or reboot.')"
  else
    fail "$(T 'X tidak menemukan layar di VME dengan driver VMware; GUI tidak akan muncul' 'X finds no screen on VME with the VMware driver; the GUI will not start')"
  fi
fi

head_ "3. VMware Tools"
VT=$(vmt_list | tr '\n' ' ')
if [ -z "$VT" ]; then
  ok "$(T 'VMware Tools tidak start saat boot' 'VMware Tools does not start at boot')"
elif ask vmtools "$(T "Matikan start saat boot untuk: $VT(tidak dipakai di VME, dan bisa menulis ulang xorg.conf)" "Stop these from starting at boot: $VT(not used on VME, and they can write xorg.conf back)")"; then
  for s in $VT; do svc_disable "$s"; done
else
  warn "$(T "Masih start saat boot: $VT" "Still starts at boot: $VT")"
fi

if [ "$FIRSTBOOT" = 0 ]; then

head_ "4. $(T 'Nama NIC (udev)' 'NIC names (udev)')"
MACS=" $(cur_macs | tr '\n' ' ')"
STALE=""; KEEP=0
if [ -f "$NR" ]; then
  STALE=$(stale_rules)
  KEEP=$(kept_rules)
fi
info "$(T 'NIC sekarang' 'Current NICs'): $(for i in $(cur_ifaces); do printf '%s ' "$i"; done)"
if [ -z "$STALE" ]; then
  ok "$(T 'Tidak ada entri MAC lama di 70-persistent-net.rules' 'No old MAC entries in 70-persistent-net.rules')"
else
  info "$(T 'Entri MAC yang tidak ada lagi' 'Entries for MACs that are gone'):"
  echo "$STALE" | while read -r l; do info "  $l"; done
  if ask netrules "$(T 'Hapus entri lama dan beri nomor ulang NIC sekarang mulai dari eth0 (berlaku setelah reboot)' 'Remove the old entries and renumber the current NICs from eth0 (applies after a reboot)')"; then
    if b=$(backup "$NR"); then
      awk -v macs="$MACS" '
        /ATTR\{address\}==/ && $0 !~ /^[[:space:]]*#/ {
          m = $0; sub(/.*ATTR\{address\}=="/, "", m); sub(/".*/, "", m); m = tolower(m)
          if (index(macs, " " m " ") == 0) next
          sub(/NAME="[^"]*"/, "NAME=\"eth" n++ "\"")
        }
        { print }' "$b" > "$NR"
      fixed "$(T "Entri lama dihapus, $KEEP NIC diberi nama mulai eth0 (asli: $b). Reboot untuk menerapkan." "Old entries removed, $KEEP NIC(s) named from eth0 (original: $b). Reboot to apply.")"
    else
      fail "$(T "Gagal backup $NR" "Could not back up $NR")"
    fi
  else
    warn "$(T 'NIC tetap memakai nama baru (misalnya eth4)' 'The NIC keeps its new name (for example eth4)')"
  fi
fi

head_ "5. ifcfg HWADDR"
BAD=""
for f in $(hw_files); do has_mac "$(hw_of "$f")" || BAD="$BAD $f"; done
if [ -z "$BAD" ]; then
  ok "$(T 'Tidak ada ifcfg yang terikat ke MAC yang sudah tidak ada' 'No ifcfg file is bound to a MAC that is gone')"
else
  for f in $BAD; do info "$(basename "$f"): HWADDR $(hw_of "$f")"; done
  if ask hwaddr "$(T 'Jadikan komentar baris HWADDR= yang menunjuk MAC lama' 'Comment out the HWADDR= lines that point at an old MAC')"; then
    hwaddr_fix $BAD
    info "$(T 'Naikkan interface: ifup <nama>, atau reboot.' 'Bring the interface up: ifup <name>, or reboot.')"
  else
    fail "$(T 'Interface dengan HWADDR lama tidak akan naik' 'Interfaces with an old HWADDR will not come up')"
  fi
fi

head_ "6. $(T 'Config network per NIC' 'Network config per NIC')"
MISSING=""; ORPHAN=""
if any_exists "$R"/etc/netplan/*.yaml "$R"/etc/NetworkManager/system-connections/* "$R"/etc/systemd/network/*.network; then
  ok "$(T 'Network diatur netplan, NetworkManager atau systemd-networkd; nama interface tidak dicek di sini' 'Network is managed by netplan, NetworkManager or systemd-networkd; interface names are not checked here')"
else
for i in $(cur_ifaces); do
  if [ -f "$IFD_RH/ifcfg-$i" ] || [ -f "$IFD_SUSE/ifcfg-$i" ] || { [ -f "$DEB_IF" ] && grep -qE "^[[:space:]]*iface[[:space:]]+$i[[:space:]]" "$DEB_IF"; }; then :; else MISSING="$MISSING $i"; fi
done
for f in "$IFD_RH"/ifcfg-eth* "$IFD_SUSE"/ifcfg-eth*; do
  [ -f "$f" ] || continue
  case "$f" in *.bak|*~|*.orig|*.rpmsave|*.rpmnew) continue ;; esac
  n=$(basename "$f"); n=${n#ifcfg-}
  [ -e "$R/sys/class/net/$n" ] || ORPHAN="$ORPHAN $n"
done
if [ -z "$MISSING" ]; then
  ok "$(T 'Setiap NIC punya config network' 'Every NIC has a network config')"
else
  for i in $MISSING; do
    a=$(ip -o -4 addr show dev "$i" 2>/dev/null | awk '{printf "%s%s", (n++ ? " " : ""), $4}')
    warn "$(T "$i tidak punya config network${a:+ (IP sekarang: $a)}" "$i has no network config${a:+ (current IP: $a)}")"
  done
  [ -n "$ORPHAN" ] && info "$(T "Config ada untuk NIC yang tidak ada:$ORPHAN. Setelah perbaikan netrules dan reboot, NIC kembali ke nama itu; atau salin config ke nama baru." "Config exists for NICs that are gone:$ORPHAN. After the netrules fix and a reboot the NIC gets that name back; or copy the config to the new name.")"
fi
fi

fi
fi

head_ "$(T 'Ringkasan' 'Summary')"
echo "   OK: $OK   FIXED: $FIXED   WARN: $WARN   FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  T "   Ada item [FAIL]. Bereskan sebelum lanjut." "   There are [FAIL] items. Resolve them before continuing."; echo
else
  T "   Siap." "   Ready."; echo
fi
# A failed boot step stays registered and tries again on the next boot; the log keeps each attempt.
[ "$FIRSTBOOT" = 1 ] && [ "$FAIL" -eq 0 ] && remove_hook
[ "$FAIL" -gt 0 ] && exit 1
exit 0
