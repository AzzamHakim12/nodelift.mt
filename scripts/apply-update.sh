#!/usr/bin/env bash
# Nodelift Migration Tools: apply a signed update bundle, or go back to a backup.
#
#   apply-update.sh <file.nlu>                 install the bundle (verified again here)
#   apply-update.sh --rollback <backup.tar.gz> restore a backup made by an earlier update
#
# Started by the web service (System page, through systemd-run), by the appliance console, or by
# install.sh --update file.nlu. Run as root. Progress goes to <state dir>/update/status.json for the web page and
# to update.log. When the new version does not answer within 90 s, the backup is restored automatically.

set -Eeuo pipefail

APP_DIR="${NODELIFT_APP_DIR:-/opt/vme-migrator}"
STATE_DIR="${NODELIFT_STATE_DIR:-/var/lib/vme-migrator}"
ENV_FILE="${NODELIFT_ENV_FILE:-/etc/vme-migrator.env}"
NO_SERVICE="${NODELIFT_NO_SERVICE:-0}"   # tests only: no systemctl, no health check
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
[[ -n "$FILE" && -f "$FILE" ]] || { echo "Usage: $0 <file.nlu> | --rollback <backup.tar.gz>" >&2; exit 2; }

ver_of() { "$NODE" -e 'try{console.log(require(process.argv[1]).version)}catch{console.log("")}' "$1/server/package.json"; }
json_str() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr -d '\n\r'; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

FROM="$(ver_of "$APP_DIR")"
TO=""
STEP=verify
STARTED="$(now)"
BACKUP=""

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
prune_backups() { ls -1t "$BK"/app-*.tar.gz 2>/dev/null | tail -n +4 | while read -r old; do rm -f "$old" "${old%.tar.gz}.json"; done || true; }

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

  step start "Starting version $TO"
  svc start

  step check "Waiting for version $TO to answer"
  if healthy "$TO"; then
    STEP=check; status done "Version $TO is running."
    history done
    prune_backups
    [[ "$FILE" == "$UPD/incoming.nlu" ]] && rm -f "$FILE"
    echo "OK: version $TO is running."
    exit 0
  fi

  # The new version did not come up: put the old one back.
  step restore "Version $TO did not answer; restoring $FROM"
  svc stop || true
  restore "$BACKUP"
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
step backup "Saving version $FROM"
target="$FILE"
make_backup
step stop "Stopping the service"
svc stop
step restore "Restoring version $TO"
restore "$target" || finish_failed "The backup $target is damaged."
step start "Starting version $TO"
svc start
step check "Waiting for version $TO to answer"
if healthy "$TO"; then
  status done "Version $TO is running."
  history done
  prune_backups
  exit 0
fi
finish_failed "Version $TO does not answer after the restore. The backup of $FROM is $BACKUP."
