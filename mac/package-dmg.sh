#!/bin/bash
# Apple Silicon test installer. Build from an empty directory. Do not
# copy an installed app, defaults, Keychain data or the development tree.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=online
format=dmg
if [[ "${1:-}" == --pkg ]]; then format=pkg; shift; fi
case "${1:-}" in
  --online) shift ;;
  --offline) mode=offline; shift ;;
  -*) echo '用法：bash mac/package-dmg.sh [--pkg] [--online|--offline] [输出目录]' >&2; exit 2 ;;
esac
out="${1:-dist}"
mkdir -p "$out"
out="$(cd "$out" && pwd -P)"
work="$(mktemp -d "$out/.terra-installer.XXXXXX")"
trap 'rm -rf "$work"' EXIT
mkdir "$work/root"
bash mac/package-app.sh "$work/root" "$mode"
app="$work/root/Terra.app"
if [[ "$mode" == online ]]; then
  test -f "$app/Contents/Resources/TerraOnline"
  test ! -e "$app/Contents/Resources/voice/model"
  test ! -e "$app/Contents/Resources/minicpm/model"
fi
version="$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")"
pkgbuild --analyze --root "$work/root" "$work/components.plist"
# Never update a copy sitting in a different folder, such as a backup.
plutil -replace 0.BundleIsRelocatable -bool false "$work/components.plist"
pkgbuild --root "$work/root" --component-plist "$work/components.plist" \
  --identifier local.terra.desktop.pkg --version "$version" --install-location /Applications \
  --ownership recommended --min-os-version 26.0 --compression latest --large-payload \
  "$work/TerraCore.pkg"
bash mac/installer/image.sh "$work" "$out" "$version" "$mode" "$format"
