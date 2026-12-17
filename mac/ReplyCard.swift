import AppKit

struct ReplySnapshot {
  let displayID: CGDirectDisplayID
  let token: String
  let image: CGImage

  // The frame seen by the model uses top-left pixels, while AppKit uses
  // global bottom-left points. A monitor/window change invalidates the hint.
  func focus(_ layout: [String: Any]?, in screen: CGRect) -> CGRect? {
    guard let layout, layout["token"] as? String == token,
      layout["displayID"] as? UInt32 == displayID,
      let width = layout["width"] as? Int, let height = layout["height"] as? Int,
      width == image.width, height == image.height,
      let rect = layout["focus"] as? [Int], rect.count == 4
    else { return nil }
    let (x, y, w, h) = (rect[0], rect[1], rect[2], rect[3])
    guard (0..<width).contains(x), (0..<height).contains(y),
      w > 0, w <= width - x, h > 0, h <= height - y
    else { return nil }
    let sx = screen.width / CGFloat(width)
    let sy = screen.height / CGFloat(height)
    return CGRect(
      x: screen.minX + CGFloat(x) * sx, y: screen.maxY - CGFloat(y + h) * sy,
      width: CGFloat(w) * sx, height: CGFloat(h) * sy)
  }
}

/// A nonactivating answer surface. It is independent of the voice controls,
/// so closing it never stops listening or takes keyboard focus from the task.
@MainActor
final class ReplyCard: NSPanel {
  private let glass = NSVisualEffectView()
  private let tint = NSView()
  private let viewport = NSView()
  private let body = NSTextView(frame: .zero)
  private let heading = NSTextField(labelWithString: "")
  private let counter = NSTextField(labelWithString: "")
  private let previous = NSButton(), next = NSButton(), fold = NSButton(), cross = NSButton()
  private let back = NSButton(), forward = NSButton()
  private var placement: Task<Void, Never>?
  private struct Entry {
    let text: String
    var page = 0
  }
  private var history: [Entry] = []
  private var index = 0
  private var folded = false
  private var inputCount = 0
  var hasHistory: Bool { !history.isEmpty }

  init() {
    super.init(
      contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    title = "Terra 回复"
    isReleasedWhenClosed = false
    isFloatingPanel = true
    hidesOnDeactivate = false
    isOpaque = false
    backgroundColor = .clear
    hasShadow = true
    level = .floating
    collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
    appearance = NSAppearance(named: .darkAqua)
    contentView = glass
    glass.blendingMode = .behindWindow
    glass.material = .hudWindow
    glass.state = .active
    glass.wantsLayer = true
    glass.layer?.cornerRadius = 16
    glass.layer?.cornerCurve = .continuous
    glass.layer?.masksToBounds = true
    tint.wantsLayer = true
    tint.layer?.backgroundColor = NSColor(white: 0.09, alpha: 0.85).cgColor
    glass.addSubview(tint)
    glass.addSubview(viewport)
    viewport.wantsLayer = true
    viewport.layer?.masksToBounds = true
    viewport.clipsToBounds = true
    body.drawsBackground = false
    body.isEditable = false
    body.isSelectable = true
    body.textContainerInset = .zero
    body.textContainer?.lineFragmentPadding = 0
    body.textContainer?.widthTracksTextView = false
    body.textContainer?.heightTracksTextView = false
    body.isVerticallyResizable = false
    body.isHorizontallyResizable = false
    viewport.addSubview(body)
    for field in [heading, counter] {
      field.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
      field.textColor = NSColor(white: 0.77, alpha: 1)
      field.lineBreakMode = .byTruncatingTail
      field.maximumNumberOfLines = 1
      glass.addSubview(field)
    }
    counter.alignment = .center
    func button(_ control: NSButton, _ symbol: String, _ label: String, _ action: Selector) {
      control.isBordered = false
      control.title = ""
      control.target = self
      control.action = action
      control.contentTintColor = NSColor(white: 0.85, alpha: 1)
      icon(control, symbol, label)
      glass.addSubview(control)
    }
    button(previous, "chevron.left", "上一条回复", #selector(changeReply(_:)))
    button(next, "chevron.right", "下一条回复", #selector(changeReply(_:)))
    button(fold, "chevron.up", "收起回复", #selector(toggleFold))
    button(cross, "xmark", "关闭回复", #selector(dismiss))
    button(back, "chevron.left", "上一页", #selector(changePage(_:)))
    button(forward, "chevron.right", "下一页", #selector(changePage(_:)))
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

  // A retained report must not intercept synthetic clicks sent to the underlying app.
  func beginInput() {
    inputCount += 1
    ignoresMouseEvents = true
  }
  func endInput() {
    inputCount -= 1
    ignoresMouseEvents = inputCount > 0
  }

  @objc func dismiss() {
    placement?.cancel()
    if isVisible { orderOut(nil) }
    body.string = ""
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
    guard hasHistory, let screen = screen ?? NSScreen.main else { return }
    let visible = screen.visibleFrame.insetBy(dx: 12, dy: 12)
    let size = measure(available: visible.size)
    let x = max(visible.minX, min(frame.minX, visible.maxX - size.width))
    let y = max(visible.minY, min(frame.maxY, visible.maxY) - size.height)
    setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true)
    invalidateShadow()
  }

  // Lay out the full text once at the reading width. Only move the viewport
  // between complete TextKit lines, so punctuation, emoji and URLs stay intact.
  private func measure(available: CGSize) -> CGSize {
    let text = history[index].text
    let style = NSMutableParagraphStyle()
    style.lineBreakMode = .byWordWrapping
    style.lineSpacing = 3
    style.paragraphSpacing = 3
    let attributed = NSAttributedString(string: text, attributes: [
      .font: NSFont.systemFont(ofSize: 15), .foregroundColor: NSColor.white, .paragraphStyle: style,
    ])
    let width = min(386, available.width, max(220, ceil(attributed.size().width) + 32))
    let lineWidth = width - 32
    let limit = min(276, floor(available.height * 0.46))
    let container = body.textContainer!
    let manager = body.layoutManager!
    if body.string != text || container.containerSize.width != lineWidth {
      container.containerSize = CGSize(width: lineWidth, height: .greatestFiniteMagnitude)
      body.textStorage?.setAttributedString(attributed)
      body.setSelectedRange(NSRange(location: 0, length: 0))
    }
    manager.ensureLayout(for: container)
    var pages = [CGRect]()
    manager.enumerateLineFragments(forGlyphRange: manager.glyphRange(for: container)) {
      line, _, _, _, _ in
      if let last = pages.last, line.maxY - last.minY <= limit {
        pages[pages.count - 1] = last.union(line)
      } else {
        pages.append(line)
      }
    }
    if pages.isEmpty { pages.append(CGRect(x: 0, y: 0, width: lineWidth, height: 22)) }
    let page = min(pages.count - 1, max(0, history[index].page))
    history[index].page = page
    let paged = pages.count > 1 && !folded
    let readingHeight = ceil(pages.map(\.height).max()!)
    let bottom: CGFloat = paged ? 39 : 14
    let height: CGFloat = folded ? 36 : 38 + readingHeight + bottom
    tint.frame = NSRect(x: 0, y: 0, width: width, height: height)
    let multiple = history.count > 1
    previous.isHidden = !multiple
    next.isHidden = !multiple
    previous.isEnabled = index > 0
    next.isEnabled = index < history.count - 1
    previous.frame = NSRect(x: 6, y: height - 30, width: 24, height: 24)
    next.frame = NSRect(x: 30, y: height - 30, width: 24, height: 24)
    let left: CGFloat = multiple ? 60 : 16
    heading.frame = NSRect(x: left, y: height - 26, width: width - left - 62, height: 17)
    heading.stringValue = folded ? String(text.prefix(80)).replacingOccurrences(of: "\n", with: " ")
      : multiple ? "回复 \(index + 1) / \(history.count)" : "回复"
    fold.frame = NSRect(x: width - 57, y: height - 30, width: 24, height: 24)
    cross.frame = NSRect(x: width - 31, y: height - 30, width: 24, height: 24)
    icon(fold, folded ? "chevron.down" : "chevron.up", folded ? "展开回复" : "收起回复")
    viewport.isHidden = folded
    let rect = pages[page]
    viewport.frame = NSRect(
      x: 16, y: height - 38 - rect.height, width: lineWidth, height: rect.height)
    let full = ceil(pages.last!.maxY)
    body.frame = NSRect(x: 0, y: rect.maxY - full, width: lineWidth, height: full)
    for control in [back, counter, forward] as [NSView] { control.isHidden = !paged }
    counter.stringValue = "\(page + 1) / \(pages.count)"
    counter.frame = NSRect(x: width / 2 - 42, y: 10, width: 84, height: 17)
    back.isEnabled = page > 0
    forward.isEnabled = page < pages.count - 1
    back.frame = NSRect(x: width / 2 - 70, y: 7, width: 28, height: 24)
    forward.frame = NSRect(x: width / 2 + 42, y: 7, width: 28, height: 24)
    return CGSize(width: width, height: height)
  }

  func present(
    _ text: String, layout: [String: Any]?, avoiding hud: CGRect,
    snapshot: @escaping @MainActor () async -> ReplySnapshot?,
    placed: @escaping (CGRect, CGDirectDisplayID, Bool, Bool) -> Void
  ) {
    let content = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !content.isEmpty else { return }
    placement?.cancel()
    let browsing = isVisible && hasHistory && !folded
      && (index < history.count - 1 || history[index].page > 0)
    history.append(Entry(text: content))
    if history.count > 20 {
      history.removeFirst()
      index = max(0, index - 1)
    }
    if !browsing { index = history.count - 1 }
    if browsing || (isVisible && folded) {
      redraw()
      return
    }
    placement = Task { @MainActor [weak self] in
      let scene = await snapshot()
      guard !Task.isCancelled, let self else { return }
      let mouse = NSEvent.mouseLocation
      let id = scene?.displayID ?? (layout?["displayID"] as? CGDirectDisplayID)
      let key = NSDeviceDescriptionKey("NSScreenNumber")
      guard
        let target = NSScreen.screens.first(where: {
          $0.deviceDescription[key] as? CGDirectDisplayID == id
        })
          ?? NSScreen.screens.first(where: { $0.frame.contains(mouse) }) ?? NSScreen.main
      else { return }
      let display = target.deviceDescription[key] as? CGDirectDisplayID ?? 0
      let screen = target.frame
      let visible = target.visibleFrame.insetBy(dx: 12, dy: 12)
      guard visible.width >= 100, visible.height >= 100 else { return }
      let sample = display == scene?.displayID ? scene : nil
      let focus = sample?.focus(layout, in: screen)
      let size = self.measure(available: visible.size)
      let pointer = CGRect(x: mouse.x - 24, y: mouse.y - 24, width: 48, height: 48)
      let origin = await Task.detached(priority: .userInitiated) {
        ReplyPlacement.origin(
          image: sample?.image, screen: screen, visible: visible,
          size: size, focus: focus, obstacles: [hud, pointer])
      }.value
      guard !Task.isCancelled else { return }
      let pixel = target.backingScaleFactor
      let aligned = CGPoint(
        x: (origin.x * pixel).rounded() / pixel,
        y: (origin.y * pixel).rounded() / pixel)
      self.setFrame(CGRect(origin: aligned, size: size), display: true)
      self.invalidateShadow()
      self.orderFrontRegardless()
      placed(self.frame, display, focus != nil, sample != nil)
    }
  }
}
