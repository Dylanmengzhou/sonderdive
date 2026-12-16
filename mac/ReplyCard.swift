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
  private let scroll = NSScrollView()
  private let body = NSTextView(frame: .zero)
  private let cross = NSButton()
  private var placement: Task<Void, Never>?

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
    let surface = NSView()
    contentView = surface
    surface.addSubview(glass)
    glass.blendingMode = .behindWindow
    glass.material = .hudWindow
    glass.state = .active
    glass.wantsLayer = true
    glass.layer?.cornerRadius = 20
    glass.layer?.cornerCurve = .continuous
    glass.layer?.masksToBounds = true
    tint.wantsLayer = true
    tint.layer?.backgroundColor =
      NSColor(srgbRed: 0.025, green: 0.052, blue: 0.048, alpha: 0.83).cgColor
    glass.addSubview(tint)
    glass.addSubview(scroll)
    scroll.drawsBackground = false
    scroll.borderType = .noBorder
    scroll.scrollerStyle = .overlay
    scroll.hasVerticalScroller = true
    scroll.autohidesScrollers = true
    scroll.verticalScrollElasticity = .none
    body.drawsBackground = false
    body.isEditable = false
    body.isSelectable = true
    body.isRichText = false
    body.textContainerInset = .zero
    body.textContainer?.lineFragmentPadding = 0
    body.textContainer?.widthTracksTextView = false
    body.isVerticallyResizable = false
    body.isHorizontallyResizable = false
    scroll.documentView = body
    surface.addSubview(cross)
    cross.isBordered = false
    cross.title = ""
    cross.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: "关闭回复")?
      .withSymbolConfiguration(.init(pointSize: 10, weight: .medium))
    cross.contentTintColor = NSColor(white: 0.7, alpha: 1)
    cross.wantsLayer = true
    cross.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.28).cgColor
    cross.layer?.cornerRadius = 10
    cross.setAccessibilityLabel("关闭回复")
    cross.toolTip = "关闭回复"
    cross.target = self
    cross.action = #selector(dismiss)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(dismiss), name: NSWorkspace.activeSpaceDidChangeNotification,
      object: nil)
  }

  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }

  @objc func dismiss() {
    placement?.cancel()
    placement = nil
    if isVisible { orderOut(nil) }
    if !body.string.isEmpty { body.string = "" }
  }

  private func measure(_ text: String, available: CGSize) -> CGSize {
    let style = NSMutableParagraphStyle()
    style.lineBreakMode = .byWordWrapping
    style.lineSpacing = 3
    style.paragraphSpacing = 11
    let attributed = NSAttributedString(
      string: text,
      attributes: [
        .font: NSFont.systemFont(ofSize: 19, weight: .regular),
        .foregroundColor: NSColor.white, .paragraphStyle: style,
      ])
    let outer: CGFloat = 20
    let pad: CGFloat = 14
    let width = min(270, available.width - outer, max(108, ceil(attributed.size().width) + pad * 2))
    let lineWidth = width - pad * 2
    body.textContainer?.containerSize = CGSize(width: lineWidth, height: .greatestFiniteMagnitude)
    body.textStorage?.setAttributedString(attributed)
    var contentHeight: CGFloat = 25
    if let manager = body.layoutManager, let container = body.textContainer {
      manager.ensureLayout(for: container)
      contentHeight = max(contentHeight, ceil(manager.usedRect(for: container).height))
    }
    let height = min(floor(available.height * 0.66), contentHeight + 22)
    glass.frame = NSRect(x: outer, y: 0, width: width, height: height)
    tint.frame = glass.bounds
    cross.frame = NSRect(x: 1, y: height - 18, width: 20, height: 20)
    scroll.frame = NSRect(x: pad, y: 11, width: lineWidth, height: height - 22)
    body.frame = NSRect(x: 0, y: 0, width: lineWidth, height: contentHeight)
    body.setSelectedRange(NSRange(location: 0, length: 0))
    scroll.contentView.scroll(to: .zero)
    scroll.reflectScrolledClipView(scroll.contentView)
    return CGSize(width: width + outer, height: height + 2)
  }

  func present(
    _ text: String, layout: [String: Any]?, avoiding hud: CGRect,
    snapshot: @escaping @MainActor () async -> ReplySnapshot?,
    placed: @escaping (CGRect, CGDirectDisplayID, Bool, Bool) -> Void
  ) {
    dismiss()
    let content = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !content.isEmpty else { return }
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
      let size = self.measure(content, available: visible.size)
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
