#!/usr/bin/env bash
# Build the release package vme-migrator-<version>.tar.gz from the committed files (git HEAD) plus the
# virtio-win installer, which is not in git. A MANIFEST lists every file, so install.sh and build-ova.sh
# copy exactly this release, even when it is extracted over an older folder.
#
#   scripts/package.sh [output dir]      (default: ./dist-package)

set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
OUT="${1:-dist-package}"
EXE="precheck-kit/virtio-win-guest-tools.exe"

VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json | head -1)"
[[ -n "$VERSION" ]] || { echo "Cannot read the version from package.json." >&2; exit 1; }
[[ -f "$EXE" ]] || { echo "$EXE is missing. Copy it from the previous release package (it is not in git)." >&2; exit 1; }
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "Uncommitted changes are not packaged (git HEAD is). Commit first, or continue knowing that." >&2
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
git archive --prefix=vme-migrator/ HEAD | tar -x -C "$TMP"
cp "$EXE" "$TMP/vme-migrator/$EXE"
chmod +x "$TMP"/vme-migrator/precheck-kit/*.sh "$TMP/vme-migrator/install.sh" "$TMP/vme-migrator/appliance/build-ova.sh" "$TMP/vme-migrator/scripts/package.sh"
( cd "$TMP/vme-migrator" && { find . -type f | sed 's|^\./||'; echo MANIFEST; } | LC_ALL=C sort -u > MANIFEST )

mkdir -p "$OUT"
tar -czf "$OUT/vme-migrator-$VERSION.tar.gz" -C "$TMP" vme-migrator
echo "$OUT/vme-migrator-$VERSION.tar.gz ($(wc -l < "$TMP/vme-migrator/MANIFEST") files, $(du -h "$OUT/vme-migrator-$VERSION.tar.gz" | cut -f1))"
