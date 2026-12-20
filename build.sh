#!/bin/sh
# Packs src/ and LICENSE into an add-on archive: build.sh [output.xpi], default dist/zen-tinted-toolbar.xpi.
# A failed build leaves the previous archive in place.
set -eu
root=$(cd "$(dirname "$0")" && pwd)
out=${1:-$root/dist/zen-tinted-toolbar.xpi}
case $out in
  *.xpi) ;;
  *) echo "build.sh: the output path must end in .xpi: $out" >&2; exit 2 ;;
esac
case $out in /*) ;; *) out=$PWD/$out ;; esac
mkdir -p "$(dirname "$out")"
tmp=$out.$$.tmp
trap 'rm -f "$tmp"' EXIT
src=$root/src
zip -q -X -j -MM "$tmp" "$src/manifest.json" "$src/schema.json" "$src/parent.js" "$src/background.js" "$src/color.js" \
  "$src/content.js" "$src/toolbar.css" "$src/icon.svg" "$root/LICENSE"
mv "$tmp" "$out"
