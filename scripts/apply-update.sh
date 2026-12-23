#!/usr/bin/env bash
# Nodelift Migration Tools: apply a signed update bundle, or go back to a backup.
#
#   apply-update.sh <file.nlu>                 install the bundle (verified again here)
#   apply-update.sh --rollback <backup.tar.gz> restore a backup made by an earlier update
#   apply-update.sh --appliance-files          write the installed version's appliance files and missing packages
#                                              (once, on an appliance updated to 0.9.13 by an older version)
#
# Started by the web service (System page, through systemd-run), by the appliance console, or by
# install.sh --update file.nlu. Run as root. Progress goes to <state dir>/update/status.json for the web page and
# to update.log. When the new version does not answer within 90 s, the backup is restored automatically.

set -Eeuo pipefail

APP_DIR="${NODELIFT_APP_DIR:-/opt/vme-migrator}"
STATE_DIR="${NODELIFT_STATE_DIR:-/var/lib/vme-migrator}"
ENV_FILE="${NODELIFT_ENV_FILE:-/etc/vme-migrator.env}"
NO_SERVICE="${NODELIFT_NO_SERVICE:-0}"   # tests only: no systemctl, no health check
# The appliance's own files (console, systemd units, sysctl) live under / ; tests point this at a scratch folder.
ROOT="${NODELIFT_APPLIANCE_ROOT:-}"
FAIL_CHECK="${NODELIFT_TEST_FAIL_CHECK:-}"   # tests only: this version "does not answer" the health check
SERVICE=vme-migrator
UPD="$STATE_DIR/update"
BK="$UPD/backups"
LOG="$UPD/update.log"
NODE="$(command -v node || echo /usr/local/bin/node)"

mkdir -p "$UPD" "$BK"
chmod 700 "$UPD"

MODE=install
FILE="${1:-}"
if [[ "$FILE" == "--rollback" ]]; then MODE=rollback; FILE="${2:-}"; fi
if [[ "$FILE" == "--appliance-files" ]]; then MODE=layer; FILE="$0"; fi
[[ -n "$FILE" && -f "$FILE" ]] || { echo "Usage: $0 <file.nlu> | --rollback <backup.tar.gz> | --appliance-files" >&2; exit 2; }

ver_of() { "$NODE" -e 'try{console.log(require(process.argv[1]).version)}catch{console.log("")}' "$1/server/package.json"; }
json_str() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '\n\r'; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

FROM="$(ver_of "$APP_DIR")"
TO=""
STEP=verify
STARTED="$(now)"
BACKUP=""
# The appliance files the running version brought, read before anything is replaced (see apply_layer).
OLD_LAYER_LIST="$UPD/old-layer.list"
if [[ -d "$APP_DIR/appliance/rootfs" ]]; then
  ( cd "$APP_DIR/appliance/rootfs" && find . -type f -not -path '*/__pycache__/*' | sed 's|^\./||' | LC_ALL=C sort ) > "$OLD_LAYER_LIST"
else
  : > "$OLD_LAYER_LIST"
fi

status() {  # status <state> [message]
  printf '{"state":"%s","mode":"%s","step":"%s","from":"%s","to":"%s","startedAt":"%s","updatedAt":"%s","message":"%s"}\n' \
    "$1" "$MODE" "$STEP" "$(json_str "$FROM")" "$(json_str "$TO")" "$STARTED" "$(now)" "$(json_str "${2:-}")" > "$UPD/status.json.tmp"
  mv -f "$UPD/status.json.tmp" "$UPD/status.json"
  echo "$(date '+%F %T') [$STEP] $1 ${2:-}" >> "$LOG"
}
history() {  # history <result> [message]
  printf '{"at":"%s","mode":"%s","from":"%s","to":"%s","result":"%s","message":"%s"}\n' \
    "$(now)" "$MODE" "$(json_str "$FROM")" "$(json_str "$TO")" "$1" "$(json_str "${2:-}")" >> "$UPD/history.jsonl"
}
step() { STEP="$1"; status running "${2:-}"; echo "== $1"; }
finish_failed() { status failed "$1"; history failed "$1"; echo "FAIL: $1" >&2; exit 1; }
trap 'finish_failed "Stopped at line $LINENO of apply-update.sh (exit $?). See $LOG."' ERR

port() {
  local p="${NODELIFT_PORT:-}"
  [[ -n "$p" ]] || p="$(sed -n 's/^VMM_PORT="\{0,1\}\([0-9]*\)"\{0,1\}$/\1/p' "$ENV_FILE" 2>/dev/null | tail -1)"
  echo "${p:-8080}"
}

# The service answers /api/session with the version it runs.
healthy() {  # healthy <expected version>
  [[ -n "$FAIL_CHECK" && "$FAIL_CHECK" == "$1" ]] && return 1
  [[ "$NO_SERVICE" == 1 ]] && return 0
  local p v; p="$(port)"
  for _ in $(seq 1 45); do
    v="$(curl -fsS --max-time 3 "http://127.0.0.1:$p/api/session" 2>/dev/null | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).version||"")}catch{console.log("")}})' || true)"
    [[ -n "$v" && ( -z "$1" || "$v" == "$1" ) ]] && return 0
    sleep 2
  done
  return 1
}
svc() { [[ "$NO_SERVICE" == 1 ]] || systemctl "$@" "$SERVICE"; }

make_backup() {
  local ts f
  ts="$(date +%Y%m%d-%H%M%S)"
  f="$BK/app-${FROM:-unknown}-$ts.tar.gz"
  # Full copy including node_modules and the built files: the appliance has no sources to rebuild from.
  tar -czf "$f" -C "$(dirname "$APP_DIR")" "$(basename "$APP_DIR")"
  printf '{"version":"%s","createdAt":"%s"}\n' "$(json_str "$FROM")" "$(now)" > "${f%.tar.gz}.json"
  BACKUP="$f"
}

# Keep the three newest backups; called only after success, so a rollback never prunes the backup it restores.
prune_backups() {
  ls -1t "$BK"/app-*.tar.gz 2>/dev/null | tail -n +4 | while read -r old; do rm -f "$old" "${old%.tar.gz}.json"; done || true
  ls -1t "$BK"/layer-*.tar.gz 2>/dev/null | tail -n +4 | while read -r old; do rm -f "$old" "${old%.tar.gz}.files" "${old%.tar.gz}.existing"; done || true
}

# ---- appliance layer: the files of appliance/rootfs, and the packages in appliance/packages.txt ----------------
LAYER=""          # backup of the appliance files this run replaced (base name, without .tar.gz)
LAYER_NOTE=""
CONSOLE_CHANGED=0
is_appliance() { [[ -f "$ROOT/etc/systemd/system/nodelift-console.service" ]]; }
layer_files() { ( cd "$1" && find . -type f -not -path '*/__pycache__/*' | sed 's|^\./||' | LC_ALL=C sort ); }
console_sum() { { find "$ROOT/usr/lib/nodelift/console" "$ROOT/etc/systemd/system/nodelift-console.service" -type f -not -path '*/__pycache__/*' -exec sha256sum {} + 2>/dev/null || true; } | sed 's/ .*//' | LC_ALL=C sort | sha256sum; }

# Copies the appliance files of the new version over the system ones, file by file (directories keep their owner
# and mode). The files it replaces, and the list of files it adds, are saved first so they can be put back.
apply_layer() {
  local src="$APP_DIR/appliance/rootfs" f before
  is_appliance && [[ -d "$src" ]] || return 0
  step appliance "Updating the appliance files"
  LAYER="$BK/layer-${FROM:-unknown}-$(date +%Y%m%d-%H%M%S)"
  # The saved list covers the old version's files too, so a later rollback also removes what this one added.
  # Called in an if, where set -e is off: each step that matters returns on its own.
  { layer_files "$src"; cat "$OLD_LAYER_LIST" 2>/dev/null || true; } | LC_ALL=C sort -u > "$LAYER.files" || return 1
  : > "$LAYER.existing"
  while IFS= read -r f; do if [[ -e "$ROOT/$f" ]]; then echo "$f" >> "$LAYER.existing"; fi; done < "$LAYER.files"
  tar -czf "$LAYER.tar.gz" -C "${ROOT:-/}" -T "$LAYER.existing" || { rm -f "$LAYER".*; LAYER=""; return 1; }
  if [[ -n "$BACKUP" ]]; then
    printf '{"version":"%s","createdAt":"%s","layer":"%s"}\n' "$(json_str "$FROM")" "$(now)" "$(json_str "$LAYER")" > "${BACKUP%.tar.gz}.json"
  fi
  before="$(console_sum)"
  while IFS= read -r f; do install -D -m "$(stat -c %a "$src/$f")" "$src/$f" "$ROOT/$f" || return 1; done < <(layer_files "$src")
  if [[ "$(console_sum)" != "$before" ]]; then CONSOLE_CHANGED=1; fi
  if [[ "$NO_SERVICE" != 1 ]]; then
    systemctl daemon-reload || true
    sysctl --system >/dev/null 2>&1 || true
  fi
}

# Puts the appliance files back as they were before apply_layer: changed files restored, added files removed.
restore_layer() {  # restore_layer <base>
  local base="$1" f
  [[ -n "$base" && -f "$base.tar.gz" && -f "$base.files" && -f "$base.existing" ]] || return 0
  while IFS= read -r f; do grep -qxF -- "$f" "$base.existing" || rm -f "$ROOT/$f"; done < "$base.files"
  tar -xzf "$base.tar.gz" -C "${ROOT:-/}"
  if [[ "$NO_SERVICE" != 1 ]]; then systemctl daemon-reload || true; fi
}

# Installs the packages the appliance should have and lacks (an older image, for example without qemu-guest-agent).
# Only with a reachable package mirror; without one the update is still complete and the note says what is missing.
ensure_packages() {
  local want="$APP_DIR/appliance/packages.txt" p missing=()
  is_appliance && [[ -f "$want" ]] || return 0
  while read -r p _; do
    [[ -z "$p" || "$p" == \#* ]] && continue
    dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed' || missing+=("$p")
  done < "$want"
  ((${#missing[@]})) || return 0
  if [[ "$NO_SERVICE" == 1 ]]; then LAYER_NOTE="Missing packages: ${missing[*]}."; return 0; fi
  step packages "Installing ${missing[*]}"
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
  if { timeout 120 apt-get update -q && timeout 900 apt-get install -y -q --no-install-recommends "${missing[@]}"; } >> "$LOG" 2>&1; then
    LAYER_NOTE="Installed ${missing[*]}."
  else
    LAYER_NOTE="Could not install ${missing[*]} (no package mirror reachable?). The update itself is complete; see $LOG."
  fi
}

# The console runs the update as its own child, so it is restarted only after this script has ended.
reload_console() {
  [[ "$CONSOLE_CHANGED" == 1 && "$NO_SERVICE" != 1 ]] || return 0
  systemctl is-active --quiet nodelift-console.service || return 0
  systemd-run --on-active=5 --collect --quiet --unit="nodelift-console-reload-$$" systemctl restart nodelift-console.service || true
  LAYER_NOTE="${LAYER_NOTE:+$LAYER_NOTE }The console restarts in a few seconds with its new version."
}

restore() {  # restore <backup.tar.gz>
  rm -rf "$APP_DIR.restore"
  mkdir -p "$APP_DIR.restore"
  tar -xzf "$1" -C "$APP_DIR.restore"
  [[ -f "$APP_DIR.restore/$(basename "$APP_DIR")/server/dist/index.js" ]] || { rm -rf "$APP_DIR.restore"; return 1; }
  rm -rf "$APP_DIR.old"
  [[ -d "$APP_DIR" ]] && mv "$APP_DIR" "$APP_DIR.old"
  mv "$APP_DIR.restore/$(basename "$APP_DIR")" "$APP_DIR"
  rm -rf "$APP_DIR.restore" "$APP_DIR.old"
}

echo "$(date '+%F %T') ==== $MODE $FILE (installed: ${FROM:-?})" >> "$LOG"

# The update to 0.9.13 is run by the script of the version before it, which knows nothing of the appliance files.
if [[ "$MODE" == layer ]]; then
  TO="$FROM"
  is_appliance || finish_failed "This is not a Nodelift appliance (no nodelift-console.service)."
  apply_layer || finish_failed "Could not write all appliance files. See $LOG."
  ensure_packages
  reload_console
  STEP=appliance; status done "Appliance files of $FROM written.${LAYER_NOTE:+ $LAYER_NOTE}"
  history done "appliance files${LAYER_NOTE:+: $LAYER_NOTE}"
  echo "OK: appliance files of $FROM written.${LAYER_NOTE:+ $LAYER_NOTE}"
  exit 0
fi

if [[ "$MODE" == install ]]; then
  step verify "Checking the signature and checksum"
  info="$("$NODE" "$APP_DIR/server/dist/update-cli.js" verify "$FILE")" || finish_failed "$(printf '%s' "$info" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).error)}catch{console.log("Verification failed.")}})')"
  TO="$(printf '%s' "$info" | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version))')"
  rm -rf "$UPD/staging"; mkdir -p "$UPD/staging"
  tar -xf "$FILE" -C "$UPD/staging" nodelift-update/payload.tar.gz
  tar -xzf "$UPD/staging/nodelift-update/payload.tar.gz" -C "$UPD/staging"
  rm -f "$UPD/staging/nodelift-update/payload.tar.gz"
  [[ -f "$UPD/staging/app/server/dist/index.js" ]] || finish_failed "The bundle has no built app inside."

  step backup "Saving version $FROM"
  make_backup

  step stop "Stopping the service"
  svc stop

  step install "Copying version $TO"
  mkdir -p "$APP_DIR"
  rsync -a --delete "$UPD/staging/app/" "$APP_DIR/"
  chown -R root:root "$APP_DIR"
  find "$APP_DIR/precheck-kit" "$APP_DIR/scripts" -name '*.sh' -exec chmod 755 {} + 2>/dev/null || true
  [[ -f "$APP_DIR/install.sh" ]] && chmod 755 "$APP_DIR/install.sh"
  rm -rf "$UPD/staging"
  if ! apply_layer; then
    step restore "The appliance files of $TO could not be written; restoring $FROM"
    restore_layer "$LAYER"
    restore "$BACKUP"
    svc start
    finish_failed "Could not write the appliance files of version $TO; version $FROM was restored. See $LOG."
  fi

  step start "Starting version $TO"
  svc start

  step check "Waiting for version $TO to answer"
  if healthy "$TO"; then
    ensure_packages
    reload_console
    STEP=check; status done "Version $TO is running.${LAYER_NOTE:+ $LAYER_NOTE}"
    history done "$LAYER_NOTE"
    prune_backups
    [[ "$FILE" == "$UPD/incoming.nlu" ]] && rm -f "$FILE"
    echo "OK: version $TO is running.${LAYER_NOTE:+ $LAYER_NOTE}"
    exit 0
  fi

  # The new version did not come up: put the old one back, appliance files included.
  step restore "Version $TO did not answer; restoring $FROM"
  svc stop || true
  restore "$BACKUP"
  restore_layer "$LAYER"
  svc start
  if healthy "$FROM"; then
    status rolled-back "Version $TO did not start, so $FROM was restored and is running again. See $LOG and journalctl -u $SERVICE."
    history rolled-back "new version did not start"
    exit 1
  fi
  finish_failed "Version $TO did not start and the restored $FROM does not answer either. Run: sudo /opt/vme-migrator/install.sh (Repair)."
fi

# Rollback: only backups made by this script are accepted.
case "$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")" in
  "$BK"/app-*.tar.gz) ;;
  *) finish_failed "Only backups in $BK can be restored." ;;
esac
TO="$("$NODE" -e 'try{console.log(require(process.argv[1]).version)}catch{console.log("?")}' "${FILE%.tar.gz}.json")"
# The appliance files saved by the update that replaced this version, if it changed any.
TARGET_LAYER="$("$NODE" -e 'try{console.log(require(process.argv[1]).layer||"")}catch{console.log("")}' "${FILE%.tar.gz}.json")"
case "$TARGET_LAYER" in "" | "$BK"/layer-*) ;; *) finish_failed "The backup names appliance files outside $BK." ;; esac
step backup "Saving version $FROM"
target="$FILE"
make_backup
step stop "Stopping the service"
svc stop
step restore "Restoring version $TO"
restore "$target" || finish_failed "The backup $target is damaged."
if is_appliance; then
  # The restored version's own appliance files first (this also saves the current ones with the backup of $FROM),
  # then the exact state the update had replaced, when that was saved.
  before="$(console_sum)"
  apply_layer || echo "Could not write all appliance files of $TO; restoring the saved ones." >> "$LOG"
  [[ -n "$TARGET_LAYER" ]] && restore_layer "$TARGET_LAYER"
  if [[ "$(console_sum)" != "$before" ]]; then CONSOLE_CHANGED=1; fi
fi
step start "Starting version $TO"
svc start
step check "Waiting for version $TO to answer"
if healthy "$TO"; then
  reload_console
  status done "Version $TO is running.${LAYER_NOTE:+ $LAYER_NOTE}"
  history done
  prune_backups
  exit 0
fi
finish_failed "Version $TO does not answer after the restore. The backup of $FROM is $BACKUP."
