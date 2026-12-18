#!/bin/bash
# Build host only. Never generate a new identity as a side effect of packaging.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
dir="$HOME/Library/Application Support/TerraSigning"
cert="$dir/certificate.pem"
key="$dir/private.pem"
tool="$dir/rcodesign"
die() { echo "$*" >&2; exit 1; }

initialize() (
  umask 077
  mkdir -p "$(dirname "$dir")"
  [[ ! -e "$dir" ]] || die "已存在 Terra 签名目录，拒绝替换。"
  work=$(mktemp -d "$dir.XXXXXXXX")
  trap 'rm -rf "$work"' EXIT
  cd "$work"
  # Pin the Apple Silicon build tool. It is never shipped in Terra.app.
  name=apple-codesign-0.29.0-aarch64-apple-darwin
  curl -fsSL --proto '=https' --proto-redir '=https' \
    "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/$name.tar.gz" -o tool.tar.gz
  echo 'd1a532150adaf90048260d76359261aa716abafc45c53c5dc18845029184334a  tool.tar.gz' | shasum -a 256 -c -
  tar -xzf tool.tar.gz "$name/rcodesign"
  cat >openssl.cnf <<'CONF'
[req]
distinguished_name=dn
prompt=no
x509_extensions=ext
[dn]
CN=Terra Local Code Signing
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
CONF
  openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 3650 -config openssl.cnf \
    -keyout rsa.pem -out certificate.pem
  openssl pkcs8 -topk8 -nocrypt -in rsa.pem -out private.pem
  shasum -a 256 certificate.pem >identity.sha256
  mkdir "$dir"
  mv "$name/rcodesign" private.pem certificate.pem identity.sha256 "$dir/"
)

case "${1:-}" in
  init) initialize ;;
  check|sign|verify) ;;
  *) die "用法：bash mac/signing.sh init|check|sign|verify [Terra.app]" ;;
esac
[[ -f "$dir/identity.sha256" ]] || die "缺少 Terra 签名身份，请恢复 ${dir}。仅全新构建环境可运行 bash mac/signing.sh init。"
(cd "$dir" && shasum -a 256 -c --status identity.sha256) || die "Terra 签名证书已改变，停止打包。"
openssl x509 -in "$cert" -checkend 0 -noout || die "Terra 签名证书已过期。"
if [[ "$1" != verify ]]; then
  [[ -x "$tool" && -f "$key" && ! -L "$key" && -O "$key" &&
     "$(stat -f %Lp "$dir")" == 700 && "$(stat -f %Lp "$key")" == 600 ]] || die "请检查 Terra 签名工具、私钥和文件权限。"
  [[ "$(shasum -a 256 "$tool" | cut -d' ' -f1)" == 6c4623db45f1d89af439a2ce42fd65798ef56aaaa3e4ced48879be05f750aacb ]] || die "签名工具校验失败。"
  [[ "$(openssl pkey -in "$key" -pubout)" == "$(openssl x509 -in "$cert" -noout -pubkey)" ]] || die "Terra 私钥与证书不匹配。"
fi
if [[ "$1" == init || "$1" == check ]]; then exit 0; fi

app="${2:?missing Terra.app}"
if [[ "$1" == sign ]]; then
  # Sign all nested Mach-O files before sealing the main bundle.
  "$tool" -C /dev/null sign --timestamp-url none --pem-file "$cert" --pem-file "$key" "$app"
fi
# macOS encodes certificate references in designated requirements as SHA-1.
fingerprint=$(openssl x509 -in "$cert" -noout -fingerprint -sha1 | cut -d= -f2 | tr -d : | tr A-F a-f)
requirement="identifier \"local.terra.desktop\" and certificate root = H\"$fingerprint\""
actual=$(codesign -d -r- "$app" 2>&1 | sed -n 's/^designated => //p')
[[ "$actual" == "$requirement" ]] || die "Terra 签名身份不一致，停止打包。"
codesign --verify --strict --deep --verbose=1 -R="$requirement" "$app"
for part in "$app"/Contents/Helpers/terra-* "$app"/Contents/Frameworks/*.dylib; do
  codesign --verify --strict -R="certificate leaf = H\"$fingerprint\"" "$part"
done
