#!/usr/bin/env bash
# hvm-sles11-rhellold-convert.sh
# SLES 11 runbook phase 3: change the definition of a restored VM on the VME host (HVM node).
#   Disk    : bus scsi -> sata, old drive address removed
#   Network : model virtio -> e1000, driver (queues) line and old PCI address removed
#
#   bash hvm-sles11-rhellold-convert.sh <VM-NAME>               preview, ask, apply
#   bash hvm-sles11-rhellold-convert.sh <VM-NAME> --dry-run     preview only
#   bash hvm-sles11-rhellold-convert.sh <VM-NAME> --rollback    restore the original definition
#   Extra options (for unattended use, e.g. from vme-precheck.exe):
#     --yes        apply or roll back without asking
#     --force-off  power off a running VM first (virsh destroy; the VM is NOT deleted)
#     --start      start the VM after applying
#     --lang=id    Indonesian output (default: English)
#
# Run on the VME host as a normal user (virsh is called through sudo) or as root.
# XML is kept in ~/vm-xml/<VM-NAME>.xml, with the original backup in <VM-NAME>.xml.bak.
set -uo pipefail

VM=""; ACTION=apply; YES=0; FORCEOFF=0; START=0; VLANG=en
for arg in "$@"; do
  case "$arg" in
    --dry-run)   ACTION=dry-run ;;
    --rollback)  ACTION=rollback ;;
    --yes)       YES=1 ;;
    --force-off) FORCEOFF=1 ;;
    --start)     START=1 ;;
    --lang=*)    VLANG="${arg#--lang=}" ;;
    -h|--help)   sed -n '2,19p' "$0"; exit 0 ;;
    -*)          echo "Unknown option: $arg"; exit 2 ;;
    *)           VM="$arg" ;;
  esac
done
[ -n "$VM" ] || { sed -n '2,19p' "$0"; exit 2; }

# T <indonesian> <english>
T() { if [ "$VLANG" = id ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

VIRSH="virsh"; [ "$(id -u)" -eq 0 ] || VIRSH="sudo virsh"
# Under sudo, keep the files in the invoking user's home so manual runs and app runs share backups.
OWNER_HOME="$HOME"
if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
  OWNER_HOME=$(getent passwd "$SUDO_USER" | cut -d: -f6)
fi
DIR="$OWNER_HOME/vm-xml"
XML="$DIR/$VM.xml"
BAK="$DIR/$VM.xml.bak"

OK=0; WARN=0; FAIL=0; FIXED=0
ok()    { echo "   [OK]    $*"; OK=$((OK+1)); }
warn()  { echo "   [WARN]  $*"; WARN=$((WARN+1)); }
fail()  { echo "   [FAIL]  $*"; FAIL=$((FAIL+1)); }
fixed() { echo "   [FIXED] $*"; FIXED=$((FIXED+1)); }
info()  { echo "           $*"; }
head_() { echo; echo "== $*"; }

summary() {
  head_ "$(T Ringkasan Summary)"
  echo "   OK: $OK   FIXED: $FIXED   WARN: $WARN   FAIL: $FAIL"
  echo "   $1"
  exit "${2:-0}"
}

ask() {
  [ "$YES" = 1 ] && return 0
  local a
  printf '   -> %s [y/N] ' "$1"
  read -r a
  [[ "$a" =~ ^([Yy]|[Yy]es|[Ii]ya|[Yy]a)$ ]]
}

echo "VME convert (SATA + e1000) | $(hostname) | $(date '+%F %T') | VM: $VM | mode: $ACTION"

# ---------------------------------------------------------------------------
head_ "1. VM"
if ! $VIRSH dominfo "$VM" >/dev/null 2>&1; then
  fail "$(T "VM '$VM' tidak ditemukan. Nama harus persis sama dengan kolom Name di virsh list --all." "VM '$VM' not found. The name must match the Name column of virsh list --all exactly.")"
  $VIRSH list --all | sed 's/^/           /'
  summary "$(T 'Tidak ada yang diubah.' 'Nothing was changed.')" 1
fi
STATE=$($VIRSH domstate "$VM" 2>/dev/null)
info "$(T Status State): $STATE"

# ---------------------------------------------------------------------------
if [ "$ACTION" = rollback ]; then
  head_ "2. Rollback"
  if [ ! -s "$BAK" ]; then
    fail "$(T "Backup $BAK tidak ada." "Backup $BAK not found.")"
    summary "$(T 'Tidak ada yang diubah.' 'Nothing was changed.')" 1
  fi
  info "Backup: $BAK"
  if ask "$(T "Define ulang '$VM' dari backup?" "Redefine '$VM' from the backup?")"; then
    if $VIRSH define "$BAK" >/dev/null; then
      fixed "$(T 'Definisi asli dikembalikan dari backup' 'Original definition restored from the backup')"
      summary "$(T 'Rollback selesai.' 'Rollback complete.')" 0
    fi
    fail "$(T 'virsh define gagal' 'virsh define failed')"
    summary "$(T 'Rollback gagal.' 'Rollback failed.')" 1
  fi
  summary "$(T 'Dibatalkan, tidak ada yang diubah.' 'Cancelled, nothing was changed.')" 0
fi

if [ "$STATE" = "shut off" ]; then
  ok "$(T 'VM dalam keadaan mati' 'The VM is powered off')"
elif [ "$ACTION" = apply ]; then
  warn "$(T 'VM masih menyala. Perubahan definisi baru berlaku setelah power off.' 'The VM is still running. Definition changes only take effect after power off.')"
  if [ "$FORCEOFF" = 1 ] || { [ "$YES" = 0 ] && ask "$(T 'Matikan paksa sekarang (virsh destroy, hard power-off, VM TIDAK dihapus)?' 'Force power-off now (virsh destroy, hard power-off; the VM is NOT deleted)?')"; }; then
    if $VIRSH destroy "$VM" >/dev/null; then
      fixed "$(T 'VM dimatikan (virsh destroy)' 'VM powered off (virsh destroy)')"
    else
      fail "$(T 'Gagal mematikan VM' 'Could not power off the VM')"
      summary "$(T 'Tidak ada yang diubah.' 'Nothing was changed.')" 1
    fi
  else
    fail "$(T 'VM harus dimatikan dulu sebelum diubah.' 'The VM must be powered off before it is changed.')"
    summary "$(T 'Tidak ada yang diubah.' 'Nothing was changed.')" 1
  fi
else
  info "$(T 'VM menyala; preview tetap aman dijalankan.' 'The VM is running; the preview is still safe to run.')"
fi

# ---------------------------------------------------------------------------
head_ "2. Backup"
mkdir -p "$DIR"
[ -n "${SUDO_USER:-}" ] && chown "$SUDO_USER" "$DIR" 2>/dev/null
if ! $VIRSH dumpxml "$VM" > "$XML" || [ ! -s "$XML" ]; then
  fail "$(T 'dumpxml gagal' 'dumpxml failed')"
  summary "$(T 'Tidak ada yang diubah.' 'Nothing was changed.')" 1
fi
if [ -s "$BAK" ]; then
  ok "$(T 'Backup asli dari run sebelumnya dipertahankan' 'Original backup from a previous run is kept')"
else
  cp "$XML" "$BAK"
  ok "$(T 'Backup definisi asli dibuat' 'Backup of the original definition created')"
fi
info "Backup: $BAK"

# ---------------------------------------------------------------------------
head_ "3. $(T 'Perubahan' 'Changes')"
EDITED="$XML.new"
sed -e "s|bus='scsi'|bus='sata'|" \
    -e "/address type='drive'/d" \
    -e "/<interface /,/<\/interface>/{ s|<model type='virtio'/>|<model type='e1000'/>|; /<driver /d; /<address type='pci'/d }" \
    "$XML" > "$EDITED"
DIFF=$(diff "$XML" "$EDITED")
if [ -z "$DIFF" ]; then
  rm -f "$EDITED"
  ok "$(T 'Tidak ada yang perlu diubah. Disk sudah SATA dan NIC sudah e1000.' 'Nothing to change. The disk is already SATA and the NIC already e1000.')"
  $VIRSH dumpxml "$VM" | grep -E "bus='sata'|model type='e1000'|queues" | sed 's/^ */           /'
  summary "$(T 'VM sudah sesuai.' 'The VM is already converted.')" 0
fi
info "$(T 'Baris < = sekarang, > = sesudah' 'Lines with < are current, > are after')"
echo "$DIFF" | sed 's/^/           /'

# Only the changes the runbook expects may appear.
UNEXPECTED=$(echo "$DIFF" | grep -E '^[<>]' \
  | grep -vE "^< .*(bus='scsi'|address type='drive'|model type='virtio'|<driver |address type='pci')" \
  | grep -vE "^> .*(bus='sata'|model type='e1000')")
if [ -n "$UNEXPECTED" ]; then
  fail "$(T 'Ada perubahan di luar yang diharapkan. Belum ada yang diubah di VM.' 'Unexpected changes found. Nothing has been changed on the VM.')"
  echo "$UNEXPECTED" | sed 's/^/           /'
  info "$(T "Cek $EDITED secara manual." "Review $EDITED manually.")"
  summary "$(T 'Berhenti sebelum apply.' 'Stopped before applying.')" 1
fi
ok "$(T 'Hanya perubahan disk SATA dan NIC e1000' 'Only the SATA disk and e1000 NIC changes')"
if grep -q "<interface " "$XML" && ! grep -q "<model type='virtio'/>" "$XML" && ! grep -q "<model type='e1000'/>" "$XML"; then
  warn "$(T 'Model NIC bukan virtio, jadi tidak diganti. Cek blok <interface> manual.' 'The NIC model is not virtio, so it was not changed. Review the <interface> block manually.')"
fi

if [ "$ACTION" = dry-run ]; then
  rm -f "$EDITED"
  summary "$(T 'Preview saja: tidak ada yang diterapkan.' 'Preview only: nothing was applied.')" 0
fi

# ---------------------------------------------------------------------------
head_ "4. $(T 'Terapkan' 'Apply')"
if ! ask "$(T "Terapkan perubahan ke '$VM'?" "Apply the changes to '$VM'?")"; then
  rm -f "$EDITED"
  summary "$(T 'Dibatalkan, VM tidak berubah.' 'Cancelled, the VM was not changed.')" 0
fi
mv "$EDITED" "$XML"
if ! $VIRSH define "$XML" >/dev/null; then
  fail "$(T 'virsh define gagal. Definisi VM tidak berubah.' 'virsh define failed. The VM definition was not changed.')"
  summary "$(T 'Tidak ada yang diubah.' 'Nothing was changed.')" 1
fi
fixed "$(T 'Definisi VM diperbarui (disk SATA, NIC e1000)' 'VM definition updated (SATA disk, e1000 NIC)')"

# ---------------------------------------------------------------------------
head_ "5. $(T 'Verifikasi' 'Verify')"
CHECK=$($VIRSH dumpxml "$VM")
echo "$CHECK" | grep -E "bus='sata'|model type='e1000'|queues" | sed 's/^ */           /'
if echo "$CHECK" | grep -q "queues"; then
  fail "$(T 'Masih ada queues di definisi. Lakukan rollback.' 'queues is still in the definition. Roll back.')"
  summary "$(T "Rollback: bash $0 $VM --rollback" "Rollback: bash $0 $VM --rollback")" 1
fi
ok "$(T 'Disk SATA dan NIC e1000 terpasang, tanpa queues' 'SATA disk and e1000 NIC in place, no queues')"

# ---------------------------------------------------------------------------
head_ "6. Start"
info "$(T 'Sebelum start: matikan VM source atau disconnect NIC-nya di VMware (hindari IP conflict).' 'Before starting: power off the source VM or disconnect its NIC on VMware (avoid an IP conflict).')"
if [ "$START" = 1 ] || { [ "$YES" = 0 ] && ask "$(T "VM source sudah mati/disconnect. Start '$VM' sekarang?" "The source VM is off/disconnected. Start '$VM' now?")"; }; then
  if $VIRSH start "$VM" >/dev/null; then
    fixed "$(T 'VM dijalankan' 'VM started')"
    info "$(T 'Verifikasi dari console: ip a, ip route, arping -U -c 3 -I eth0 <ip-vm>, ping gateway.' 'Verify from the console: ip a, ip route, arping -U -c 3 -I eth0 <vm-ip>, ping the gateway.')"
  else
    fail "$(T 'virsh start gagal' 'virsh start failed')"
  fi
else
  info "$(T 'VM belum dijalankan.' 'The VM was not started.')"
fi

[ "$FAIL" -gt 0 ] && summary "$(T 'Selesai dengan error.' 'Finished with errors.')" 1
summary "$(T "Selesai. Rollback kalau perlu: --rollback. Hapus $XML dan $BAK setelah VM terbukti jalan." "Done. Roll back if needed with --rollback. Delete $XML and $BAK once the VM is confirmed working.")" 0
