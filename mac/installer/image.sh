#!/bin/bash
# Wrap an already built TerraCore.pkg in the macOS Installer workflow.
set -euo pipefail
work="${1:?component package directory}"
out="${2:?output directory}"
version="${3:?app version}"
volume="安装 Terra"
name="Terra-${version}-macOS-arm64.dmg"
mkdir "$work/resources" "$work/image"
cp mac/installer/Conclusion.html "$work/resources/"
if [[ "${4:-offline}" == online ]]; then
  volume="安装 Terra（在线版）"
  name="Terra-${version}-online-macOS-arm64.dmg"
  cp mac/installer/Online.html "$work/resources/Welcome.html"
else
  cp mac/installer/Welcome.html "$work/resources/"
fi
productbuild --distribution mac/installer/Distribution.xml --resources "$work/resources" \
  --package-path "$work" "$work/image/安装 Terra.pkg"
if [[ "${5:-dmg}" == pkg ]]; then
  name="${name%.dmg}.pkg"
  pkgutil --expand-full "$work/image/安装 Terra.pkg" "$work/expanded"
  bash mac/installer/verify.sh "$work/expanded"
  mv "$work/image/安装 Terra.pkg" "$out/$name"
  (cd "$out" && shasum -a 256 "$name" > "$name.sha256")
  echo "已生成本机测试安装包 $out/$name"
  echo "未使用 Developer ID 签名，未公证。"
  exit 0
fi
# The main model is over 4 GiB. Keep the already compressed Installer payload
# intact. Only the package appears in Finder, with no Applications alias.
hdiutil create -volname "$volume" -fs HFS+ -format UDZO -imagekey zlib-level=1 \
  -srcfolder "$work/image" "$work/$name"
hdiutil verify "$work/$name"
mv "$work/$name" "$out/$name"
(cd "$out" && shasum -a 256 "$name" > "$name.sha256")
echo "已生成本机测试安装镜像 $out/$name"
echo "未使用 Developer ID 签名，未公证。"
