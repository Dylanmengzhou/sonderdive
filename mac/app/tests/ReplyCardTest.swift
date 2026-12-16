import AppKit

// Run explicitly on a Mac. No screen capture, microphone or cloud calls.
@main
enum ReplyCardTest {
  @MainActor static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    Task { @MainActor in
      try await check()
      app.terminate(nil)
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 12) { exit(1) }
    app.run()
  }

  @MainActor static func check() async throws {
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let display = NSScreen.main!
    let id = display.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as! UInt32
    let raster = CGContext(
      data: nil, width: 960, height: 640, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let scene = ReplySnapshot(displayID: id, token: "document", image: raster.makeImage()!)
    var layout =
      try JSONSerialization.jsonObject(
        with: Data(
          """
          {"displayID":\(id),"token":"document","width":960,"height":640,"focus":[240,160,120,80]}
          """.utf8)) as! [String: Any]
    let other = CGRect(x: -1440, y: 230, width: 1440, height: 960)
    precondition(
      scene.focus(layout, in: other) == CGRect(x: -1080, y: 830, width: 180, height: 120))
    let focus = scene.focus(layout, in: display.frame)!
    let card = ReplyCard()
    let hud = CGRect(
      x: display.frame.midX - 170, y: display.visibleFrame.maxY - 108, width: 340, height: 100)
    let text = """
      窗边的香草盆栽
      薄荷适合放在有散射光的位置，土壤表面微干时就可以浇水。
      罗勒喜欢阳光，尽量把它放在靠近窗户的地方。
      迷迭香耐旱，等盆土干透再浇水，保持通风。
      三种香草分盆养护，方便各自调整浇水时间。
      """
    var placements = 0
    func present(_ content: String, anchored: Bool) async {
      await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        card.present(content, layout: layout, avoiding: hud, snapshot: { scene }) {
          rect, displayID, used, analyzed in
          precondition(displayID == id && used == anchored && analyzed)
          precondition(display.visibleFrame.contains(rect) && !rect.intersects(hud))
          if anchored { precondition(!rect.intersects(focus)) }
          placements += 1
          continuation.resume()
        }
      }
    }

    await present(text, anchored: true)
    try await Task.sleep(for: .milliseconds(250))
    precondition(card.isVisible && !card.isKeyWindow)
    precondition(front == NSWorkspace.shared.frontmostApplication?.processIdentifier)
    let root = card.contentView!
    let scroll = root.subviews.compactMap { $0 as? NSVisualEffectView }.first!.subviews.compactMap {
      $0 as? NSScrollView
    }.first!
    let view = scroll.documentView as! NSTextView
    precondition(view.string == text)
    if CommandLine.arguments.contains("--preview") {
      print("Window \(card.windowNumber) frame \(card.frame)")
      fflush(stdout)
      try await Task.sleep(for: .seconds(2))
    }

    layout["token"] = "different window"
    let long = String(repeating: text + "\n", count: 15)
    await present(long, anchored: false)
    precondition(view.frame.height > scroll.frame.height)
    view.scrollToEndOfDocument(nil)
    precondition(scroll.documentVisibleRect.minY > 0)
    await present("已完成", anchored: false)
    precondition(scroll.documentVisibleRect.minY == 0 && view.string == "已完成")
    let close = root.subviews.compactMap { $0 as? NSButton }.first!
    close.performClick(nil)
    precondition(!card.isVisible && view.string.isEmpty)

    // Pausing while a frame is being read must not bring a dismissed card back.
    card.present(
      text, layout: nil, avoiding: hud,
      snapshot: {
        await Task.yield()
        return scene
      }
    ) { _, _, _, _ in
      preconditionFailure("Stale card displayed")
    }
    card.dismiss()
    try await Task.sleep(for: .milliseconds(40))
    precondition(placements == 3 && !card.isVisible)
    print("ReplyCardTest passed")
  }
}
