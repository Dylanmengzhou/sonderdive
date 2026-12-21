#!/bin/bash
# Stage an offline or online native bundle. Both use the same worker binaries.
set -euo pipefail
parent="$(cd "${1:-/Applications}" && pwd -P)"
cd "$(dirname "$0")/.."
destination="$parent/Terra.app"
export PATH="$HOME/.cargo/bin:$PATH"
check_destination() {
  if [[ -e "$destination" || -L "$destination" ]]; then
    if [[ -L "$destination" || ! -d "$destination" ||
          "$(plutil -extract CFBundleIdentifier raw "$destination/Contents/Info.plist")" != local.terra.desktop ]]; then
      echo "目标已有其他文件，请另选安装目录。 $destination" >&2
      exit 1
    fi
    if pgrep -x Terra >/dev/null; then
      echo "请先退出 Terra 再更新应用。" >&2
      exit 1
    fi
  fi
}
check_destination
bash mac/signing.sh check
work="$(mktemp -d "$parent/.terra-build.XXXXXX")"
trap 'rm -rf "$work"' EXIT
app="$work/Terra.app"
contents="$app/Contents"
mkdir -p "$contents"/{MacOS,Resources,Helpers,Frameworks}
case "${2:-offline}" in
  online) touch "$contents/Resources/TerraOnline" ;;
  offline) ;;
  *) echo '请选择 online 或 offline' >&2; exit 2 ;;
esac
swiftc -swift-version 5 -parse-as-library mac/app/ControlStream.swift \
  mac/app/tests/ControlStreamTest.swift -o "$work/test-control-stream"
"$work/test-control-stream"
swiftc -swift-version 5 -parse-as-library mac/app/FocusRecovery.swift \
  mac/app/tests/FocusRecoveryTest.swift -o "$work/test-focus"
"$work/test-focus"
swiftc -swift-version 5 -parse-as-library mac/ReplyPlacement.swift \
  mac/app/tests/ReplyPlacementTest.swift -o "$work/test-reply-placement"
"$work/test-reply-placement"
swiftc -swift-version 5 -parse-as-library mac/{Permissions,PermissionWindow}.swift \
  mac/app/tests/PermissionGateTest.swift -o "$work/test-permissions"
"$work/test-permissions"
swiftc -swift-version 5 -parse-as-library mac/ModelSettings.swift mac/app/SettingsCommand.swift \
  mac/app/tests/ModelSettingsTest.swift -o "$work/test-model-settings"
"$work/test-model-settings"
swiftc -swift-version 5 -parse-as-library mac/ScreenText.swift \
  mac/app/tests/ScreenTextTest.swift -o "$work/test-screen-text"
"$work/test-screen-text"
swiftc -swift-version 5 -parse-as-library mac/Mic.swift \
  mac/app/tests/MicStreamTest.swift -o "$work/test-mic-stream"
"$work/test-mic-stream"
plutil -lint mac/app/Info.plist
cp mac/app/Info.plist "$contents/Info.plist"
swift mac/app/Icon.swift mac/app/Terra.png "$work/Terra.iconset"
install -m 644 "$work/TerraExpanded.png" mac/app/TerraOrb.png "$contents/Resources/"
iconutil -c icns "$work/Terra.iconset" -o "$contents/Resources/Terra.icns"

cargo build --locked --release --manifest-path backend/Cargo.toml --target-dir backend/target
install -m 755 backend/target/release/terra-backend "$contents/Helpers/terra-backend"
cargo build --locked --release --manifest-path src-tauri/Cargo.toml --target-dir src-tauri/target
install -m 755 src-tauri/target/release/terra-desktop "$contents/MacOS/Terra"
install -m 755 src-tauri/target/release/libTerraPlatform.dylib "$contents/Frameworks/"
bash mac/package-speech.sh "$contents"
bash mac/package-omni.sh "$contents"
bash mac/signing.sh sign "$app"
/usr/bin/python3 -B - "$contents" <<'PY'
from pathlib import Path
from subprocess import run, DEVNULL
import json, sys
contents = Path(sys.argv[1])
helper = contents / "Helpers/terra-speech"
online = (contents / "Resources/TerraOnline").is_file()
# Check imports from an unrelated working directory with no external Python.
args = ["--check-runtime"] if online else ["--clock", "--fast-clock", "--no-preview"]
p = run([helper, *args], env={"PATH": "/usr/bin:/bin"}, cwd="/",
        stdin=DEVNULL, stdout=-1, timeout=90, check=True)
if json.loads(p.stdout)["event"] != ("runtime_ready" if online else "ready"):
    raise SystemExit("语音识别运行环境未就绪")
PY

# Swap a verified build into place on the same volume. On failure the
# previous app remains untouched. User data always lives outside the bundle.
check_destination
swift - "$app" "$destination" <<'SWIFT'
import Darwin
let from = CommandLine.arguments[1], to = CommandLine.arguments[2]
let mode = access(to, F_OK) == 0 ? RENAME_SWAP : RENAME_EXCL
guard renamex_np(from, to, UInt32(mode)) == 0 else {
  perror("安装 Terra 失败")
  exit(1)
}
SWIFT
echo "已安装 $destination"
