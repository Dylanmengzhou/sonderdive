#!/bin/bash
# Finder drag-install image. Never mount over an existing application directory.
set -euo pipefail
work="${1:?staging directory}"
out="${2:?output directory}"
version="${3:?app version}"
name="Terra-$version-macOS-arm64.dmg"
if [[ "$4" == online ]]; then name="Terra-$version-online-macOS-arm64.dmg"; fi
root="$work/root"
volume="$work/mount"
mkdir "$volume"
ln -s /Applications "$root/Applications"
# Build-only dependencies for Finder metadata, isolated from the application.
/usr/bin/python3 -m pip install -q --disable-pip-version-check --target "$work/layout" \
  ds-store==1.3.1 mac-alias==2.2.2
hdiutil create -volname "Terra → Applications" -fs HFS+ -format UDRW -srcfolder "$root" "$work/stage.dmg"
hdiutil attach -nobrowse -noautoopen -mountpoint "$volume" "$work/stage.dmg"
trap 'hdiutil detach "$volume"' EXIT
PYTHONPATH="$work/layout" /usr/bin/python3 -B mac/installer/layout.py "$volume"
hdiutil detach "$volume"
trap - EXIT
hdiutil convert "$work/stage.dmg" -format UDZO -imagekey zlib-level=6 -o "$work/$name"
hdiutil verify "$work/$name"
mkdir -p "$volume"
hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$volume" "$work/$name"
trap 'hdiutil detach "$volume"' EXIT
bash mac/installer/verify.sh "$volume"
hdiutil detach "$volume"
trap - EXIT
mv "$work/$name" "$out/$name"
(cd "$out" && shasum -a 256 "$name" > "$name.sha256")
echo "已生成拖放安装镜像 $out/$name"
echo "未使用 Developer ID 签名，未公证。"
