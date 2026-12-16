#!/bin/bash
# Launch from Finder or a shell without a Node.js installation.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
app=backend/target/release/terra-backend
for input in mac/{Desktop,Computer,Mic,Recorder,ScreenFeed,Video,PanelOrb,ReplyPlacement,ReplyCard,Permissions,PermissionWindow,ModelSettings,ModelWindow,ScreenText,Panel,main}.swift mac/{Info.plist,build.sh,app/PermissionArt.png}; do
  if [[ ! -x mac/bin/terra || "$input" -nt mac/bin/terra ]]; then
    bash mac/build.sh
    break
  fi
done
if [[ ! -x "$app" || -n "$(find backend/src backend/Cargo.{toml,lock} mac/replay.html -newer "$app" -print -quit)" ]]; then
  cargo build --locked --release --manifest-path backend/Cargo.toml --target-dir backend/target
fi
exec "$app"
