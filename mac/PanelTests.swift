// Run from mac/ with swiftc -swift-version 5 {PanelOrb,ReplyPlacement,ReplyBubbles,ReplyCard,Panel,PanelTests}.swift -o bin/panel-tests && bin/panel-tests
// Exercise a real non-activating panel with synthetic status messages only.
import AppKit
import WebKit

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
    let suite = "terra.panel.tests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let panel = VoicePanel(supportsText: true, defaults: defaults) { events.append($0) }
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
      let menu = panel.options()
      return menu.items.first { $0.identifier?.rawValue == name }!
    }
    func tap(x: CGFloat = 198, y: CGFloat = 30) {
      let down = event(.leftMouseDown, x: x, y: y)
      precondition(surface.hitTest(down.locationInWindow) === surface)
      surface.mouseDown(with: down)
      surface.mouseUp(with: event(.leftMouseUp, x: x, y: y))
    }
    func select(_ name: String) {
      let item = menuItem(name)
      precondition(item.isEnabled && NSApp.sendAction(item.action!, to: item.target, from: item))
    }
    func settle(_ name: String = "") async {
      try? await Task.sleep(for: .milliseconds(360))
      let orb = surface.subviews.first { $0 is PanelOrb }!
      precondition(!orb.isHidden && orb.frame.size == NSSize(width: 58, height: 58))
      let fields = textFields(surface)
      precondition(fields.count == 1 && !fields[0].isEditable && !fields[0].isSelectable)
      precondition(abs(fields[0].convert(fields[0].bounds, to: surface).midY - 79) < 1)
      guard !name.isEmpty, CommandLine.arguments.contains("--preview") else { return }
      print(name, panel.windowNumber)
      fflush(stdout)
      try? await Task.sleep(for: .milliseconds(800))
    }
    panel.showPanel()
    panel.setPermissionBlocked(true)
    update("listening")
    await settle("locked")
    precondition(textFields(surface).first!.stringValue == "待授权")
    tap()
    tap(x: 180, y: 79)
    button(240, 79).performClick(nil)
    select("models")
    select("logs")
    precondition(events == ["permissions", "permissions", "permissions", "models", "logs"])
    events.removeAll()
    surface.mouseDown(with: event(.leftMouseDown))
    panel.setPermissionBlocked(false)
    surface.mouseUp(with: event(.leftMouseUp))
    precondition(events.isEmpty)
    update("ready", live: false)
    await settle("ready")
    @discardableResult func checkMagnification() -> CALayer? {
      let orb = panel.orb
      let lenses = orb.layer?.sublayers?.filter { $0.name == "TerraWaterLens" } ?? []
      guard let lens = lenses.first else {
        precondition(!CommandLine.arguments.contains("--require-lens"), "Missing system lens")
        return nil
      }
      precondition(lenses.count == 1 && orb.alphaValue == 1)
      precondition(lens.position == NSPoint(x: orb.bounds.midX, y: orb.bounds.midY))
      precondition(!lens.isHidden && lens.cornerRadius == lens.bounds.width / 2)
      let filter = lens.filters!.first as! NSObject
      let mask = filter.value(forKey: "inputMaskImage") as! CGImage
      let pixels = NSBitmapImageRep(cgImage: mask)
      let mid = mask.width / 2
      let left = pixels.colorAt(x: mid - 12, y: mid)!
      let right = pixels.colorAt(x: mid + 12, y: mid)!
      let top = pixels.colorAt(x: mid, y: mid - 12)!
      let bottom = pixels.colorAt(x: mid, y: mid + 12)!
      let edge = pixels.colorAt(x: mask.width - 1, y: mid)!
      let amount = filter.value(forKey: "inputAmount") as! NSNumber
      let strength = -amount.doubleValue / lens.bounds.width
      let x = (right.redComponent - left.redComponent) * CGFloat(mask.width) / 24
      let y = (top.greenComponent - bottom.greenComponent) * CGFloat(mask.height) / 24
      for slope in [x, y] {
        precondition((1.86...2.14).contains(1 / (1 - strength * slope)), "Expected 2× central lens")
      }
      precondition(left.blueComponent > 0.95 && edge.blueComponent < 0.12)
      return lens
    }
    func changeSpace() {
      let old = checkMagnification()
      NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.activeSpaceDidChangeNotification, object: nil)
      let current = checkMagnification()
      if let old {
        precondition(current != nil && current !== old && old.superlayer == nil,
          "Space change left a stale backdrop")
      }
    }
    checkMagnification()
    let renderer = panel.orb.subviews.compactMap { $0 as? WKWebView }.first!
    // WebKit's GPU process may start after the panel has finished animating.
    let deadline = ContinuousClock.now + .seconds(5)
    while (try? await renderer.evaluateJavaScript("typeof window.waterState === 'function'")) as? Bool != true {
      precondition(ContinuousClock.now < deadline, "water renderer did not initialize")
      try? await Task.sleep(for: .milliseconds(50))
    }
    let rendered = try? await renderer.evaluateJavaScript("gl.getError() === 0")
    precondition(rendered as? Bool == true, "water shader failed")
    precondition(panel.isVisible && !panel.canBecomeKey && !panel.canBecomeMain)
    precondition(textFields(surface).map(\.stringValue) == ["开始聆听"])
    precondition(menuItem("replay").isEnabled && !menuItem("stop").isEnabled)
    precondition(surface.hitTest(NSPoint(x: 1, y: 1)) == nil)
    precondition(surface.hitTest(event(.leftMouseDown, x: 302, y: 30).locationInWindow) == nil)
    button(156, 79).performClick(nil)
    precondition(events == ["compose"])
    events.removeAll()
    let title = textFields(surface).first!
    precondition(abs(title.convert(title.bounds, to: surface).midX - panel.orb.frame.midX) < 1)
    precondition(!(title.superview is NSVisualEffectView))
    tap()
    tap(x: 180, y: 79)
    button(240, 79).performClick(nil)
    precondition(events == ["toggle", "toggle", "mute"] && panel.muted)
    button(240, 79).performClick(nil)
    precondition(events.last == "unmute" && !panel.muted)
    events.removeAll()
    update("listening")
    await settle("listening")
    checkMagnification()
    func uniform(_ name: String) async -> Any? {
      try? await renderer.evaluateJavaScript("""
        (()=>{const p=gl.getParameter(gl.CURRENT_PROGRAM);
        const v=gl.getUniform(p,gl.getUniformLocation(p,'\(name)'));
        return typeof v==='number'?v:Array.from(v)})()
        """)
    }
    // The live desktop must remain visible through the shader on every frame.
    for _ in 0..<2 {
      changeSpace()
      let before = await uniform("t") as! Double
      try? await Task.sleep(for:.milliseconds(180))
      let after = await uniform("t") as! Double
      precondition(after > before)
      let transmitting = try! await renderer.evaluateJavaScript("""
        (() => {
          gl.drawArrays(gl.TRIANGLES,0,3);
          const rgba=new Uint8Array(32*32*4);
          gl.readPixels(80,80,32,32,gl.RGBA,gl.UNSIGNED_BYTE,rgba);
          let count=0;
          for(let i=3;i<rgba.length;i+=4)if(rgba[i]<26)count++;
          return count;
        })()
        """) as! Int
      precondition(transmitting > 950, "Water obscures the desktop")
    }
    for _ in 0..<8 {
      panel.audioLevel(SIMD3(0.018, 0.006, 0.002))
      try? await Task.sleep(for: .milliseconds(40))
    }
    let response = await uniform("sound") as! [Double]
    precondition(response[0] > 0.25 && response[0] > response[2], "Speech did not reach shader")
    let listening = textFields(surface).first!
    precondition(listening.stringValue == "正在聆听")
    precondition(listening.frame.width >= listening.intrinsicContentSize.width)
    precondition(!menuItem("replay").isEnabled && menuItem("stop").isEnabled)
    button(240, 79).performClick(nil)
    tap()
    tap(x: 180, y: 79)
    precondition(events == ["mute", "stop", "stop"])
    button(240, 79).performClick(nil)
    precondition(events.last == "unmute")
    events.removeAll()
    let sentence = String(repeating: "请打开浏览器", count: 12)
    for i in 0..<40 {
      update("speaking", caption: i.isMultiple(of: 2) ? sentence : "")
      let field = textFields(surface).first!
      let button = field.superview!.subviews.compactMap { $0 as? NSButton }.first!
      precondition(button.frame.minX - field.frame.maxX >= 4)
      precondition(button.frame.maxX <= field.superview!.bounds.width)
      if i % 2 != 0 { precondition(field.frame.width >= field.intrinsicContentSize.width) }
    }
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      panel.reply.present("测试报告", layout: nil, avoiding: panel.frame, snapshot: { nil }) {
        _, _, _, _ in continuation.resume()
      }
    }
    update("speaking", caption: sentence)
    precondition(panel.reply.isVisible)
    await settle()
    let line = textFields(surface).first!
    precondition(line.stringValue == sentence && line.lineBreakMode == .byTruncatingHead)
    precondition(!line.isEditable && !line.isSelectable && line.frame.width < surface.bounds.width)
    tap()
    update("working", caption: "打开浏览器")
    precondition(panel.reply.isVisible)
    await settle("working")
    precondition(textFields(surface).first!.stringValue == "打开浏览器")
    precondition(surface.toolTip?.contains("录音和录屏") == true)
    precondition(events == ["stop"])
    surface.mouseMoved(with: event(.mouseMoved))
    surface.mouseMoved(with: event(.mouseMoved, x: 177, y: 12))
    button(177, 12).performClick(nil)
    precondition(!panel.isVisible && events.count == 1)
    panel.toggleFromDock()
    precondition(panel.isVisible)
    panel.toggleFromDock()
    precondition(!panel.isVisible)
    panel.toggleFromDock()
    precondition(panel.isVisible && events == ["stop"])
    select("replies")
    precondition(panel.reply.isVisible)
    update("saving", live: false)
    tap()
    precondition(events == ["stop"])
    precondition(!menuItem("toggle").isEnabled && !menuItem("replay").isEnabled)
    surface.mouseDown(with: event(.leftMouseDown))
    update("paused", live: false)
    surface.mouseUp(with: event(.leftMouseUp))
    precondition(events == ["stop"])
    precondition(panel.reply.isVisible)
    await settle("paused")
    changeSpace()
    let frozen = await uniform("t") as! Double
    panel.audioLevel(SIMD3(repeating: 0.2))
    try? await Task.sleep(for: .milliseconds(220))
    let afterPause = await uniform("t") as! Double
    let silence = await uniform("sound") as! [Double]
    precondition(afterPause == frozen && silence == [0,0,0])
    let alpha = try? await renderer.evaluateJavaScript("""
      (() => {
        gl.drawArrays(gl.TRIANGLES,0,3);
        const pixel = new Uint8Array(4);
        gl.readPixels(96,96,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
        return pixel[3];
      })()
      """)
    precondition((0...10).contains(alpha as? Int ?? -1), "resting sphere needs a clear centre")
    let menu = panel.options()
    let size = menu.size
    precondition(menu.items.first?.title.contains("已记住") == true)
    precondition(menu.items.last?.title == "退出 Terra")
    for visible in [
      NSRect(x: 0, y: 64, width: 1728, height: 1020),
      NSRect(x: -1440, y: -218, width: 1440, height: 800),
      NSRect(x: 300, y: 1100, width: 1200, height: 710),
    ] {
      for x in [visible.minX + 30, visible.midX, visible.maxX - 30] {
        for y in [visible.maxY + 1, visible.maxY - 81, visible.minY + 12] {
          let anchor = NSRect(x: x - 44, y: y, width: 88, height: 28)
          let point = VoicePanel.menuOrigin(beside: anchor, size: size, visible: visible)
          let rect = NSRect(x: point.x, y: point.y - size.height, width: size.width, height: size.height)
          precondition(visible.contains(rect) && !anchor.intersects(rect))
        }
      }
    }
    tap()
    precondition(events == ["stop", "toggle"])
    precondition(menuItem("toggle").title == "继续语音")
    precondition(menuItem("replay").isEnabled && panel.isVisible && !panel.isKeyWindow)
    update("notice", "授权失败", live: false)
    precondition(textFields(surface).contains { $0.stringValue == "授权失败" })
    for action in ["models", "logs", "replay", "reset", "quit"] { select(action) }
    precondition(events == ["stop", "toggle", "models", "logs", "replay", "reset", "quit"])
    precondition(!panel.reply.hasHistory && !menuItem("replies").isEnabled)
    let beforeDrag = events
    let visible = panel.screen!.visibleFrame
    func drag(to target: NSPoint, byLabel: Bool = false) {
      let from = panel.orbCenter
      let label = textFields(surface).first!
      let handle = byLabel ? label.convert(label.bounds, to: surface) : panel.orb.frame
      let down = event(.leftMouseDown, x: handle.midX, y: handle.midY)
      precondition(surface.hitTest(down.locationInWindow) === surface)
      let start = panel.convertPoint(toScreen: down.locationInWindow)
      surface.mouseDown(with: down)
      func step(_ type: NSEvent.EventType, _ fraction: CGFloat) -> NSEvent {
        let point = NSPoint(x: start.x + fraction * (target.x - from.x),
                            y: start.y + fraction * (target.y - from.y))
        let local = panel.convertPoint(fromScreen: point)
        return event(type, x: local.x, y: surface.bounds.height - local.y)
      }
      surface.mouseDragged(with: step(.leftMouseDragged, 0.5))
      surface.mouseDragged(with: step(.leftMouseDragged, 1))
      surface.mouseUp(with: step(.leftMouseUp, 1))
      precondition(events == beforeDrag && !panel.isKeyWindow)
    }
    let middle = NSPoint(x: round(visible.midX - 79), y: round(visible.midY + 54))
    drag(to: middle)
    precondition(panel.orbCenter == middle)
    update("working", caption: sentence)
    precondition(panel.orbCenter == middle)
    panel.toggleFromDock()
    panel.toggleFromDock()
    changeSpace()
    precondition(panel.orbCenter == middle)
    precondition(panel.makeRoom(at: middle) && !panel.frame.contains(middle))
    update("result", live: false)
    precondition(panel.orbCenter == middle)
    update("working")
    precondition(panel.makeRoom(at: middle))
    let low = NSPoint(x: round(visible.midX + 85), y: visible.minY + 120)
    drag(to: low, byLabel: true)
    update("paused", live: false)
    precondition(panel.orbCenter == low)
    for edge in [visible.minX + 1, visible.maxX - 1] {
      drag(to: NSPoint(x: edge, y: visible.minY + 1))
      let center = panel.orbCenter
      precondition(abs(center.x - edge) <= 32 && panel.frame.minY == visible.minY)
      update("working", caption: sentence)
      let controls = textFields(surface).first!.superview!
      precondition(visible.contains(panel.frame) && surface.bounds.contains(controls.frame))
      precondition(panel.orbCenter == center)
      for button in controls.subviews.compactMap({ $0 as? NSButton }) {
        let rect = button.convert(button.bounds, to: surface)
        precondition(surface.hitTest(event(.leftMouseDown, x: rect.midX, y: rect.midY).locationInWindow) === button)
      }
      update("paused", live: false)
      precondition(panel.orbCenter == center)
    }
    let saved = panel.orbCenter
    NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: NSApp)
    precondition(panel.orbCenter == saved && panel.makeRoom(at: saved))
    let reopened = VoicePanel(defaults: defaults) { _ in preconditionFailure() }
    precondition(reopened.orbCenter == saved, "Automatic avoidance overwrote the user's placement")
    reopened.orderOut(nil)
    for bounds in [NSRect(x: -1440, y: -218, width: 1440, height: 800),
                   NSRect(x: 300, y: 1100, width: 1200, height: 710)] {
      let chosen = NSPoint(x: bounds.minX + 57, y: bounds.midY + 18)
      let location = PanelPosition(center: chosen, in: bounds)
      let layout = location.layout(in: bounds)
      precondition(layout.origin.x + layout.orbX == chosen.x && layout.origin.y + 68 == chosen.y)
      let fallback = location.layout(in: visible)
      precondition(visible.contains(NSRect(origin: fallback.origin, size: PanelPosition.size)))
    }
    panel.orderOut(nil)
    print("Panel passed: orb, controls, free drag, edges, screen changes, avoidance and restoration")
  }
}
