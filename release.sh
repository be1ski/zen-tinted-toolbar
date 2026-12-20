#!/bin/sh
# Makes the two release files for a tag: release.sh <tag> <out-dir>, with GITHUB_REPOSITORY=owner/name.
# The tag must be v + the manifest's version. Writes <out-dir>/zen-tinted-toolbar.xpi and
# <out-dir>/updates.json, the update manifest the add-on's update_url reads. Needs zip, jq and openssl.
set -eu
root=$(cd "$(dirname "$0")" && pwd)
[ $# -eq 2 ] || { echo "usage: release.sh <tag> <out-dir>" >&2; exit 2; }
tag=$1 out=$2
repo=${GITHUB_REPOSITORY:?set GITHUB_REPOSITORY to owner/name}
version=$(jq -er .version "$root/src/manifest.json")
id=$(jq -er .browser_specific_settings.gecko.id "$root/src/manifest.json")
if [ "$tag" != "v$version" ]; then
  echo "release.sh: the tag $tag is not v$version, the manifest's version" >&2
  exit 2
fi
# Installs read updates.json at the manifest's update_url: it must be this repository's, or the file written here is
# never read.
update_url=$(jq -er .browser_specific_settings.gecko.update_url "$root/src/manifest.json")
if [ "$update_url" != "https://github.com/$repo/releases/latest/download/updates.json" ]; then
  echo "release.sh: the manifest's update_url $update_url is not in $repo" >&2
  exit 2
fi
mkdir -p "$out"
xpi=$out/zen-tinted-toolbar.xpi
"$root/build.sh" "$xpi"
digest=$(openssl dgst -sha256 -r "$xpi")
jq -n --arg id "$id" --arg version "$version" --arg hash "sha256:${digest%% *}" \
  --arg link "https://github.com/$repo/releases/download/$tag/zen-tinted-toolbar.xpi" \
  '{addons: {($id): {updates: [{version: $version, update_link: $link, update_hash: $hash}]}}}' >"$out/updates.json"
