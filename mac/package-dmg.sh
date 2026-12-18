#!/bin/bash
# Apple Silicon test installer. Build from an empty directory. Do not
# copy an installed app, defaults, Keychain data or the development tree.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=online
case "${1:-}" in
  --online) shift ;;
  --offline) mode=offline; shift ;;
  -*) echo '用法：bash mac/package-dmg.sh [--online|--offline] [输出目录]' >&2; exit 2 ;;
esac
out="${1:-dist}"
mkdir -p "$out"
out="$(cd "$out" && pwd -P)"
work="$(mktemp -d "$out/.terra-installer.XXXXXX")"
trap 'if ! mount | grep -Fq " on $work/mount ("; then rm -rf "$work"; fi' EXIT
mkdir "$work/root"
bash mac/package-app.sh "$work/root" "$mode"
app="$work/root/Terra.app"
if [[ "$mode" == online ]]; then
  test -f "$app/Contents/Resources/TerraOnline"
  test ! -e "$app/Contents/Resources/voice/model"
  test ! -e "$app/Contents/Resources/minicpm/model"
fi
version="$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")"
bash mac/installer/image.sh "$work" "$out" "$version" "$mode"
