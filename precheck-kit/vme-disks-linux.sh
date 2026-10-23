#!/usr/bin/env bash
# vme-disks-linux.sh
# Multi-disk check for a Linux VM moving from VMware to HPE VME (HVM).
#
#   Before migration (on the source VM): records the disk layout and makes fstab survive new device names.
#   After migration (on the VM in VME): compares against that record and brings missing mounts back.
#
#   sudo bash vme-disks-linux.sh --phase=before            check, then ask per fix (y/N)
#   sudo bash vme-disks-linux.sh --phase=after --check     check only, change nothing
#   sudo bash vme-disks-linux.sh --phase=before --yes      check and apply every fix
#   sudo bash vme-disks-linux.sh --phase=after --fix=fstab,mount   apply selected fixes only
#   (before keys: layout, fstab, nofail; after keys: fstab, lvm, mount)
#   Add --lang=id for Indonesian output (default: English).
#
# The layout record is kept on the VM at /var/lib/vme-precheck/disk-layout.txt, so it travels with the disk.
# Written for bash 3.2 (SLES 11) and newer. The script never reboots the VM.
set -uo pipefail

PHASE=""
MODE=ask
FIXES=""
VLANG=en
for arg in "$@"; do
  case "$arg" in
    --phase=*) PHASE="${arg#--phase=}" ;;
    --check)   MODE=check ;;
    --yes)     MODE=yes ;;
    --fix=*)   MODE=fix; FIXES=",${arg#--fix=}," ;;
    --lang=*)  VLANG="${arg#--lang=}" ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg"; exit 2 ;;
  esac
done

T() { if [ "$VLANG" = id ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

case "$PHASE" in
  before|after) ;;
  *) T "Pilih --phase=before (sebelum migrasi) atau --phase=after (sesudah migrasi)." \
       "Choose --phase=before (before migration) or --phase=after (after migration)."; echo; exit 2 ;;
esac
[ "$(id -u)" -eq 0 ] || { T "Jalankan sebagai root (sudo)." "Run as root (sudo)."; echo; exit 1; }
if [ "$MODE" = ask ] && ! (: </dev/tty) 2>/dev/null; then MODE=check; fi
command -v lsblk >/dev/null || { T "lsblk tidak ada di VM ini." "lsblk is not available on this VM."; echo; exit 2; }

STATE_DIR=/var/lib/vme-precheck
LAYOUT=$STATE_DIR/disk-layout.txt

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

# Whole disks only: no loop, CD-ROM, RAM or device-mapper entries.
list_disks() { lsblk -dnro NAME,SIZE,TYPE 2>/dev/null | awk '$3=="disk" && $1 !~ /^(zram|ram|nbd)/ {print $1, $2}'; }

# Filesystems and swap with a UUID: "uuid fstype mountpoint size". UUIDs come from blkid, which works without udev.
list_fs() {
  local name size mp dev uuid ft
  lsblk -rno NAME,SIZE,MOUNTPOINT 2>/dev/null | while read -r name size mp; do
    dev=/dev/$name; [ -b "$dev" ] || dev=/dev/mapper/$name
    [ -b "$dev" ] || continue
    uuid=$(blkid -s UUID -o value "$dev" 2>/dev/null); ft=$(blkid -s TYPE -o value "$dev" 2>/dev/null)
    [ -n "$uuid" ] && [ -n "$ft" ] || continue
    case "$ft" in LVM2_member|linux_raid_member|squashfs|iso9660|udf) continue ;; esac
    echo "$uuid $ft ${mp:--} $size"
  done
}

# fstab entries that are not comments: "spec mountpoint fstype options".
fstab_entries() { awk '$1 !~ /^#/ && NF>=3 {print $1, $2, $3, $4}' /etc/fstab; }

# Specs that change when disks move to a new controller.
unstable_spec() {
  case "$1" in
    /dev/sd[a-z]*|/dev/vd[a-z]*|/dev/xvd[a-z]*|/dev/hd[a-z]*) return 0 ;;
    /dev/disk/by-id/*|/dev/disk/by-path/*) return 0 ;;
  esac
  return 1
}

# The UUID recorded for a mount point, or empty.
layout_uuid_for() { [ -f "$LAYOUT" ] && awk -v m="$1" '$1=="MOUNT" && $4==m {print $2; exit}' "$LAYOUT"; }

# Mount points and types; an edit may change the source or options, never this.
fstab_shape() { awk '$1 !~ /^#/ && NF>=3 {print $2, $3}' "$1"; }

# Puts the backup back if an edit changed anything beyond source or options.
fstab_guard() {
  if [ "$(fstab_shape "$1")" != "$(fstab_shape /etc/fstab)" ]; then
    cat "$1" > /etc/fstab
    info "$(T 'Hasil edit fstab tidak sesuai, fstab dikembalikan dari backup' 'The fstab edit looked wrong, so fstab was restored from the backup'): $1"
    return 1
  fi
  return 0
}

# Replace unstable fstab specs with UUID=. Resolves the device now, or falls back to the layout record.
fix_fstab() {
  local bak spec mp ft opts uuid dev entries changed=0 left=0
  bak="/etc/fstab.bak-vme-$(date +%Y%m%d%H%M%S)"
  cp -p /etc/fstab "$bak" || return 1
  entries=$(fstab_entries)
  while read -r spec mp ft opts; do
    unstable_spec "$spec" || continue
    uuid=""
    dev=$(readlink -f "$spec" 2>/dev/null)
    [ -b "$dev" ] && uuid=$(blkid -s UUID -o value "$dev" 2>/dev/null)
    [ -z "$uuid" ] && uuid=$(layout_uuid_for "$mp")
    if [ -n "$uuid" ]; then
      awk -v s="$spec" -v m="$mp" -v u="UUID=$uuid" '$1==s && $2==m {sub(/^[[:space:]]*[^[:space:]]+/, u)} {print}' /etc/fstab > /etc/fstab.vme-tmp \
        && cat /etc/fstab.vme-tmp > /etc/fstab && rm -f /etc/fstab.vme-tmp
      info "$spec -> UUID=$uuid ($mp)"; changed=$((changed+1))
    else
      info "$(T 'UUID tidak ditemukan untuk' 'No UUID found for') $spec ($mp)"; left=$((left+1))
    fi
  done <<< "$entries"
  info "Backup: $bak"
  fstab_guard "$bak" || return 1
  [ "$left" -eq 0 ]
}

# Data mounts that would drop the VM into emergency mode if their disk is missing.
needs_nofail() {
  fstab_entries | awk '$2!="/" && $2!="/boot" && $2!="/boot/efi" && $2!="/usr" && $2!="/var" && $3!="swap" && $2!="none" \
    && $4 !~ /(^|,)(nofail|noauto)(,|$)/ && $3!~/^(proc|sysfs|tmpfs|devpts|nfs|nfs4|cifs)$/ {print $1, $2}'
}

echo "VME multi-disk check | $(hostname) | $(date '+%F %T') | $(T fase phase): $PHASE | mode: $MODE"

# ===========================================================================
if [ "$PHASE" = before ]; then

head_ "1. Disk"
DISKS=$(list_disks)
NDISK=$(printf '%s\n' "$DISKS" | grep -c . || true)
printf '%s\n' "$DISKS" | while read -r n s; do [ -n "$n" ] && info "/dev/$n  $s"; done
if [ "$NDISK" -le 1 ]; then
  ok "$(T "1 disk. Tab ini untuk VM dengan lebih dari satu disk; tidak ada yang perlu disiapkan." "1 disk. This tab is for VMs with more than one disk; nothing to prepare.")"
else
  ok "$(T "$NDISK disk. Pastikan semua disk ikut di job Veeam/Zerto atau migration plan." "$NDISK disks. Make sure every disk is in the Veeam/Zerto job or the migration plan.")"
fi

head_ "2. $(T 'Filesystem dan mount' 'Filesystems and mounts')"
lsblk -o NAME,SIZE,FSTYPE,MOUNTPOINT 2>/dev/null | grep -Ev '^(loop|zram|sr)' | sed 's/^/           /'
if command -v pvs >/dev/null 2>&1 && [ -n "$(pvs --noheadings 2>/dev/null)" ]; then
  SPAN=$(pvs --noheadings -o vg_name,pv_name 2>/dev/null | awk '{pv[$1]=pv[$1] (pv[$1]?", ":"") $2; n[$1]++} END {for (v in n) if (n[v]>1) print v": "pv[v]}')
  if [ -n "$SPAN" ]; then
    printf '%s\n' "$SPAN" | while read -r l; do
      warn "$(T "Volume group $l. Semua disk ini harus ikut dimigrasi bersama, kalau tidak VG tidak bisa aktif." "Volume group $l. All of these disks must be migrated together, or the VG cannot activate.")"
    done
  else
    ok "$(T 'Tidak ada volume group LVM yang tersebar di beberapa disk' 'No LVM volume group spans several disks')"
  fi
fi
if grep -q '^md' /proc/mdstat 2>/dev/null; then
  warn "$(T 'Ada software RAID (mdadm). Semua disk anggota array harus ikut dimigrasi.' 'Software RAID (mdadm) found. Every member disk of the array must be migrated.')"
  grep '^md' /proc/mdstat | sed 's/^/           /'
fi

head_ "3. $(T 'Rujukan disk di fstab' 'Disk references in fstab')"
BAD=$(fstab_entries | while read -r spec mp ft opts; do unstable_spec "$spec" && echo "$spec $mp"; done)
if [ -z "$BAD" ]; then
  ok "$(T 'fstab memakai UUID, LABEL, atau LVM; aman saat nama device berubah' 'fstab uses UUID, LABEL, or LVM names; safe when device names change')"
else
  printf '%s\n' "$BAD" | sed 's/^/           /'
  if ask fstab "$(T 'Ganti rujukan di atas ke UUID? (backup fstab dibuat otomatis)' 'Switch the references above to UUID? (fstab is backed up automatically)')"; then
    if fix_fstab; then fixed "$(T 'fstab memakai UUID' 'fstab now uses UUID')"
    else fail "$(T 'Sebagian baris fstab belum bisa diganti' 'Some fstab lines could not be changed')"; fi
  else
    fail "$(T 'fstab memakai nama device atau by-id. Di VME nama disk berubah (sdb bisa jadi vdb) dan mount gagal.' 'fstab uses device names or by-id paths. On VME disk names change (sdb can become vdb) and the mount fails.')"
  fi
fi

head_ "4. $(T 'Boot saat disk data hilang' 'Booting when a data disk is missing')"
NF=$(needs_nofail)
if [ -z "$NF" ]; then
  ok "$(T 'Mount data sudah punya nofail atau tidak ada mount data' 'Data mounts already have nofail, or there are none')"
else
  printf '%s\n' "$NF" | sed 's/^/           /'
  if ask nofail "$(T 'Tambah nofail ke mount di atas? VM tetap boot walau disk data tidak ikut. Jangan untuk disk data database: kalau disk hilang, DB bisa start di folder kosong.' 'Add nofail to the mounts above? The VM still boots if a data disk is missing. Not for database data disks: if the disk is missing, the DB can start on an empty folder.')"; then
    bak="/etc/fstab.bak-vme-$(date +%Y%m%d%H%M%S)"
    cp -p /etc/fstab "$bak"
    printf '%s\n' "$NF" | while read -r spec mp; do
      awk -v s="$spec" -v m="$mp" '$1==s && $2==m && $1 !~ /^#/ { if ($4=="" ) $4="defaults,nofail"; else $4=$4",nofail" } {print}' /etc/fstab > /etc/fstab.vme-tmp \
        && cat /etc/fstab.vme-tmp > /etc/fstab && rm -f /etc/fstab.vme-tmp
    done
    if fstab_guard "$bak"; then fixed "$(T 'nofail ditambahkan' 'nofail added') (backup: $bak)"
    else fail "$(T 'nofail tidak ditambahkan' 'nofail was not added')"; fi
  else
    warn "$(T 'Tanpa nofail, disk data yang tidak ikut migrasi membuat VM masuk emergency mode. Untuk server DB itu justru lebih aman.' 'Without nofail, a data disk left behind drops the VM into emergency mode. For a database server that is the safer outcome.')"
  fi
fi

head_ "5. $(T 'Catatan layout disk' 'Disk layout record')"
if [ -f "$LAYOUT" ]; then info "$(T 'Catatan lama' 'Previous record'): $(head -1 "$LAYOUT" | sed 's/^# //')"; fi
if ask layout "$(T "Simpan layout disk ke $LAYOUT untuk dicek setelah migrasi?" "Save the disk layout to $LAYOUT for the after-migration check?")"; then
  mkdir -p "$STATE_DIR"
  {
    echo "# vme disk layout | $(hostname) | $(date '+%F %T')"
    list_disks | awk '{print "DISK", $1, $2}'
    list_fs | awk '{print "MOUNT", $1, $2, $3, $4}'
    if command -v pvs >/dev/null 2>&1; then pvs --noheadings -o vg_name 2>/dev/null | awk 'NF {n[$1]++} END {for (v in n) print "VG", v, n[v]}'; fi
  } > "$LAYOUT"
  fixed "$(T 'Layout disimpan' 'Layout saved'): $LAYOUT"
  grep -v '^#' "$LAYOUT" | sed 's/^/           /'
elif [ -f "$LAYOUT" ]; then
  ok "$(T 'Catatan layout sudah ada' 'A layout record already exists')"
else
  warn "$(T 'Belum ada catatan layout. Pengecekan sesudah migrasi jadi kurang lengkap.' 'No layout record yet. The after-migration check will be less complete.')"
fi

# ===========================================================================
else

REC=0; [ -f "$LAYOUT" ] && REC=1

head_ "1. Disk"
DISKS=$(list_disks)
NDISK=$(printf '%s\n' "$DISKS" | grep -c . || true)
printf '%s\n' "$DISKS" | while read -r n s; do [ -n "$n" ] && info "/dev/$n  $s"; done
if [ "$REC" = 1 ]; then
  info "$(T 'Dibandingkan dengan' 'Compared with'): $(head -1 "$LAYOUT" | sed 's/^# //')"
  WAS=$(grep -c '^DISK ' "$LAYOUT")
  if [ "$NDISK" -lt "$WAS" ]; then
    fail "$(T "Sebelum migrasi ada $WAS disk, sekarang $NDISK. Ada disk yang tidak ikut dimigrasi." "There were $WAS disks before migration and $NDISK now. A disk was not migrated.")"
  else
    ok "$(T "$NDISK disk, sama dengan sebelum migrasi" "$NDISK disks, same as before migration")"
  fi
else
  warn "$(T "Tidak ada catatan layout ($LAYOUT). Jalankan fase 'sebelum migrasi' di VM source lain kali; sekarang hanya fstab dan mount yang dicek." "No layout record ($LAYOUT). Run the 'before migration' phase on the source VM next time; only fstab and mounts are checked now.")"
fi

head_ "2. $(T 'Filesystem' 'Filesystems')"
if [ "$REC" = 1 ]; then
  MISSING=0
  while read -r tag uuid ft mp size; do
    [ "$tag" = MOUNT ] || continue
    if [ -e "/dev/disk/by-uuid/$uuid" ] || blkid -U "$uuid" >/dev/null 2>&1; then
      info "$(T ada found): $mp ($ft, $size)"
    else
      fail "$(T "Filesystem $mp ($ft, $size, UUID $uuid) tidak ditemukan: disk-nya tidak ikut atau belum terdeteksi." "Filesystem $mp ($ft, $size, UUID $uuid) not found: its disk is missing or not detected.")"
      MISSING=$((MISSING+1))
    fi
  done < "$LAYOUT"
  [ "$MISSING" -eq 0 ] && ok "$(T 'Semua filesystem dari catatan ditemukan' 'Every recorded filesystem was found')"
else
  lsblk -o NAME,SIZE,FSTYPE,MOUNTPOINT 2>/dev/null | grep -Ev '^(loop|zram|sr)' | sed 's/^/           /'
  ok "$(T 'Daftar di atas untuk dicek manual' 'Listed above for a manual check')"
fi

head_ "3. $(T 'Rujukan disk di fstab' 'Disk references in fstab')"
BAD=$(fstab_entries | while read -r spec mp ft opts; do unstable_spec "$spec" && echo "$spec $mp"; done)
if [ -z "$BAD" ]; then
  ok "$(T 'fstab memakai UUID, LABEL, atau LVM' 'fstab uses UUID, LABEL, or LVM names')"
else
  printf '%s\n' "$BAD" | sed 's/^/           /'
  if ask fstab "$(T 'Ganti ke UUID? Device yang sudah tidak ada dicocokkan dari catatan layout.' 'Switch to UUID? Devices that no longer exist are matched from the layout record.')"; then
    if fix_fstab; then fixed "$(T 'fstab memakai UUID' 'fstab now uses UUID')"
    else fail "$(T 'Sebagian baris fstab belum bisa diganti' 'Some fstab lines could not be changed')"; fi
  else
    fail "$(T 'fstab memakai nama device atau by-id yang bisa sudah berubah di VME' 'fstab uses device names or by-id paths that may have changed on VME')"
  fi
fi

head_ "4. LVM"
if ! command -v vgs >/dev/null 2>&1 || [ -z "$(vgs --noheadings 2>/dev/null)" ]; then
  ok "$(T 'Tidak ada LVM' 'No LVM')"
else
  PARTIAL=$(vgs --noheadings -o vg_name,vg_attr 2>/dev/null | awk 'substr($2,4,1)=="p" {print $1}')
  # Partial VGs are never activated: writing to a VG with a missing member can lose the data on it.
  INACTIVE=$(lvs --noheadings -o vg_name,lv_name,lv_attr 2>/dev/null | awk -v p=" $(echo $PARTIAL) " 'substr($3,5,1)!="a" && index(p," "$1" ")==0 {print $1"/"$2}')
  if [ -n "$PARTIAL" ]; then
    fail "$(T "Volume group tidak lengkap (disk anggota hilang), tidak diaktifkan: $(echo $PARTIAL)" "Volume group incomplete (a member disk is missing), left inactive: $(echo $PARTIAL)")"
  fi
  if [ -n "$INACTIVE" ]; then
    if ask lvm "$(T "Aktifkan logical volume yang belum aktif ($(echo $INACTIVE))?" "Activate the inactive logical volumes ($(echo $INACTIVE))?")"; then
      vgscan >/dev/null 2>&1
      for vg in $(echo "$INACTIVE" | cut -d/ -f1 | sort -u); do vgchange -ay "$vg" >/dev/null 2>&1; done
      LEFT=$(lvs --noheadings -o vg_name,lv_name,lv_attr 2>/dev/null | awk -v p=" $(echo $PARTIAL) " 'substr($3,5,1)!="a" && index(p," "$1" ")==0 {print $1"/"$2}')
      if [ -z "$LEFT" ]; then fixed "$(T 'Semua logical volume aktif' 'All logical volumes are active')"
      else fail "$(T 'Masih belum aktif' 'Still inactive'): $(echo $LEFT)"; fi
    else
      warn "$(T 'Ada logical volume yang belum aktif' 'Some logical volumes are inactive'): $(echo $INACTIVE)"
    fi
  elif [ -z "$PARTIAL" ]; then
    ok "$(T 'Semua volume group lengkap dan logical volume aktif' 'Every volume group is complete and every logical volume is active')"
  fi
fi

head_ "5. Mount"
UNMOUNTED=$(fstab_entries | awk '$3!="swap" && $2!="none" && $4 !~ /(^|,)noauto(,|$)/ {print $2}' | while read -r mp; do
  findmnt -rn "$mp" >/dev/null 2>&1 || mountpoint -q "$mp" 2>/dev/null || echo "$mp"; done)
if [ -z "$UNMOUNTED" ]; then
  ok "$(T 'Semua mount di fstab sudah ter-mount' 'Every fstab mount is mounted')"
else
  info "$(T 'Belum ter-mount' 'Not mounted'): $(echo $UNMOUNTED)"
  if ask mount "$(T 'Jalankan mount -a sekarang?' 'Run mount -a now?')"; then
    command -v systemctl >/dev/null 2>&1 && systemctl daemon-reload >/dev/null 2>&1
    mount -a 2>&1 | sed 's/^/           /'
    LEFT=$(printf '%s\n' "$UNMOUNTED" | while read -r mp; do findmnt -rn "$mp" >/dev/null 2>&1 || mountpoint -q "$mp" 2>/dev/null || echo "$mp"; done)
    if [ -z "$LEFT" ]; then fixed "$(T 'Semua mount berhasil' 'Everything is mounted')"
    else fail "$(T 'Masih gagal mount' 'Still not mounted'): $(echo $LEFT)"; fi
  else
    fail "$(T 'Ada mount yang belum aktif; aplikasi yang memakai folder itu akan error' 'Some mounts are missing; applications using those folders will fail')"
  fi
fi

head_ "6. Database"
DBP=$(ps -eo comm= 2>/dev/null | grep -Ei '^(mysqld|mariadbd|postgres|postmaster|mongod|ora_pmon_.*|db2sysc|hdbindexserver|redis-server)$' | sort -u | tr '\n' ' ')
if [ -z "$DBP" ]; then
  ok "$(T 'Tidak ada proses database yang berjalan' 'No database process is running')"
elif [ "$FAIL" -gt 0 ]; then
  warn "$(T "Database berjalan ($DBP) padahal disk belum beres. Hentikan dulu sampai semua disk data dan mount benar, lalu start lagi dan cek path datanya." "A database is running ($DBP) while the disks are not right. Stop it until every data disk and mount is correct, then start it and check its data path.")"
else
  ok "$(T "Database berjalan ($DBP) dan semua disk sudah benar" "Database running ($DBP) and every disk is correct")"
fi

fi

head_ "$(T 'Ringkasan' 'Summary')"
echo "   OK: $OK   FIXED: $FIXED   WARN: $WARN   FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  T "   Ada item [FAIL]. Bereskan sebelum lanjut." "   There are [FAIL] items. Resolve them before continuing."; echo
else
  T "   Disk siap." "   Disks are ready."; echo
fi
[ "$FAIL" -gt 0 ] && exit 1
exit 0
