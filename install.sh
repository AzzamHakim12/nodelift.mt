#!/usr/bin/env bash
# Nodelift Migration Tools: install, update, repair, change password, uninstall.
#
#   tar xzf vme-migrator.tar.gz && sudo ./vme-migrator/install.sh     # interactive menu
#   sudo /opt/vme-migrator/install.sh                                  # same menu, from the installed copy
#
# Non-interactive:
#   --install | --update [file.tar.gz | file.nlu] | --repair | --password | --status | --uninstall [--purge]
#   -y   answer yes to confirmations (the admin password is still asked on first install)
#   --appliance   with --install: for the OVA build. No password, service installed but not started;
#                 the appliance console asks for the password on first start and starts the service.
#
# Layout:
#   /opt/vme-migrator            application (replaced on update)
#   /var/lib/vme-migrator/data   jobs + encrypted vCenter/VME credentials (kept on update/repair)
#   /var/lib/vme-migrator/work   scratch for VMDK/qcow2
#   /etc/vme-migrator.env        settings, including the admin password
#   systemd unit: vme-migrator

set -euo pipefail

APP_NAME="vme-migrator"
APP_DIR="/opt/vme-migrator"
STATE_DIR="/var/lib/vme-migrator"
ENV_FILE="/etc/vme-migrator.env"
UNIT_FILE="/etc/systemd/system/vme-migrator.service"
BACKUP_DIR="/var/backups/vme-migrator"
LOG="/var/log/vme-migrator-install.log"
PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ASSUME_YES=0
ACTION=""
UPDATE_FROM=""
PURGE=0
APPLIANCE=0

# ---- output helpers ------------------------------------------------------------
if [[ -t 1 ]]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B=""; G=""; Y=""; R=""; N=""; fi
say()  { printf '\n%s== %s%s\n' "$B" "$*" "$N"; }
ok()   { printf '   %sOK%s    %s\n' "$G" "$N" "$*"; }
warn() { printf '   %sNOTE%s  %s\n' "$Y" "$N" "$*"; }
err()  { printf '   %sFAIL%s  %s\n' "$R" "$N" "$*" >&2; }
die()  { err "$*"; exit 1; }
# set -e stops on any failed command; say where, so a stop is never silent (and the service may be down).
set -E
trap 'rc=$?; err "Stopped unexpectedly (line $LINENO, exit $rc). The service may be stopped: sudo systemctl start '"$APP_NAME"'. Log: $LOG"' ERR

confirm() {  # confirm "question" -> 0 for yes
  [[ $ASSUME_YES == 1 ]] && return 0
  local a=""; read -r -p "   $1 [y/N] " a || true
  [[ "$a" =~ ^[yY]([eE][sS])?$ ]]
}

run_logged() {  # run_logged "label" cmd...  (output to $LOG, tail shown on failure)
  local label="$1"; shift
  echo "---- $(date '+%F %T') $label: $*" >> "$LOG"
  if ! "$@" >> "$LOG" 2>&1; then
    err "$label failed. Last 25 lines of $LOG:"
    tail -25 "$LOG" | sed 's/^/        /' >&2
    return 1
  fi
}

usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

# ---- args ----------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --install) ACTION=install; shift ;;
    --update) ACTION=update; shift; if [[ $# -gt 0 && "$1" != -* ]]; then UPDATE_FROM="$1"; shift; fi ;;
    --repair) ACTION=repair; shift ;;
    --password) ACTION=password; shift ;;
    --status) ACTION=status; shift ;;
    --uninstall) ACTION=uninstall; shift ;;
    --purge) PURGE=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    --appliance) APPLIANCE=1; ASSUME_YES=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "Unknown option: $1"; usage 1 ;;
  esac
done

[[ $EUID -eq 0 ]] || die "Run with sudo:  sudo $0"
command -v systemctl >/dev/null || die "systemd not found. This script needs systemd."
mkdir -p "$(dirname "$LOG")"; touch "$LOG"; chmod 600 "$LOG"

# ---- facts ---------------------------------------------------------------------
pkg_version() { { sed -n 's/^  "version": "\(.*\)",$/\1/p' "$1/package.json" 2>/dev/null | head -1; } || true; }
is_installed() { [[ -f "$APP_DIR/package.json" && -f "$UNIT_FILE" ]]; }
service_active() { systemctl is-active --quiet "$APP_NAME" 2>/dev/null; }
env_get() { [[ -f "$ENV_FILE" ]] || return 0; sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}$/\1/p" "$ENV_FILE" | tail -1; }
port() { local p; p="$(env_get VMM_PORT)"; echo "${p:-8080}"; }
host_ip() { hostname -I 2>/dev/null | awk '{print $1}'; }

detect_os() {
  # shellcheck disable=SC1091
  . /etc/os-release
  case "${ID}:${ID_LIKE:-}" in
    ubuntu:*|debian:*|*:*debian*) FAMILY=deb ;;
    rocky:*|rhel:*|almalinux:*|*:*rhel*|*:*fedora*) FAMILY=rpm ;;
    *) die "OS ${PRETTY_NAME} is not supported (Ubuntu/Debian/Rocky/RHEL)." ;;
  esac
  OS_NAME="$PRETTY_NAME"
}

# ---- steps ---------------------------------------------------------------------
install_deps() {
  say "System dependencies"
  detect_os
  echo "   OS: $OS_NAME"
  if [[ $FAMILY == deb ]]; then
    export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
    run_logged "apt update" apt-get update -q || warn "apt update reported warnings (see $LOG); continuing."
    run_logged "Install packages" apt-get install -y -q qemu-utils nbdkit e2fsprogs nfs-common cifs-utils rsync curl ca-certificates tar python3-guestfs virt-v2v rhsrvany msitools cabextract
    # Toolkit: multi-disk check on Windows VMs over WinRM. Optional; the rest works without it.
    run_logged "Install WinRM client" apt-get install -y -q python3-winrm || warn "python3-winrm not installed: the Toolkit's Windows after check is unavailable."
  else
    run_logged "Install packages" dnf install -y -q qemu-img nbdkit nbdkit-curl-plugin e2fsprogs nfs-utils cifs-utils rsync curl tar python3-libguestfs virt-v2v msitools cabextract
    run_logged "Install WinRM client" dnf install -y -q python3-winrm || warn "python3-winrm not installed (on RHEL it comes from EPEL): the Toolkit's Windows after check is unavailable."
  fi
  ok "qemu-img, NFS/SMB clients, rsync, libguestfs, virt-v2v"

  local major; major="$(node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/')"
  if [[ "${major:-0}" -ge 22 ]]; then
    ok "Node $(node -v)"
  else
    if [[ $FAMILY == deb ]]; then
      run_logged "Setup repo Node 22" bash -c 'curl -fsSL https://deb.nodesource.com/setup_22.x | bash -'
      run_logged "Install Node" apt-get install -y -q nodejs
    else
      run_logged "Install Node" bash -c 'dnf module reset -y -q nodejs; dnf module install -y -q nodejs:22 || dnf install -y -q nodejs'
    fi
    ok "Node $(node -v)"
  fi
}

ask_password() {  # sets NEW_PW
  local p1 p2
  while true; do
    IFS= read -r -s -p "   Admin password for the web login (at least 8 characters): " p1 || { echo; die "Password input interrupted."; }; echo
    if [[ ${#p1} -lt 8 ]]; then warn "Too short."; continue; fi
    if [[ "$p1" =~ [\"\\\$\`] ]]; then warn "Do not use the characters \" \\ \$ or \`."; continue; fi
    if [[ "$p1" =~ ^[[:space:]] || "$p1" =~ [[:space:]]$ ]]; then warn "Do not start or end with a space."; continue; fi
    IFS= read -r -s -p "   Repeat the password: " p2 || { echo; die "Password input interrupted."; }; echo
    [[ "$p1" == "$p2" ]] && break
    warn "The passwords do not match, try again."
  done
  NEW_PW="$p1"
}

env_del() { [[ -f "$ENV_FILE" ]] && sed -i "/^$1=/d" "$ENV_FILE" || true; }

has_password() { [[ -n "$(env_get VMM_ADMIN_PASSWORD_HASH)" || -n "$(env_get VMM_ADMIN_PASSWORD)" ]]; }

# The env file keeps an scrypt hash (scrypt:N:r:p:salt:hash), never the password itself. Node reads the
# password from stdin, so it does not show up in the process list.
set_admin_password() {  # set_admin_password PASSWORD
  local h
  h="$(printf '%s' "$1" | node -e 'const c=require("crypto");let p="";process.stdin.on("data",(d)=>p+=d).on("end",()=>{const s=c.randomBytes(16);const k=c.scryptSync(p,s,32,{N:16384,r:8,p:1});process.stdout.write(`scrypt:16384:8:1:${s.toString("hex")}:${k.toString("hex")}`)})')" \
    || die "Could not hash the password (node missing?)."
  [[ "$h" == scrypt:* ]] || die "Could not hash the password."
  env_set VMM_ADMIN_PASSWORD_HASH "$h"
  env_del VMM_ADMIN_PASSWORD
}

# Older installs kept the plain password; it is replaced by its hash on update and repair.
migrate_password() {
  local pw; pw="$(env_get VMM_ADMIN_PASSWORD)"
  [[ -n "$pw" && -z "$(env_get VMM_ADMIN_PASSWORD_HASH)" ]] || return 0
  set_admin_password "$pw" && ok "Admin password now stored as a hash in $ENV_FILE."
}

env_set() {  # env_set KEY VALUE  (creates or replaces one line)
  local key="$1" val="$2" tmp
  tmp="$(mktemp)"
  [[ -f "$ENV_FILE" ]] && grep -v "^$key=" "$ENV_FILE" > "$tmp" || true
  printf '%s="%s"\n' "$key" "$val" >> "$tmp"
  install -m 600 -o root -g root "$tmp" "$ENV_FILE"
  rm -f "$tmp"
}

write_env_defaults() {
  local fresh=0
  [[ -f "$ENV_FILE" ]] || { : > "$ENV_FILE"; chmod 600 "$ENV_FILE"; fresh=1; }
  # HTTPS for new installs only: an upgrade keeps the address people already use.
  if [[ $fresh == 1 ]]; then
    env_set VMM_TLS 1
    # The appliance build runs in a chroot that shares the build host's network: its port 443 says nothing.
    if [[ $APPLIANCE == 0 ]] && ss -ltnH "sport = :443" 2>/dev/null | grep -q .; then env_set VMM_HTTPS_PORT 8443; warn "Port 443 is in use: the web interface uses HTTPS port 8443."; fi
  fi
  [[ -n "$(env_get VMM_PORT)" ]]         || env_set VMM_PORT 8080
  [[ -n "$(env_get VMM_DATA_DIR)" ]]     || env_set VMM_DATA_DIR "$STATE_DIR/data"
  [[ -n "$(env_get VMM_WORK_DIR)" ]]     || env_set VMM_WORK_DIR "$STATE_DIR/work"
  [[ -n "$(env_get VMM_MAX_PARALLEL)" ]] || env_set VMM_MAX_PARALLEL 1
  chmod 600 "$ENV_FILE"
}

# Older setups ran the server by hand from /opt/vme-migrator with data in ./data.
migrate_old_data() {
  local old="$APP_DIR/data"
  [[ -d "$old" ]] || return 0
  if [[ -f "$old/state.json" && ! -f "$STATE_DIR/data/state.json" ]]; then
    mkdir -p "$STATE_DIR/data"
    cp -a "$old/." "$STATE_DIR/data/"
    ok "Old data ($old) moved to $STATE_DIR/data, including jobs, connections and the encryption key."
  fi
  # Keep the old copy out of the app folder (it is replaced on update) but do not delete it.
  local keep; keep="$BACKUP_DIR/old-data-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$BACKUP_DIR"; mv "$old" "$keep"; chmod -R go-rwx "$keep"
  ok "A copy of the old data is kept in $keep."
  secure_data
}

prepare_dirs() {
  mkdir -p "$STATE_DIR/data" "$STATE_DIR/work" "$STATE_DIR/precheck-kit" "$BACKUP_DIR"
  secure_data
}

# Credentials are encrypted with data/master.key; neither may be readable by other users.
secure_data() {
  chown -R root:root "$STATE_DIR/data"
  chmod 700 "$STATE_DIR/data" "$BACKUP_DIR"
  find "$STATE_DIR/data" -type f -exec chmod 600 {} +
}

sync_app_from() {  # sync_app_from <source dir>
  local src="$1"
  [[ "$(cd "$src" && pwd)" == "$APP_DIR" ]] && return 0
  mkdir -p "$APP_DIR"
  if [[ -f "$src/MANIFEST" ]]; then
    # Only the files of this release: a package extracted over an older folder can hold files that no longer exist.
    run_logged "Copy app (MANIFEST)" rsync -a --files-from="$src/MANIFEST" "$src/" "$APP_DIR/"
    ( cd "$APP_DIR" && find . -type f -not -path './node_modules/*' -not -path './*/node_modules/*' -not -path './server/dist/*' \
        -not -path './web/dist/*' -not -path './data/*' -not -path './work/*' | sed 's|^\./||' | LC_ALL=C sort ) > "$APP_DIR/.files-now"
    LC_ALL=C sort "$src/MANIFEST" | LC_ALL=C comm -23 "$APP_DIR/.files-now" - | { grep -v '^\.files-now$' || true; } | while IFS= read -r f; do rm -f "$APP_DIR/$f"; done
    rm -f "$APP_DIR/.files-now"
  else
    run_logged "Copy app" rsync -a --delete \
      --exclude node_modules --exclude 'server/dist' --exclude 'web/dist' --exclude '/data' --exclude '/work' \
      "$src/" "$APP_DIR/"
  fi
}

build_app() {
  say "Build"
  ( cd "$APP_DIR" && run_logged "npm install" npm install --no-audit --no-fund --loglevel=error ) || return 1
  ( cd "$APP_DIR" && run_logged "npm run build" npm run build ) || return 1
  ok "Build finished (version $(pkg_version "$APP_DIR"))."
}

write_unit() {
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Nodelift Migration Tools (VMware to HPE VM Essentials migration)
After=network-online.target remote-fs.target
Wants=network-online.target

[Service]
Type=simple
# Root: the Datastore tab mounts NFS/SMB shares for the work folder and source datastores.
User=root
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$(command -v node) $APP_DIR/server/dist/index.js
Restart=on-failure
RestartSec=5
# A restart in the middle of a job marks that job failed; the source VM may be left powered off.
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF
  # Inside the OVA build chroot there is no running systemd to reload; the unit is read at first boot.
  [[ $APPLIANCE == 1 ]] || systemctl daemon-reload
}

# A server started by hand (e.g. "node server/dist/index.js" in a terminal) keeps the port busy.
free_port() {
  local p; p="$(port)"
  local line; line="$(ss -ltnpH "sport = :$p" 2>/dev/null | head -1 || true)"
  [[ -z "$line" ]] && return 0
  local pid; pid="$(sed -n 's/.*pid=\([0-9]*\).*/\1/p' <<<"$line" | head -1)"
  local svc_pid; svc_pid="$(systemctl show -p MainPID --value "$APP_NAME" 2>/dev/null || echo 0)"
  [[ -n "$pid" && "$pid" == "$svc_pid" ]] && return 0
  warn "Port $p is in use: $(ps -o pid=,args= -p "${pid:-0}" 2>/dev/null | cut -c1-90)"
  if confirm "Stop that process so the service can start?"; then
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do sleep 1; ss -ltnH "sport = :$p" | grep -q . || return 0; done
    kill -9 "$pid" 2>/dev/null || true
    sleep 1
  else
    die "Port $p is still in use. Stop that process (Ctrl+C in its terminal), then try again."
  fi
}

web_url() {  # the address people open, from what the server reports it listens on
  local f="$STATE_DIR/data/listen.json" hp
  if [[ -f "$f" ]] && grep -q '"https":true' "$f"; then
    hp="$(sed -n 's/.*"httpsPort":\([0-9]*\).*/\1/p' "$f")"
    [[ "$hp" == 443 ]] && echo "https://$(host_ip)" || echo "https://$(host_ip):$hp"
  else
    echo "http://$(host_ip):$(port)"
  fi
}

start_service() {
  say "Service"
  free_port
  systemctl enable "$APP_NAME" >/dev/null 2>&1
  systemctl restart "$APP_NAME"
  local p; p="$(port)"
  for _ in $(seq 1 20); do
    if curl -fsS "http://127.0.0.1:$p/api/session" >/dev/null 2>&1; then
      ok "Running: $(web_url)"
      return 0
    fi
    sleep 1
  done
  err "The service does not answer on port $p. Latest log:"
  journalctl -u "$APP_NAME" -n 20 --no-pager 2>/dev/null | sed 's/^/        /' >&2 || true
  return 1
}

backup_app() {  # prints the backup path
  local ver f
  ver="$(pkg_version "$APP_DIR")"
  f="$BACKUP_DIR/app-${ver:-unknown}-$(date +%Y%m%d-%H%M%S).tar.gz"
  mkdir -p "$BACKUP_DIR"
  tar -czf "$f" -C "$(dirname "$APP_DIR")" --exclude=node_modules --exclude=dist \
      --exclude="$(basename "$APP_DIR")/data" --exclude="$(basename "$APP_DIR")/work" "$(basename "$APP_DIR")"
  [[ -f "$STATE_DIR/data/state.json" ]] && cp -a "$STATE_DIR/data/state.json" "${f%.tar.gz}.state.json"
  # keep the 5 newest app backups
  ls -1t "$BACKUP_DIR"/app-*.tar.gz 2>/dev/null | tail -n +6 | while read -r old; do rm -f "$old" "${old%.tar.gz}.state.json"; done
  echo "$f"
}

restore_app() {  # restore_app <backup.tar.gz>
  rm -rf "$APP_DIR.failed"; mv "$APP_DIR" "$APP_DIR.failed"
  tar -xzf "$1" -C "$(dirname "$APP_DIR")"
  build_app && start_service
  rm -rf "$APP_DIR.failed"
}

running_jobs_guard() {
  local p; p="$(port)"
  service_active || return 0
  # Count running/queued jobs from the state file (the API needs a login).
  local f="$STATE_DIR/data/state.json"
  [[ -f "$f" ]] || return 0
  local n; n="$(grep -cE '"status": "(running|queued)"' "$f" || true)"
  if [[ "${n:-0}" -gt 0 ]]; then
    warn "Jobs are running or queued. Restarting the service marks them failed, and their source VMs can be left powered off."
    confirm "Continue anyway?" || die "Cancelled. Wait for the jobs to finish first (http://$(host_ip):$p)."
  fi
}

# ---- actions -------------------------------------------------------------------
do_install() {
  say "Install Nodelift Migration Tools $(pkg_version "$PKG_DIR")"
  echo "   App: $APP_DIR   Data: $STATE_DIR   Config: $ENV_FILE"
  install_deps
  prepare_dirs
  migrate_old_data
  sync_app_from "$PKG_DIR"
  build_app || die "Install stopped because the build failed."
  if [[ $APPLIANCE == 1 ]]; then
    # OVA build (inside a chroot): no password and nothing started. The appliance console sets the password
    # on first start and only then enables the service, so the web login is never open without one.
    write_env_defaults
    write_unit
    systemctl disable "$APP_NAME" >/dev/null 2>&1 || true
    ok "Installed for the appliance image (service not enabled; the console starts it)."
    return 0
  fi
  say "Admin password"
  if has_password; then
    migrate_password
    ok "Already set in $ENV_FILE (use the 'Change admin password' menu to change it)."
  else
    ask_password
    set_admin_password "$NEW_PW"
    ok "Saved as a hash in $ENV_FILE (readable by root only)."
  fi
  write_env_defaults
  write_unit
  start_service || die "Install finished but the service is not running. Try the Repair menu."
  summary
}

find_tarballs() {
  local home; home="$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)"
  local d
  for d in "$PWD" "$home" "$home/Downloads" "$(dirname "$PKG_DIR")" /tmp; do
    [[ -d "$d" ]] && find "$d" -maxdepth 1 -type f -name 'vme-migrator*.tar.gz' 2>/dev/null
  done | awk '!seen[$0]++' | xargs -r ls -1t 2>/dev/null || true
}

tar_version() {  # tar_version <file>
  local top; top="$(tar -tzf "$1" 2>/dev/null | head -1 | cut -d/ -f1)"
  { tar -xzOf "$1" "$top/package.json" 2>/dev/null | sed -n 's/^  "version": "\(.*\)",$/\1/p' | head -1; } || true
}

pick_update_source() {  # sets SRC_DIR (cleaned up by caller via TMP_EXTRACT)
  TMP_EXTRACT=""
  if [[ -n "$UPDATE_FROM" ]]; then
    [[ -f "$UPDATE_FROM" ]] || die "File $UPDATE_FROM does not exist."
    extract_tarball "$UPDATE_FROM"; return
  fi
  local options=() labels=()
  if [[ "$PKG_DIR" != "$APP_DIR" ]]; then
    options+=("dir:$PKG_DIR"); labels+=("This package folder: $PKG_DIR (version $(pkg_version "$PKG_DIR"))")
  fi
  local t
  while IFS= read -r t; do
    [[ -n "$t" ]] || continue
    options+=("tar:$t"); labels+=("$t (version $(tar_version "$t"), $(date -r "$t" '+%d %b %H:%M'))")
  done < <(find_tarballs)
  if [[ ${#options[@]} -eq 0 ]]; then
    warn "No update source found. Copy the new vme-migrator.tar.gz to your home folder, or run:"
    warn "  sudo $0 --update /path/vme-migrator.tar.gz"
    exit 1
  fi
  echo "   Update sources found:"
  local i
  for i in "${!labels[@]}"; do echo "     $((i + 1))) ${labels[$i]}"; done
  local choice=1
  if [[ $ASSUME_YES == 0 && ${#options[@]} -gt 1 ]]; then
    read -r -p "   Choose [1]: " choice || choice=""; choice="${choice:-1}"
  fi
  [[ "$choice" =~ ^[0-9]+$ && $choice -ge 1 && $choice -le ${#options[@]} ]] || die "Invalid choice."
  local sel="${options[$((choice - 1))]}"
  if [[ $sel == dir:* ]]; then SRC_DIR="${sel#dir:}"; else extract_tarball "${sel#tar:}"; fi
}

extract_tarball() {
  TMP_EXTRACT="$(mktemp -d)"
  tar -xzf "$1" -C "$TMP_EXTRACT" || die "Could not extract $1."
  SRC_DIR="$(find "$TMP_EXTRACT" -mindepth 1 -maxdepth 1 -type d | head -1)"
  [[ -f "$SRC_DIR/package.json" ]] && grep -q '"name": "vme-migrator"' "$SRC_DIR/package.json" \
    || die "$1 is not a Nodelift Migration Tools package."
}

do_update() {
  say "Update"
  # A signed bundle (.nlu) carries the built app: apply-update.sh verifies it, backs up, swaps and checks.
  if [[ "$UPDATE_FROM" == *.nlu ]]; then
    [[ -f "$UPDATE_FROM" ]] || die "File $UPDATE_FROM does not exist."
    running_jobs_guard
    local applier="$APP_DIR/scripts/apply-update.sh"
    [[ -f "$applier" ]] || applier="$PKG_DIR/scripts/apply-update.sh"
    [[ -f "$applier" ]] || die "This install has no apply-update.sh yet. Update once with the vme-migrator-<version>.tar.gz package first."
    trap - ERR
    bash "$applier" "$UPDATE_FROM" && exit 0
    die "The update did not finish. See $STATE_DIR/update/update.log."
  fi
  pick_update_source
  local from to; from="$(pkg_version "$APP_DIR")"; to="$(pkg_version "$SRC_DIR")"
  echo "   Installed: ${from:-?}   New: ${to:-?}"
  [[ "$from" == "$to" ]] && warn "Same version; the files are copied and built again anyway."
  if ! confirm "Continue with the update? Job and connection data are kept."; then
    [[ -z "$TMP_EXTRACT" ]] || rm -rf "$TMP_EXTRACT"
    echo "   Cancelled."; exit 0
  fi
  running_jobs_guard
  local bak; bak="$(backup_app)"; ok "Backup: $bak"
  migrate_old_data
  systemctl stop "$APP_NAME" 2>/dev/null || true
  sync_app_from "$SRC_DIR"
  [[ -n "$TMP_EXTRACT" ]] && rm -rf "$TMP_EXTRACT"
  # The installed copy of this script is updated too, so later runs use the new menu.
  chmod +x "$APP_DIR/install.sh" 2>/dev/null || true
  if ! build_app; then
    err "The new version failed to build. Restoring the previous version..."
    if restore_app "$bak"; then warn "Update cancelled; version ${from} is restored and running again."; exit 1; fi
    die "Restore failed. Try the Repair menu."
  fi
  write_env_defaults
  migrate_password
  write_unit
  start_service || die "The service is not running after the update. Try the Repair menu."
  ok "Update ${from} to ${to} finished."
}

do_repair() {
  say "Repair (data is kept)"
  running_jobs_guard
  install_deps
  prepare_dirs
  migrate_old_data
  systemctl stop "$APP_NAME" 2>/dev/null || true
  if [[ ! -f "$APP_DIR/package.json" ]]; then
    [[ -f "$PKG_DIR/package.json" && "$PKG_DIR" != "$APP_DIR" ]] || die "$APP_DIR is damaged and no source package is available. Extract vme-migrator.tar.gz and run install.sh from there."
    sync_app_from "$PKG_DIR"
  fi
  # The appliance ships built files only; it is rebuilt from a release package, not from itself.
  if [[ ! -d "$APP_DIR/server/src" ]]; then
    [[ -f "$PKG_DIR/package.json" && -d "$PKG_DIR/server/src" && "$PKG_DIR" != "$APP_DIR" ]] \
      || die "This install has no sources to rebuild from (appliance). Run: sudo ./vme-migrator/install.sh --update vme-migrator-<version>.tar.gz"
    sync_app_from "$PKG_DIR"
  fi
  rm -rf "$APP_DIR/node_modules" "$APP_DIR/server/node_modules" "$APP_DIR/web/node_modules" "$APP_DIR/server/dist" "$APP_DIR/web/dist"
  build_app || die "Build failed during repair."
  if ! has_password; then
    warn "No admin password in $ENV_FILE yet."
    ask_password; set_admin_password "$NEW_PW"
  fi
  migrate_password
  write_env_defaults
  chmod 600 "$ENV_FILE"; chown root:root "$ENV_FILE"
  write_unit
  start_service || die "The service is still not running. Share the output of: journalctl -u $APP_NAME -n 50"
  ok "Repair finished."
}

do_password() {
  say "Change admin password"
  running_jobs_guard
  ask_password
  set_admin_password "$NEW_PW"
  ok "Password saved (as a hash)."
  if service_active; then
    systemctl restart "$APP_NAME"
    ok "Service restarted; sign in again in the browser with the new password."
  fi
}

do_status() {
  say "Status"
  if ! is_installed; then warn "Not installed."; return; fi
  echo "   Version     : $(pkg_version "$APP_DIR")  ($APP_DIR)"
  if service_active; then echo "   Service     : ${G}active${N}  http://$(host_ip):$(port)"; else echo "   Service     : ${R}inactive${N}"; fi
  echo "   Data        : $(env_get VMM_DATA_DIR)"
  local w; w="$(env_get VMM_WORK_DIR)"
  echo "   Work folder : $w ($(df -h --output=avail "$w" 2>/dev/null | tail -1 | tr -d ' ') free)"
  echo "   qemu-img    : $(qemu-img --version 2>/dev/null | head -1 || echo 'MISSING')"
  echo "   Node        : $(node -v 2>/dev/null || echo 'MISSING')"
  echo "   Log         : journalctl -u $APP_NAME -f"
}

do_uninstall() {
  say "Uninstall"
  echo "   Removes: the service, $APP_DIR."
  if [[ $PURGE == 0 && $ASSUME_YES == 0 ]]; then
    confirm "Also delete the data (job history, saved vCenter and VME connections) and $ENV_FILE?" && PURGE=1
  fi
  [[ $PURGE == 1 ]] && echo "   Data is deleted too: $STATE_DIR, $ENV_FILE." || echo "   Data is kept: $STATE_DIR and $ENV_FILE (reused if you install again)."
  if [[ $ASSUME_YES == 0 ]]; then
    local a=""; read -r -p "   Type 'delete' to continue: " a || true
    [[ "$a" == "delete" ]] || { echo "   Cancelled."; exit 0; }
  fi
  running_jobs_guard
  systemctl disable --now "$APP_NAME" >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE"; systemctl daemon-reload
  ok "Service removed."
  # Shares mounted from the Datastore tab stay mounted until reboot; list them so nothing is left by surprise.
  local m; m="$(awk '$2 ~ /^\/mnt\// && ($3 ~ /^nfs/ || $3 == "cifs") {print "     " $2 "  (" $1 ")"}' /proc/mounts)"
  [[ -n "$m" ]] && { warn "Shares still mounted (unmount with: sudo umount <path>):"; echo "$m"; }
  rm -rf "$APP_DIR" "$APP_DIR.failed"
  ok "$APP_DIR removed."
  if [[ $PURGE == 1 ]]; then
    rm -rf "$STATE_DIR" "$ENV_FILE" "$BACKUP_DIR"
    ok "Data, config and backups removed."
  fi
  echo "   System packages (qemu-utils, nbdkit, Node.js, nfs-common, cifs-utils) are not removed."
}

summary() {
  say "Done"
  echo "   Open   : http://$(host_ip):$(port)"
  echo "   Menu   : sudo $APP_DIR/install.sh   (update, repair, change password, uninstall)"
  echo "   Log    : journalctl -u $APP_NAME -f"
}

menu() {
  local inst_ver pkg_ver
  inst_ver="$(pkg_version "$APP_DIR")"; pkg_ver="$(pkg_version "$PKG_DIR")"
  printf '\n%sNodelift Migration Tools%s\n' "$B" "$N"
  if ! is_installed; then
    if [[ -f "$APP_DIR/package.json" ]]; then
      echo "   Found app files in $APP_DIR (version ${inst_ver:-?}), but no service is installed."
    else
      echo "   Not installed on this server."
    fi
    echo "   This package: version ${pkg_ver:-?} ($PKG_DIR)"
    if confirm "Install now?"; then do_install; else echo "   Cancelled."; fi
    return
  fi
  echo "   Installed   : version ${inst_ver:-?} in $APP_DIR, service $(service_active && echo "${G}active${N}" || echo "${R}inactive${N}")"
  [[ "$PKG_DIR" != "$APP_DIR" ]] && echo "   This package: version ${pkg_ver:-?} ($PKG_DIR)"
  local n; n="$(find_tarballs | wc -l)"
  [[ "$n" -gt 0 ]] && echo "   Update files found: $n tar.gz"
  cat <<EOF

   1) Update      replace the app with a new version (data is kept)
   2) Repair      reinstall dependencies, rebuild, fix the service (data is kept)
   3) Change admin password
   4) Status
   5) Uninstall
   0) Exit
EOF
  local c=""; read -r -p "   Choose: " c || true
  case "$c" in
    1) do_update ;; 2) do_repair ;; 3) do_password ;; 4) do_status ;; 5) do_uninstall ;; *) exit 0 ;;
  esac
}

# ---- main ----------------------------------------------------------------------
case "$ACTION" in
  install)   if is_installed; then warn "Already installed; running repair."; do_repair; else do_install; fi ;;
  update)    is_installed || die "Not installed. Run: sudo $0 --install"; do_update ;;
  repair)    do_repair ;;
  password)  do_password ;;
  status)    do_status ;;
  uninstall) is_installed || [[ -d "$APP_DIR" ]] || die "Nothing is installed."; do_uninstall ;;
  "")        menu ;;
esac
