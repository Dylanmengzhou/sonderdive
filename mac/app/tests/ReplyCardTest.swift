import AppKit

// Run explicitly on a Mac. No screen capture, microphone or cloud calls.
@main @MainActor
enum ReplyCardTest {
  static let preview = CommandLine.arguments.contains("--preview")

  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    Task { @MainActor in
      do { try await check() } catch { fatalError(String(describing: error)) }
      app.terminate(nil)
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 30) { exit(1) }
    app.run()
  }

  static func inspect(_ card: ReplyCard, _ name: String) async throws {
    guard preview else { return }
    print("\(name) \(card.windowNumber) frame \(card.frame)")
    fflush(stdout)
    try await Task.sleep(for: .seconds(card.bubbles.duration + 0.8))
  }

  static func check() async throws {
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let display = NSScreen.main!
    let id = display.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as! UInt32
    let raster = CGContext(
      data: nil, width: 1440, height: 900, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let scene = ReplySnapshot(displayID: id, token: "desktop", image: raster.makeImage()!)
    var layout: [String: Any] = [
      "displayID": id, "token": "desktop", "width": 1440, "height": 900,
      "focus": [240, 160, 120, 80], "origin": [840, 320], "policy": "replace",
      "style": ["background": "#FFFFFF", "foreground": "#000000", "font": "system", "size": 18],
    ]
    let other = CGRect(x: -2880, y: 230, width: 2880, height: 1800)
    precondition(scene.focus(layout, in: other) == CGRect(x: -2400, y: 1550, width: 240, height: 160))
    precondition(scene.preferred(layout, in: other) == CGPoint(x: -1200, y: 1390))
    precondition(scene.dark(other, in: other))
    let unsafe = ReplyStyle(["background": "#FFFFFF", "foreground": "#FFFFFF",
                             "accent": "#c0c0c0", "size": 300, "font": "unavailable"])
    precondition(unsafe.font.pointSize == 19)
    precondition(ReplyStyle.contrast(unsafe.background, unsafe.foreground) >= 4.5)
    precondition(ReplyStyle.contrast(unsafe.background, unsafe.accent) >= 4.5)
    precondition(ReplyStyle(["font": "mono", "size": 14]).font.isFixedPitch)
    precondition(ReplyStyle(["font": "serif", "size": 24]).font.pointSize == 24)

    let card = ReplyCard()
    let hud = CGRect(x: display.frame.midX - 170, y: display.visibleFrame.maxY - 108,
                     width: 340, height: 100)
    func overEdge(of rect: CGRect) -> CGRect {
      CGRect(x: rect.midX < display.visibleFrame.midX ? rect.minX : rect.maxX - 120,
             y: rect.midY - 50, width: 120, height: 100)
    }
    func present(_ content: String, _ meta: [String: Any]) async {
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        card.present(content, layout: meta, avoiding: hud, snapshot: { scene }) {
          rect, displayID, used, analyzed in
          let focus = scene.focus(meta, in: display.frame)
          precondition(displayID == id && used == (focus != nil) && analyzed)
          precondition(display.visibleFrame.contains(rect) && !rect.intersects(hud))
          if let focus { precondition(!rect.intersects(focus)) }
          continuation.resume()
        }
      }
    }
    func button(_ label: String) -> NSButton {
      let controls = card.contentView!.subviews.flatMap(\.subviews).compactMap { $0 as? NSButton }
      return controls.first { $0.toolTip == label }!
    }
    // Optional output of the real local HTTP/Computer integration test.
    if let i = CommandLine.arguments.firstIndex(of: "--replay") {
      let data = try String(contentsOfFile: CommandLine.arguments[i + 1], encoding: .utf8)
      let events = try data.split(separator: "\n").map {
        try JSONSerialization.jsonObject(with: Data($0.utf8)) as! [String: Any]
      }
      precondition(events.count == 4)
      var first = CGRect.zero
      for (step, event) in events.enumerated() {
        precondition(event["op"] as? String == "status" && event["phase"] as? String == "result")
        var meta = event["layout"] as! [String: Any]
        meta["displayID"] = id
        let value = event["text"] as! String
        if step == 2 {
          card.present(value, layout: meta, avoiding: hud, snapshot: { scene }) {
            _, _, _, _ in preconditionFailure("Hide must not create a new window")
          }
          precondition(!card.isVisible && card.companion == nil && card.hasHistory)
          continue
        }
        await present(value, meta)
        switch step {
        case 0:
          first = card.frame
          precondition(card.bubbles.string == value && card.bubbles.widths.count == 3)
        case 1:
          let aside = card.companion!
          precondition(card.frame == first && aside.bubbles.string == value)
          precondition(!first.intersects(aside.frame))
        default:
          precondition(card.isVisible && card.bubbles.string == value && card.companion == nil)
          precondition(card.bubbles.style.accent != card.bubbles.style.foreground)
        }
        try await inspect(card.companion ?? card, "Replay\(step)")
      }
      card.clearHistory()
      print("ReplyCardTest passed (4 HTTP replies)")
      return
    }

    let text = "城东区 · 今天\n晴朗 · 1～5°C\n降水概率 10% · 湿度 44% · 风速 3 米/秒"
    await present(text, layout)
    precondition(card.isVisible && !card.isKeyWindow)
    precondition(front == NSWorkspace.shared.frontmostApplication?.processIdentifier)
    precondition(card.bubbles.subviews.first?.enclosingScrollView == nil)
    precondition(card.bubbles.string == text && card.bubbles.widths.count == 3)
    precondition(card.bubbles.widths[2] > card.bubbles.widths[1])
    precondition(card.bubbles.style.font.pointSize == 18)
    precondition(card.bubbles.animating || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
    try await inspect(card, "Weather")

    layout["token"] = "different window"
    precondition(scene.preferred(layout, in: other) == nil && scene.focus(layout, in: other) == nil)
    let long = String(repeating: text + "\n" + String(repeating: "持续换行测试👩🏽‍💻", count: 10) + "\n", count: 12)
    await present(long, layout)
    precondition(card.bubbles.pageCount > 2 && card.bubbles.widths.count <= 10)
    try await inspect(card, "Long")
    button("下一页").performClick(nil)
    precondition(card.bubbles.page == 1 && !card.bubbles.animating)
    button("收起回复").performClick(nil)
    precondition(card.bubbles.isHidden && card.frame.height == 68)
    button("展开回复").performClick(nil)
    precondition(!card.bubbles.isHidden && card.bubbles.page == 1)

    let report = card.frame
    layout["policy"] = "keep"
    await present("不客气。", layout)
    let aside = card.companion!
    precondition(aside.isVisible && !aside.frame.intersects(card.frame))
    precondition(aside.bubbles.string == "不客气。" && card.frame == report && card.bubbles.page == 1)
    let originalAside = aside.frame
    card.hudMoved(to: hud)
    precondition(card.frame == report && aside.frame == originalAside)
    for obstacle in [overEdge(of: originalAside), overEdge(of: report)] {
      card.hudMoved(to: obstacle)
      precondition(card.companion === aside && aside.isVisible && card.bubbles.page == 1)
      precondition(!card.frame.intersects(obstacle) && !aside.frame.intersects(obstacle))
      precondition(!aside.frame.intersects(card.frame))
    }
    card.hudMoved(to: hud)
    card.beginInput()
    card.beginInput()
    card.endInput()
    precondition(card.ignoresMouseEvents && aside.ignoresMouseEvents)
    card.endInput()
    precondition(!card.ignoresMouseEvents && !aside.ignoresMouseEvents)
    card.present("已完成", layout: nil, avoiding: hud, snapshot: { scene }) {
      _, _, _, _ in preconditionFailure("Should stay on the selected page")
    }
    precondition(card.bubbles.page == 1 && button("下一条回复").isEnabled && !aside.isVisible)
    button("下一条回复").performClick(nil)
    precondition(card.bubbles.string == "不客气。" && button("下一页").superview!.isHidden)
    button("上一条回复").performClick(nil)
    precondition(card.bubbles.page == 1)
    button("关闭回复").performClick(nil)
    precondition(!card.isVisible && card.bubbles.string.isEmpty)
    let restoreObstacle = overEdge(of: card.frame)
    card.hudMoved(to: restoreObstacle)
    precondition(!card.isVisible)
    card.restore()
    precondition(card.isVisible && card.bubbles.page == 1 && !card.frame.intersects(restoreObstacle))
    let count = card.bubbles.pageCount
    for page in 2..<count {
      precondition(button("下一页").isEnabled)
      button("下一页").performClick(nil)
      precondition(card.bubbles.page == page && card.bubbles.pageCount == count)
    }
    precondition(!button("下一页").isEnabled)
    layout["policy"] = "replace"
    layout["style"] = ["background": "#000000", "foreground": "#ffffff", "accent": "#45d8ff",
                       "font": "rounded", "size": 19]
    await present("今日简报\n• 图书馆周末延长开放时间\n• 新展览周六开放预约\n• 滨河步道恢复通行", layout)
    precondition(card.bubbles.page == 0 && card.bubbles.style.accent != card.bubbles.style.foreground)
    try await inspect(card, "News")
    card.present("已收起", layout: ["policy": "hide"], avoiding: hud, snapshot: { scene }) {
      _, _, _, _ in preconditionFailure("Hide should not display a new bubble")
    }
    precondition(!card.isVisible && card.hasHistory)
    card.restore()
    precondition(card.isVisible && card.bubbles.string.hasPrefix("今日简报"))
    // A drag can finish after a reply arrives but before its snapshot is ready.
    let pendingObstacle = card.frame
    card.dismiss()
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      card.present("收到", layout: layout, avoiding: hud, snapshot: {
        card.hudMoved(to: pendingObstacle)
        return scene
      }) { rect, _, _, _ in
        precondition(card.isVisible && !rect.intersects(pendingObstacle))
        continuation.resume()
      }
    }
    card.clearHistory()
    card.restore()
    precondition(!card.hasHistory && !card.isVisible && card.bubbles.string.isEmpty)
    // A pending snapshot must never resurrect a closed card.
    card.present(text, layout: nil, avoiding: hud, snapshot: { await Task.yield(); return scene }) {
      _, _, _, _ in preconditionFailure("Stale card displayed")
    }
    card.dismiss()
    try await Task.sleep(for: .milliseconds(40))
    precondition(!card.isVisible)
    print("ReplyCardTest passed")
  }
}
