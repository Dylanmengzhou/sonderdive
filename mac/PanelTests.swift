// Run from mac/ with swiftc -swift-version 5 Panel{Orb,,Tests}.swift -o bin/panel-tests && bin/panel-tests
// Exercise a real non-activating panel with synthetic status messages only.
import AppKit

@main @MainActor
enum PanelTests {
  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    Task { @MainActor in
      await checkPanel()
      app.terminate(nil)
    }
    app.run()
  }

  private static func checkPanel() async {
    var events = [String]()
    let panel = VoicePanel { events.append($0) }
    let surface = panel.contentView!
    func update(_ phase: String, _ text: String = "", live: Bool = true, caption: String = "") {
      panel.update([
        "phase": phase, "text": text, "turns": 2, "listening": live,
        "recording": live || phase == "saving", "caption": caption,
      ])
    }
    func event(_ type: NSEvent.EventType, x: CGFloat = 198, y: CGFloat = 30) -> NSEvent {
      NSEvent.mouseEvent(
        with: type, location: NSPoint(x: x, y: surface.bounds.height - y), modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
    }
    func button(_ x: CGFloat, _ y: CGFloat) -> NSButton {
      let p = event(.leftMouseDown, x: x, y: y).locationInWindow
      guard let button = surface.hitTest(p) as? NSButton else {
        fatalError("Missing panel control at \(x), \(y)")
      }
      return button
    }
    func textFields(_ view: NSView) -> [NSTextField] {
      if view.isHidden { return [] }
      if let field = view as? NSTextField { return [field] }
      return view.subviews.flatMap(textFields)
    }
    func menuItem(_ name: String) -> NSMenuItem {
      let menu = surface.menu(for: event(.rightMouseDown))!
      return menu.items.first { $0.identifier?.rawValue == name }!
    }
    func settle() async { try? await Task.sleep(nanoseconds: 360_000_000) }
    panel.showPanel()
    update("ready", live: false)
    await settle()
    precondition(panel.isVisible && !panel.canBecomeKey && !panel.canBecomeMain)
    precondition(textFields(surface).map(\.stringValue) == ["Terra"])
    precondition(menuItem("replay").isEnabled && !menuItem("stop").isEnabled)
    precondition(surface.hitTest(NSPoint(x: 1, y: 1)) == nil)
    button(302, 30).performClick(nil)
    precondition(events == ["toggle"])
    update("listening")
    await settle()
    let listening = textFields(surface).first!
    precondition(listening.stringValue == "正在聆听")
    precondition(listening.frame.width >= listening.intrinsicContentSize.width)
    precondition(!menuItem("replay").isEnabled && menuItem("stop").isEnabled)
    button(228, 67).performClick(nil)
    precondition(events == ["toggle", "stop"])
    let sentence = String(repeating: "请打开浏览器", count: 12)
    update("speaking", caption: sentence)
    await settle()
    let line = textFields(surface).first!
    precondition(line.stringValue == sentence && line.lineBreakMode == .byTruncatingHead)
    precondition(!line.isEditable && !line.isSelectable && line.frame.width < surface.bounds.width)
    surface.mouseDown(with: event(.leftMouseDown))
    surface.mouseUp(with: event(.leftMouseUp))
    update("working", caption: "打开浏览器")
    await settle()
    precondition(textFields(surface).count == 2)
    precondition(textFields(surface).contains { $0.stringValue.contains("录音录屏") })
    button(272, 30).performClick(nil)
    precondition(events == ["toggle", "stop", "toggle"])
    surface.mouseMoved(with: event(.mouseMoved))
    button(73, 13).performClick(nil)
    precondition(!panel.isVisible && events.count == 3)
    panel.showPanel()
    update("saving", live: false)
    precondition(!menuItem("toggle").isEnabled && !menuItem("replay").isEnabled)
    update("paused", live: false)
    await settle()
    precondition(menuItem("toggle").title == "继续语音")
    precondition(menuItem("replay").isEnabled && panel.isVisible && !panel.isKeyWindow)
    update("notice", "授权失败", live: false)
    precondition(textFields(surface).contains { $0.stringValue == "授权失败" })
    for action in ["replay", "reset", "quit"] {
      let item = menuItem(action)
      precondition(NSApp.sendAction(item.action!, to: item.target, from: item))
    }
    precondition(events == ["toggle", "stop", "toggle", "replay", "reset", "quit"])
    panel.orderOut(nil)
    print("Panel passed: voice states, events, menu, hover, minimize, restore, non-activation")
  }
}
