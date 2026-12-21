import AppKit

struct ReplySnapshot {
  let displayID: CGDirectDisplayID
  let token: String
  let image: CGImage

  // The planner sees top-down image pixels, AppKit uses global bottom-up points.
  // A monitor or foreground-window change invalidates both geometric hints.
  private func matches(_ layout: [String: Any]?) -> Bool {
    guard let layout else { return false }
    return layout["token"] as? String == token && layout["displayID"] as? UInt32 == displayID
      && layout["width"] as? Int == image.width && layout["height"] as? Int == image.height
  }

  func preferred(_ layout: [String: Any]?, in screen: CGRect) -> CGPoint? {
    guard matches(layout), let p = layout?["origin"] as? [Int], p.count == 2,
      (0..<image.width).contains(p[0]), (0..<image.height).contains(p[1]) else { return nil }
    return CGPoint(x: screen.minX + screen.width * CGFloat(p[0]) / CGFloat(image.width),
      y: screen.maxY - screen.height * CGFloat(p[1]) / CGFloat(image.height))
  }

  func focus(_ layout: [String: Any]?, in screen: CGRect) -> CGRect? {
    guard matches(layout), let rect = layout?["focus"] as? [Int], rect.count == 4 else { return nil }
    let (x, y, w, h) = (rect[0], rect[1], rect[2], rect[3])
    guard (0..<image.width).contains(x), (0..<image.height).contains(y),
      w > 0, w <= image.width - x, h > 0, h <= image.height - y else { return nil }
    let sx = screen.width / CGFloat(image.width), sy = screen.height / CGFloat(image.height)
    return CGRect(x: screen.minX + CGFloat(x) * sx, y: screen.maxY - CGFloat(y + h) * sy,
      width: CGFloat(w) * sx, height: CGFloat(h) * sy)
  }

  // Only used when the model doesn't specify a background (e.g. OCR).
  func dark(_ area: CGRect, in screen: CGRect) -> Bool {
    let sx = CGFloat(image.width) / screen.width, sy = CGFloat(image.height) / screen.height
    let crop = CGRect(x: (area.minX - screen.minX) * sx, y: (screen.maxY - area.maxY) * sy,
      width: area.width * sx, height: area.height * sy)
    guard let patch = image.cropping(to: crop), let context = CGContext(
      data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 1,
      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
    else { return false }
    context.interpolationQuality = .high
    context.draw(patch, in: CGRect(x: 0, y: 0, width: 1, height: 1))
    return (context.data?.load(as: UInt8.self) ?? 255) < 128
  }
}

private final class ReplySurface: NSView {
  override var isFlipped: Bool { true }
  let tools = NSView()
  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    for area in trackingAreas { removeTrackingArea(area) }
    addTrackingArea(NSTrackingArea(rect: .zero, options: [
      .activeAlways, .inVisibleRect, .mouseEnteredAndExited,
    ], owner: self, userInfo: nil))
  }
  override func mouseEntered(with event: NSEvent) { tools.isHidden = false }
  override func mouseExited(with event: NSEvent) { tools.isHidden = true }
}

/// The transparent panel only draws line capsules and the reading controls.
/// Holding a report open never makes the user's previous app lose focus.
@MainActor
final class ReplyCard: NSPanel {
  private let surface = ReplySurface()
  private let counter = NSTextField(labelWithString: "")
  private let heading = NSTextField(labelWithString: "")
  private let previous = NSButton(), next = NSButton(), fold = NSButton(), cross = NSButton()
  private let copyButton = NSButton(), back = NSButton(), forward = NSButton()
  private let pager = NSView(), summary = NSButton()
  private(set) var bubbles = ReplyBubbles(frame: .zero)
  private(set) var companion: ReplyCard?
  private var placement: Task<Void, Never>?
  private struct Entry {
    let text: String
    var style: ReplyStyle
    var page = 0
  }
  private var history: [Entry] = []
  private var index = 0
  private var folded = false
  private var inputCount = 0
  private var obstacles = [CGRect]()
  private let toolbarHeight: CGFloat = 32
  var hasHistory: Bool { !history.isEmpty }

  init() {
    super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    title = "Terra 回复"
    isReleasedWhenClosed = false
    isFloatingPanel = true
    hidesOnDeactivate = false
    isOpaque = false
    backgroundColor = .clear
    hasShadow = false
    level = .floating
    collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
    appearance = NSAppearance(named: .darkAqua)
    contentView = surface
    surface.addSubview(bubbles)
    for row in [surface.tools, pager, summary] as [NSView] {
      row.wantsLayer = true
      row.layer?.backgroundColor = NSColor(white: 0.10, alpha: 0.96).cgColor
      row.layer?.cornerRadius = 13
      row.isHidden = true
      surface.addSubview(row)
    }
    summary.isBordered = false
    summary.font = .systemFont(ofSize: 14, weight: .medium)
    summary.cell?.lineBreakMode = .byTruncatingTail
    summary.target = self
    summary.action = #selector(toggleFold)
    summary.toolTip = "展开回复"
    for label in [heading, counter] {
      label.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
      label.textColor = .white
      label.alignment = .center
      label.maximumNumberOfLines = 1
    }
    surface.tools.addSubview(heading)
    pager.addSubview(counter)
    func button(_ control: NSButton, _ symbol: String, _ label: String, _ action: Selector, in row: NSView) {
      control.isBordered = false
      control.title = ""
      control.target = self
      control.action = action
      control.contentTintColor = .white
      icon(control, symbol, label)
      row.addSubview(control)
    }
    button(previous, "chevron.left", "上一条回复", #selector(changeReply(_:)), in: surface.tools)
    button(next, "chevron.right", "下一条回复", #selector(changeReply(_:)), in: surface.tools)
    button(copyButton, "doc.on.doc", "复制整条回复", #selector(copyReply), in: surface.tools)
    button(fold, "chevron.up", "收起回复", #selector(toggleFold), in: surface.tools)
    button(cross, "xmark", "关闭回复", #selector(dismiss), in: surface.tools)
    button(back, "chevron.left", "上一页", #selector(changePage(_:)), in: pager)
    button(forward, "chevron.right", "下一页", #selector(changePage(_:)), in: pager)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(dismiss), name: NSWorkspace.activeSpaceDidChangeNotification,
      object: nil)
  }

  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }

  private func icon(_ button: NSButton, _ symbol: String, _ label: String) {
    button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)?
      .withSymbolConfiguration(.init(pointSize: 11, weight: .semibold))
    button.setAccessibilityLabel(label)
    button.toolTip = label
  }

  func beginInput() {
    inputCount += 1
    ignoresMouseEvents = true
    companion?.ignoresMouseEvents = true
  }
  func endInput() {
    inputCount -= 1
    ignoresMouseEvents = inputCount > 0
    companion?.ignoresMouseEvents = ignoresMouseEvents
  }

  private func closeCompanion() {
    companion?.dismiss()
    companion = nil
  }

  // Move only the windows. Rebuilding their contents would interrupt a
  // pending reply, discard a companion or reset the reader's selection.
  func hudMoved(to hud: CGRect) {
    guard hasHistory else { return }
    avoid([hud])
    companion?.avoid([hud, frame])
  }

  private func avoid(_ updated: [CGRect]) {
    obstacles = updated
    guard isVisible, let screen, obstacles.contains(where: { $0.intersects(frame) }) else { return }
    setFrameOrigin(ReplyPlacement.origin(image: nil, screen: screen.frame,
      visible: screen.visibleFrame.insetBy(dx: 12, dy: 12), size: frame.size, focus: nil,
      obstacles: obstacles, preferred: CGPoint(x: frame.minX, y: frame.maxY)))
  }

  @objc func dismiss() {
    placement?.cancel()
    closeCompanion()
    if isVisible { orderOut(nil) }
    bubbles.clear()
    surface.tools.isHidden = true
    summary.title = ""
    folded = false
  }
  func clearHistory() {
    dismiss()
    history.removeAll()
    index = 0
    heading.stringValue = ""
  }
  func restore() {
    guard hasHistory else { return }
    folded = false
    redraw()
    orderFrontRegardless()
  }
  @objc private func copyReply() {
    guard hasHistory else { return }
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    pasteboard.setString(history[index].text, forType: .string)
    icon(copyButton, "checkmark", "已复制")
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
      guard let self else { return }
      self.icon(self.copyButton, "doc.on.doc", "复制整条回复")
    }
  }
  @objc private func toggleFold() {
    folded.toggle()
    redraw()
  }
  @objc private func changeReply(_ button: NSButton) {
    let target = index + (button === previous ? -1 : 1)
    guard history.indices.contains(target) else { return }
    index = target
    folded = false
    redraw()
  }
  @objc private func changePage(_ button: NSButton) {
    guard hasHistory else { return }
    history[index].page += button === back ? -1 : 1
    redraw()
  }
  private func redraw() {
    placement?.cancel()
    closeCompanion()
    guard hasHistory, let screen = screen ?? NSScreen.main else { return }
    let visible = screen.visibleFrame.insetBy(dx: 12, dy: 12)
    let size = measure(bubbles, available: visible.size)
    let x = max(visible.minX, min(frame.minX, visible.maxX - size.width))
    let y = max(visible.minY, min(frame.maxY, visible.maxY) - size.height)
    let rect = CGRect(x: x, y: y, width: size.width, height: size.height)
    let origin = obstacles.contains(where: { $0.intersects(rect) })
      ? ReplyPlacement.origin(image: nil, screen: screen.frame, visible: visible, size: size,
          focus: nil, obstacles: obstacles, preferred: CGPoint(x: x, y: rect.maxY)) : rect.origin
    display(bubbles, frame: CGRect(origin: origin, size: size))
  }

  private func measure(_ canvas: ReplyBubbles, available: CGSize) -> CGSize {
    if folded { return CGSize(width: min(300, available.width), height: 68) }
    let limit = CGSize(width: available.width, height: min(available.height - 74, available.height * 0.54))
    let entry = history[index]
    let content = canvas.configure(entry.text, style: entry.style, available: limit, page: entry.page)
    // A retained one-word answer may gain history buttons without relayout.
    return CGSize(width: max(204, content.width),
      height: toolbarHeight + content.height + (canvas.pageCount > 1 ? 36 : 6))
  }

  private func display(_ canvas: ReplyBubbles, frame rect: CGRect) {
    if canvas !== bubbles {
      bubbles.clear()
      surface.replaceSubview(bubbles, with: canvas)
      bubbles = canvas
    }
    setFrame(rect, display: false)
    bubbles.isHidden = folded
    summary.isHidden = !folded
    if folded {
      bubbles.stop()
      summary.title = "  " + String(history[index].text.prefix(72)).replacingOccurrences(of: "\n", with: " ") + "  "
      summary.frame = CGRect(x: 8, y: toolbarHeight, width: rect.width - 16, height: 32)
    } else {
      history[index].page = canvas.page
      canvas.frame = CGRect(x: 0, y: toolbarHeight, width: rect.width,
        height: rect.height - toolbarHeight - (canvas.pageCount > 1 ? 36 : 6))
    }
    updateTools()
    pager.isHidden = folded || canvas.pageCount < 2
    if !pager.isHidden {
      pager.frame = CGRect(x: (rect.width - 126) / 2, y: rect.height - 30, width: 126, height: 26)
      counter.stringValue = "\(canvas.page + 1) / \(canvas.pageCount)"
      counter.frame = CGRect(x: 26, y: 5, width: 74, height: 17)
      back.isEnabled = canvas.page > 0
      forward.isEnabled = canvas.page < canvas.pageCount - 1
      back.frame = CGRect(x: 1, y: 0, width: 26, height: 26)
      forward.frame = CGRect(x: 99, y: 0, width: 26, height: 26)
    }
    surface.needsDisplay = true
  }

  private func updateTools() {
    let multiple = history.count > 1
    let offset: CGFloat = multiple ? 112 : 0
    surface.tools.frame = CGRect(x: 8, y: 2, width: offset + 84, height: 26)
    for v in [previous, next, heading] as [NSView] { v.isHidden = !multiple }
    previous.isEnabled = index > 0
    next.isEnabled = index < history.count - 1
    previous.frame = CGRect(x: 2, y: 0, width: 26, height: 26)
    heading.frame = CGRect(x: 28, y: 5, width: 58, height: 17)
    heading.stringValue = "\(index + 1) / \(history.count)"
    next.frame = CGRect(x: 86, y: 0, width: 26, height: 26)
    copyButton.frame = CGRect(x: offset + 2, y: 0, width: 26, height: 26)
    fold.frame = CGRect(x: offset + 29, y: 0, width: 26, height: 26)
    cross.frame = CGRect(x: offset + 56, y: 0, width: 26, height: 26)
    icon(fold, folded ? "chevron.down" : "chevron.up", folded ? "展开回复" : "收起回复")
  }

  func present(
    _ text: String, layout: [String: Any]?, avoiding hud: CGRect,
    snapshot: @escaping @MainActor () async -> ReplySnapshot?,
    placed: @escaping (CGRect, CGDirectDisplayID, Bool, Bool) -> Void,
    extraObstacles: [CGRect] = []
  ) {
    let policy = layout?["policy"] as? String
    if policy == "hide" { dismiss(); return }
    let content = text.components(separatedBy: .newlines)
      .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.joined(separator: "\n")
    guard !content.isEmpty else { return }
    let styleFields = layout?["style"] as? [String: Any]
    let browsing = isVisible && hasHistory && (index < history.count - 1 || history[index].page > 0)
    let keep = isVisible && policy == "keep"
    if !keep { placement?.cancel() }
    closeCompanion()
    obstacles = [hud] + extraObstacles
    history.append(Entry(text: content, style: ReplyStyle(styleFields)))
    if history.count > 20 {
      // Keep the entry the user is still reading even during long conversations.
      let remove = index == 0 && isVisible && policy != "replace" ? 1 : 0
      history.remove(at: remove)
      if index > remove { index -= 1 }
    }
    // Small talk gets a separate lightweight bubble, never a new page in the report.
    if keep {
      updateTools()
      let aside = ReplyCard()
      aside.ignoresMouseEvents = ignoresMouseEvents
      companion = aside
      aside.present(content, layout: layout, avoiding: hud, snapshot: snapshot,
                    placed: placed, extraObstacles: [frame])
      return
    }
    if policy != "replace" && isVisible && (browsing || folded) {
      if folded && !browsing { index = history.count - 1 }
      redraw()
      return
    }
    folded = false
    index = history.count - 1
    placement = Task { @MainActor [weak self] in
      let scene = await snapshot()
      guard !Task.isCancelled, let self else { return }
      let mouse = NSEvent.mouseLocation
      let id = scene?.displayID ?? (layout?["displayID"] as? CGDirectDisplayID)
      let key = NSDeviceDescriptionKey("NSScreenNumber")
      guard let target = NSScreen.screens.first(where: {
        $0.deviceDescription[key] as? CGDirectDisplayID == id
      }) ?? NSScreen.screens.first(where: { $0.frame.contains(mouse) }) ?? NSScreen.main else { return }
      let display = target.deviceDescription[key] as? CGDirectDisplayID ?? 0
      let screen = target.frame
      let visible = target.visibleFrame.insetBy(dx: 12, dy: 12)
      guard visible.width >= 210, visible.height >= 150 else { return }
      let sample = display == scene?.displayID ? scene : nil
      let focus = sample?.focus(layout, in: screen)
      let suggested = sample?.preferred(layout, in: screen).map {
        CGPoint(x: max(screen.minX, $0.x - ReplyBubbles.padding),
                y: min(screen.maxY, $0.y + self.toolbarHeight + 2))
      }
      let canvas = ReplyBubbles(frame: .zero)
      let size = self.measure(canvas, available: visible.size)
      let pointer = CGRect(x: mouse.x - 24, y: mouse.y - 24, width: 48, height: 48)
      // The HUD can move while the background worker is scoring positions.
      var origin: CGPoint
      var sampled: [CGRect]
      repeat {
        sampled = self.obstacles
        let protected = sampled + [pointer]
        origin = await Task.detached(priority: .userInitiated) {
          ReplyPlacement.origin(image: sample?.image, screen: screen, visible: visible,
            size: size, focus: focus, obstacles: protected, preferred: suggested)
        }.value
        guard !Task.isCancelled else { return }
      } while sampled != self.obstacles
      let pixel = target.backingScaleFactor
      let aligned = CGPoint(x: (origin.x * pixel).rounded() / pixel, y: (origin.y * pixel).rounded() / pixel)
      let rect = CGRect(origin: aligned, size: size)
      if sample?.dark(rect, in: screen) == true && styleFields?["background"] == nil {
        self.history[self.index].style = ReplyStyle(styleFields, darkScreen: true)
        _ = self.measure(canvas, available: visible.size)
      }
      self.display(canvas, frame: rect)
      self.companion?.avoid(self.obstacles + [self.frame])
      canvas.play()
      self.orderFrontRegardless()
      placed(self.frame, display, focus != nil, sample != nil)
    }
  }
}
