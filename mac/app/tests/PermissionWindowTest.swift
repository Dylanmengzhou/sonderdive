import AVFoundation
import AppKit

/// Explicit UI test with an injected system snapshot and no real Settings,
/// microphone, input automation, screen capture or permission changes.
@main
enum PermissionWindowTest {
  @MainActor static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    if let icon = NSImage(contentsOfFile: "/Applications/Terra.app/Contents/Resources/Terra.icns") {
      app.applicationIconImage = icon
    }
    Task { @MainActor in
      try await check()
      app.terminate(nil)
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 16) { exit(1) }
    app.run()
  }

  @MainActor static func check() async throws {
    var current = TerraAccess(microphone: .denied, screen: false, accessibility: false)
    var links = [URL]()
    var revoked = 0
    var controller: PermissionController!
    let panel = VoicePanel { name in
      precondition(name == "permissions")
      controller.refresh(requested: true)
    }
    controller = PermissionController(
      read: { current },
      open: {
        links.append($0)
        return true
      }
    ) {
      state, wasReady in
      if wasReady && !state.ready { revoked += 1 }
      panel.setPermissionBlocked(!state.ready)
    }
    panel.showPanel()
    controller.start()
    func buttons(_ view: NSView) -> [NSButton] {
      view.subviews.flatMap { item in
        if let b = item as? NSButton { return [b] }
        return buttons(item)
      }
    }
    precondition(controller.window == nil && panel.permissionBlocked)
    let initial = buttons(panel.contentView!).first { $0.accessibilityLabel() == "打开权限设置" }!
    initial.performClick(nil)
    let window = controller.window!
    precondition(window.isVisible && panel.permissionBlocked)
    let actions = buttons(window.contentView!)
    let later = actions.first { $0.title == "稍后设置" }!
    func preview(_ name: String) async throws {
      guard CommandLine.arguments.contains("--preview") else { return }
      try await Task.sleep(for: .milliseconds(300))
      print(name, window.windowNumber, panel.windowNumber)
      fflush(stdout)
      try await Task.sleep(for: .milliseconds(1350))
    }
    window.appearance = NSAppearance(named: .darkAqua)
    try await preview("dark")
    for permission in TerraPermission.allCases {
      let row = actions.first { $0.accessibilityIdentifier() == permission.rawValue }!
      row.performClick(nil)
    }
    precondition(links == TerraPermission.allCases.map(\.url))
    later.performClick(nil)
    controller.refresh()
    precondition(!window.isVisible && panel.permissionBlocked)
    current = TerraAccess(microphone: .authorized, screen: false, accessibility: true)
    controller.refresh()
    precondition(!window.isVisible && panel.permissionBlocked)
    panel.update(["phase": "listening", "listening": true, "recording": true])
    let lockButton = buttons(panel.contentView!).first { $0.accessibilityLabel() == "打开权限设置" }!
    lockButton.performClick(nil)
    precondition(window.isVisible)
    window.appearance = NSAppearance(named: .aqua)
    try await preview("light")
    window.performClose(nil)
    precondition(!window.isVisible)
    let all = TerraAccess(microphone: .authorized, screen: true, accessibility: true)
    current = all
    controller.refresh()
    precondition(!panel.permissionBlocked && !window.isVisible)
    current = TerraAccess(microphone: .authorized, screen: true, accessibility: false)
    // Let the background monitor discover a revocation without an explicit refresh.
    for _ in 0..<40 where !window.isVisible { try await Task.sleep(for: .milliseconds(100)) }
    precondition(window.isVisible && panel.permissionBlocked && revoked == 1)
    current = all
    controller.refresh()
    precondition(!window.isVisible && !panel.permissionBlocked)
    precondition(buttons(panel.contentView!).contains { $0.accessibilityLabel() == "开始语音" })
    controller.stop()
    panel.orderOut(nil)
    print("PermissionWindowTest passed")
  }
}
