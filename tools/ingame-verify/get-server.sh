#!/usr/bin/env bash
# Downloads the free headless server of Factorio from factorio.com into tools/ingame-verify/.server, where the stand finds it.
# It runs the same simulation as the full game and has the data of Space Age. Linux on x86-64 only.
#
#   npm run verify:get-server [-- <version>]
set -euo pipefail

version=${1:-2.1.28}
folder=$(cd "$(dirname "$0")" && pwd)/.server
if [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then
  echo "The headless server exists for Linux on x86-64. Here the stand needs the full game: see README.md." >&2
  exit 1
fi
if [ -x "$folder/factorio/bin/x64/factorio" ] && "$folder/factorio/bin/x64/factorio" --version | grep -q "^Version: $version "; then
  echo "Factorio $version is already in $folder"
  exit 0
fi

mkdir -p "$folder"
archive=$folder/factorio-headless.tar.xz
trap 'rm -f "$archive"' EXIT
expected=$(curl -fsSL --retry 3 https://www.factorio.com/download/sha256sums/ | awk -v file="factorio-headless_linux_$version.tar.xz" '$2 == file { print $1 }')
if [ -z "$expected" ]; then
  echo "factorio.com lists no headless server $version" >&2
  exit 1
fi
curl -fSL --retry 3 --no-progress-meter -o "$archive" "https://www.factorio.com/get-download/$version/headless/linux64"
echo "$expected  $archive" | sha256sum --check --quiet
rm -rf "$folder/factorio"
tar -xJf "$archive" -C "$folder"
"$folder/factorio/bin/x64/factorio" --version | head -1
