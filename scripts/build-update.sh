#!/usr/bin/env bash
# Builds the update bundle nodelift-update-<version>.nlu from git HEAD: the app built and pruned to what runs
# (no sources, no build tools), for upload on the System page or in the appliance console. Needs Node 22 on
# linux-x64, the same as the machines it updates.
#
#   scripts/build-update.sh [--key <private.key>] [output dir]     (default output: ./dist-package)
#
# Without --key the bundle is unsigned; sign it later with: node scripts/sign-update.mjs <file.nlu> <private.key>

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
KEY=""
if [[ "${1:-}" == "--key" ]]; then KEY="$2"; shift 2; fi
OUT="${1:-dist-package}"
EXE="precheck-kit/virtio-win-guest-tools.exe"

VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json | head -1)"
[[ -n "$VERSION" ]] || { echo "Cannot read the version from package.json." >&2; exit 1; }
[[ -f "$EXE" ]] || { echo "$EXE is missing. Copy it from the previous release package (it is not in git)." >&2; exit 1; }
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 22 ]] || { echo "Build with Node.js 22 (the machines run Node 22)." >&2; exit 1; }
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Uncommitted changes are not in the bundle (git HEAD is)." >&2
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/app" "$TMP/nodelift-update"
git archive HEAD | tar -x -C "$TMP/app"
cp "$EXE" "$TMP/app/$EXE"
(
  cd "$TMP/app"
  npm ci --no-audit --no-fund --loglevel=error
  npm run build >/dev/null
  npm prune --omit=dev --no-audit --no-fund --loglevel=error
  rm -rf server/src server/test web/src web/public web/index.html web/vite.config.ts server/tsconfig.json web/tsconfig.json
)
chmod +x "$TMP"/app/precheck-kit/*.sh "$TMP"/app/scripts/*.sh "$TMP/app/install.sh"
tar -czf "$TMP/nodelift-update/payload.tar.gz" -C "$TMP" app

# Changelog lines of this version go into the manifest, so the System page can show them before installing.
node - "$TMP/nodelift-update" "$VERSION" <<'JS'
const fs = require('fs'), crypto = require('crypto'), path = require('path');
const [dir, version] = process.argv.slice(2);
const payload = path.join(dir, 'payload.tar.gz');
const log = fs.readFileSync('CHANGELOG.md', 'utf8').split('\n');
const start = log.findIndex((l) => l.trim() === `## ${version}`);
const changes = [];
if (start >= 0) {
  for (const l of log.slice(start + 1)) {
    if (l.startsWith('## ')) break;
    if (l.startsWith('- ')) changes.push(l.slice(2).trim());
    else if (l.startsWith('  ') && changes.length) changes[changes.length - 1] += ' ' + l.trim();
  }
}
const m = {
  format: 1, product: 'vme-migrator', version, builtAt: new Date().toISOString(),
  nodeMajor: Number(process.versions.node.split('.')[0]), platform: process.platform, arch: process.arch,
  payloadSha256: crypto.createHash('sha256').update(fs.readFileSync(payload)).digest('hex'),
  payloadBytes: fs.statSync(payload).size, changes,
};
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
JS
mkdir -p "$OUT"
F="$OUT/nodelift-update-$VERSION.nlu"
tar -cf "$F" -C "$TMP" nodelift-update/manifest.json nodelift-update/payload.tar.gz
if [[ -n "$KEY" ]]; then node scripts/sign-update.mjs "$F" "$KEY"; else echo "Not signed yet: node scripts/sign-update.mjs $F <private.key>"; fi
echo "$F ($(du -h "$F" | cut -f1))"
