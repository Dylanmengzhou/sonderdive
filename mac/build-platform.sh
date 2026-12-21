#!/bin/bash
# Build the in-process macOS adapter. The Tauri executable provides the event loop.
set -euo pipefail
cd "$(dirname "$0")/.."
swiftc -swift-version 5 -parse-as-library -O -D TERRA_APP -module-name TerraPlatform \
  -emit-library -Xlinker -install_name -Xlinker @rpath/libTerraPlatform.dylib \
  mac/{Desktop,Computer,Mic,Recorder,ScreenFeed,Video,PanelOrb,ReplyPlacement,ReplyBubbles,ReplyCard,Permissions,ModelSettings,ScreenText,Panel,app/ControlStream,app/AppHost,app/FocusRecovery,app/SettingsCommand,app/TauriHost,app/TextComposer,Runtime}.swift \
  -o "$1"
