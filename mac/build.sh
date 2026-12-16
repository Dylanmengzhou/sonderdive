#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
cp app/PermissionArt.png bin/PermissionArt.png
swiftc -swift-version 5 -O Desktop.swift Computer.swift Mic.swift Recorder.swift ScreenFeed.swift Video.swift PanelOrb.swift ReplyPlacement.swift ReplyCard.swift Permissions.swift PermissionWindow.swift ModelSettings.swift ModelWindow.swift ScreenText.swift Panel.swift main.swift -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist -o bin/terra
