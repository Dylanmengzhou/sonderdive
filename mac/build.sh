#!/bin/bash
# Legacy headless bridge for the Rust and browser fixtures only.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
cp app/PermissionArt.png bin/PermissionArt.png
# The standalone 27 SDK omits the SwiftUI macros used by the old fixture.
if [[ -z "${SDKROOT:-}" && -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk ]]; then
  export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
swiftc -swift-version 5 -O Desktop.swift Computer.swift Mic.swift Recorder.swift ScreenFeed.swift Video.swift PanelOrb.swift ReplyPlacement.swift ReplyBubbles.swift ReplyCard.swift Permissions.swift PermissionWindow.swift ModelSettings.swift ModelWindow.swift ScreenText.swift Panel.swift Runtime.swift main.swift -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist -o bin/terra
