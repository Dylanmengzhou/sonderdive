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
    let panel = VoicePanel(supportsText: true) { events.append($0) }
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
    func checkMagnification() {
      let orb = panel.orb
      guard let lens = orb.layer?.sublayers?.first(where: { $0.name == "TerraWaterLens" }) else {
        precondition(!CommandLine.arguments.contains("--require-lens"), "Missing system lens")
        return
      }
      precondition(lens.position == NSPoint(x: orb.bounds.midX, y: orb.bounds.midY))
      precondition(!lens.isHidden && lens.cornerRadius == lens.bounds.width / 2)
      let filter = lens.filters!.first as! NSObject
      let mask = filter.value(forKey: "inputMaskImage") as! CGImage
      let pixels = NSBitmapImageRep(cgImage: mask)
      let mid = mask.width / 2
      let left = pixels.colorAt(x: mid - 12, y: mid)!
      let right = pixels.colorAt(x: mid + 12, y: mid)!
      let edge = pixels.colorAt(x: mask.width - 1, y: mid)!
      let amount = filter.value(forKey: "inputAmount") as! NSNumber
      precondition(amount.doubleValue < 0 && left.redComponent < 0.5 && right.redComponent > 0.5)
      precondition(left.blueComponent > 0.95 && edge.blueComponent < 0.12)
    }
    checkMagnification()
    let renderer = panel.orb.subviews.compactMap { $0 as? WKWebView }.first!
    let rendered = try? await renderer.evaluateJavaScript("typeof window.waterState === 'function' && gl.getError() === 0")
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
      NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.activeSpaceDidChangeNotification, object: nil)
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
          for(let i=3;i<rgba.length;i+=4)if(rgba[i]>0 && rgba[i]<128)count++;
          return count;
        })()
        """) as! Int
      precondition(transmitting > 750, "Water obscures the desktop")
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
    checkMagnification()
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
    precondition((48...85).contains(alpha as? Int ?? -1), "resting sphere needs contrast and transmission")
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
    panel.orderOut(nil)
    print("Panel passed: orb and status in all states, voice actions, permissions, menus, collapse and restore")
  }
}
