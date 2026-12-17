#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc
export CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc CXX_x86_64_pc_windows_gnu=x86_64-w64-mingw32-g++
export WINDRES=x86_64-w64-mingw32-windres
work="${TERRA_WINDOWS_BUILD:-$PWD/src-tauri/target/windows-build}"
mkdir -p "$work" dist
work="$(cd "$work" && pwd -P)"
if [[ ! -x "$work/build-tools/bin/cmake" || ! -x "$work/build-tools/bin/ninja" ]]; then
  python3.12 -m pip install --disable-pip-version-check --only-binary=:all: --target "$work/build-tools" \
    'cmake==3.31.10' 'ninja==1.13.2'
fi
export PATH="$work/build-tools/bin:$PATH"
export PYTHONPATH="$work/build-tools"
version="$(node -p "require('./src-tauri/tauri.windows.conf.json').version")"
name="Terra-$version-online-Windows-x64-Setup.exe"
cargo build --release --locked --target x86_64-pc-windows-gnu --manifest-path src-tauri/Cargo.toml
bash win/build-omni.sh "$work/omni"
stage="$(mktemp -d "$work/stage.XXXXXX")"
trap 'rm -r "$stage"' EXIT
python3.12 -B win/stage.py "$work" "$stage"
makensis -V2 "-DSTAGE=$stage" "-DWEBVIEW=$work/webview.exe" "-DICONPATH=$PWD/src-tauri/icons/icon.ico" \
  "-DTARGET=$work/$name" "-DVERSION=$version" win/installer.nsi
7zz t "$work/$name" >/dev/null
mv "$work/$name" "dist/$name"
(cd dist && shasum -a 256 "$name" > "$name.sha256")
echo "已生成 Windows x64 测试安装包 $PWD/dist/$name"
