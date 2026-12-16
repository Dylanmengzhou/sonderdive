import AppKit

extension TerraPermission {
  fileprivate var purpose: String {
    switch self {
    case .microphone: return "听取并识别语音指令"
    case .screen: return "理解当前画面，保留本机回放"
    case .accessibility: return "按指令控制鼠标和键盘"
    }
  }
  fileprivate var symbol: String {
    switch self {
    case .microphone: return "mic"
    case .screen: return "display"
    case .accessibility: return "cursorarrow.click.2"
    }
  }
}

extension NSColor {
  fileprivate static let permissionBase = NSColor(name: nil) { appearance in
    appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
      ? NSColor(srgbRed: 0.083, green: 0.09, blue: 0.108, alpha: 1)
      : NSColor(srgbRed: 0.982, green: 0.984, blue: 0.99, alpha: 1)
  }
  fileprivate static let permissionDetail = NSColor(name: nil) { appearance in
    appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
      ? NSColor(srgbRed: 0.655, green: 0.682, blue: 0.74, alpha: 1)
      : NSColor(srgbRed: 0.34, green: 0.36, blue: 0.413, alpha: 1)
  }
}

private final class PermissionSurface: NSView {
  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.permissionBase.setFill()
    bounds.fill()
  }

  @discardableResult
  func label(
    _ text: String, in rect: CGRect, size: CGFloat, weight: NSFont.Weight = .regular,
    color: NSColor = .labelColor, centered: Bool = false
  ) -> NSTextField {
    let field = NSTextField(labelWithString: text)
    field.font = .systemFont(ofSize: size, weight: weight)
    field.textColor = color
    field.alignment = centered ? .center : .left
    field.frame = rect
    addSubview(field)
    return field
  }
}

private final class PermissionRow: NSButton {
  let permission: TerraPermission
  private let jump: (TerraPermission) -> Void
  private var hovering = false
  private var allowed = false

  init(_ permission: TerraPermission, frame: CGRect, jump: @escaping (TerraPermission) -> Void) {
    self.permission = permission
    self.jump = jump
    super.init(frame: frame)
    title = ""
    isBordered = false
    setButtonType(.momentaryChange)
    target = self
    action = #selector(pressed)
    toolTip = "在系统设置中打开「\(permission.title)」"
    setAccessibilityHelp(permission.purpose)
    setAccessibilityIdentifier(permission.rawValue)
    set(allowed: false)
  }
  required init?(coder: NSCoder) { nil }

  func set(allowed: Bool) {
    self.allowed = allowed
    setAccessibilityLabel("\(permission.title)，\(allowed ? "已允许" : "未允许")，打开系统设置")
    needsDisplay = true
  }

  @objc private func pressed() { jump(permission) }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    for area in trackingAreas { removeTrackingArea(area) }
    addTrackingArea(
      NSTrackingArea(
        rect: .zero,
        options: [
          .activeAlways, .mouseEnteredAndExited,
          .inVisibleRect,
        ], owner: self, userInfo: nil))
  }
  override func mouseEntered(with event: NSEvent) {
    hovering = true
    needsDisplay = true
  }
  override func mouseExited(with event: NSEvent) {
    hovering = false
    needsDisplay = true
  }
  override func highlight(_ flag: Bool) {
    super.highlight(flag)
    needsDisplay = true
  }
  override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
  override func drawFocusRingMask() {
    NSBezierPath(roundedRect: bounds.insetBy(dx: 3, dy: 3), xRadius: 10, yRadius: 10).fill()
  }

  override func draw(_ dirtyRect: NSRect) {
    let h = bounds.height
    let w = bounds.width
    if isHighlighted || hovering {
      NSColor.labelColor.withAlphaComponent(isHighlighted ? 0.075 : 0.035).setFill()
      drawFocusRingMask()
    }
    func symbol(_ name: String, center: CGPoint, size: CGFloat, color: NSColor) {
      let style = NSImage.SymbolConfiguration(pointSize: size, weight: .regular)
        .applying(.init(paletteColors: [color]))
      guard
        let icon = NSImage(systemSymbolName: name, accessibilityDescription: nil)?
          .withSymbolConfiguration(style)
      else { return }
      icon.draw(
        in: NSRect(
          x: center.x - icon.size.width / 2, y: center.y - icon.size.height / 2,
          width: icon.size.width, height: icon.size.height), from: .zero, operation: .sourceOver,
        fraction: 1, respectFlipped: true, hints: nil)
    }
    func text(
      _ s: String, x: CGFloat, cy: CGFloat, size: CGFloat, weight: NSFont.Weight,
      color: NSColor, trailing: Bool = false
    ) {
      let run = NSAttributedString(
        string: s,
        attributes: [
          .font: NSFont.systemFont(
            ofSize: size,
            weight: weight), .foregroundColor: color,
        ])
      run.draw(
        at: CGPoint(
          x: trailing ? x - ceil(run.size().width) : x,
          y: round(cy - run.size().height / 2)))
    }
    let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
    let ink = NSColor.labelColor
    symbol(
      permission.symbol, center: CGPoint(x: 24, y: h / 2), size: 20,
      color: ink.withAlphaComponent(0.88))
    text(permission.title, x: 51, cy: h / 2 - 11, size: 15, weight: .semibold, color: ink)
    text(
      permission.purpose, x: 51, cy: h / 2 + 12, size: 12.5, weight: .regular,
      color: .permissionDetail)
    if allowed && !hovering {
      let green =
        dark
        ? NSColor(srgbRed: 0.49, green: 0.89, blue: 0.76, alpha: 1)
        : NSColor(srgbRed: 0.017, green: 0.43, blue: 0.33, alpha: 1)
      symbol("checkmark.circle", center: CGPoint(x: w - 67, y: h / 2), size: 14, color: green)
      text("已允许", x: w - 53, cy: h / 2, size: 13, weight: .medium, color: green)
    } else {
      let button = CGRect(x: w - 92, y: h / 2 - 16, width: 80, height: 32)
      let strong = hovering || isHighlighted
      let fill = strong ? ink : ink.withAlphaComponent(dark ? 0.10 : 0.065)
      fill.setFill()
      NSBezierPath(roundedRect: button, xRadius: 16, yRadius: 16).fill()
      let actionColor = strong ? NSColor.permissionBase : ink
      text("去设置", x: button.minX + 13, cy: h / 2, size: 12.5, weight: .medium, color: actionColor)
      symbol(
        "arrow.up.right", center: CGPoint(x: button.maxX - 18, y: h / 2), size: 11,
        color: actionColor)
    }
  }
}

/// A continuous artwork panel with a three-segment progress indicator.
private final class PermissionArt: NSView {
  private let art: NSImage?
  private var loaded = false
  private var segments = [CALayer]()
  private let counter = NSTextField(labelWithString: "")
  override var isFlipped: Bool { true }
  override init(frame: NSRect) {
    let url =
      Bundle.main.url(forResource: "PermissionArt", withExtension: "png")
      ?? Bundle.main.executableURL?.deletingLastPathComponent()
      .appendingPathComponent("PermissionArt.png")
    art = url.flatMap { NSImage(contentsOf: $0) }
    super.init(frame: frame)
    wantsLayer = true
    let word = NSTextField(labelWithString: "Terra")
    word.textColor = .white
    word.font = .systemFont(ofSize: 27, weight: .semibold)
    word.frame = NSRect(x: 26, y: frame.height - 85, width: 150, height: 36)
    addSubview(word)
    counter.textColor = NSColor(white: 1, alpha: 0.84)
    counter.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
    counter.alignment = .right
    counter.frame = NSRect(x: frame.width - 141, y: frame.height - 72, width: 113, height: 20)
    addSubview(counter)
    let width = (frame.width - 56 - 14) / 3
    for i in 0..<3 {
      let segment = CALayer()
      segment.frame = CGRect(
        x: 28 + CGFloat(i) * (width + 7), y: frame.height - 34, width: width, height: 3)
      segment.cornerRadius = 1.5
      layer?.addSublayer(segment)
      segments.append(segment)
    }
  }
  required init?(coder: NSCoder) { nil }
  override func draw(_ dirtyRect: NSRect) {
    NSColor(srgbRed: 0.037, green: 0.068, blue: 0.105, alpha: 1).setFill()
    bounds.fill()
    if let art {
      let scale = max(bounds.width / art.size.width, bounds.height / art.size.height)
      let size = CGSize(width: art.size.width * scale, height: art.size.height * scale)
      art.draw(
        in: CGRect(
          x: bounds.midX - size.width / 2, y: bounds.midY - size.height / 2,
          width: size.width, height: size.height), from: .zero,
        operation: .sourceOver, fraction: 1, respectFlipped: true,
        hints: [.interpolation: NSImageInterpolation.high.rawValue])
    }
    NSGradient(
      starting: NSColor.black.withAlphaComponent(0), ending: NSColor.black.withAlphaComponent(0.55))?
      .draw(in: NSRect(x: 0, y: bounds.height - 160, width: bounds.width, height: 160), angle: 90)
  }
  func update(_ count: Int) {
    counter.stringValue = "已开启  \(count) / 3"
    CATransaction.begin()
    CATransaction.setDisableActions(
      !loaded || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion)
    CATransaction.setAnimationDuration(0.34)
    CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .easeOut))
    for (index, segment) in segments.enumerated() {
      segment.backgroundColor =
        index < count
        ? NSColor(srgbRed: 0.49, green: 0.85, blue: 1, alpha: 1).cgColor
        : NSColor(white: 1, alpha: 0.24).cgColor
    }
    CATransaction.commit()
    loaded = true
  }
}

/// Open Settings in front of a normal-level window, never behind a floating HUD.
@MainActor
final class PermissionWindow: NSPanel {
  private let surface = PermissionSurface()
  private let art = PermissionArt(frame: CGRect(x: 0, y: 0, width: 308, height: 464))
  private var rows: [PermissionRow] = []
  private let check: () -> Void
  private let refresh = NSButton()
  private let help = NSButton()
  private var helpPopover: NSPopover?
  private var resetTask: Task<Void, Never>?

  init(jump: @escaping (TerraPermission) -> Void, check: @escaping () -> Void) {
    self.check = check
    super.init(
      contentRect: CGRect(x: 0, y: 0, width: 784, height: 464),
      styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
    title = "Terra 权限设置"
    titleVisibility = .hidden
    titlebarAppearsTransparent = true
    hidesOnDeactivate = false
    isReleasedWhenClosed = false
    isMovableByWindowBackground = true
    isFloatingPanel = false
    level = .normal
    collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
    contentView = surface
    standardWindowButton(.miniaturizeButton)?.isHidden = true
    standardWindowButton(.zoomButton)?.isHidden = true
    surface.addSubview(art)
    surface.label(
      "开启语音控制", in: CGRect(x: 346, y: 42, width: 315, height: 39),
      size: 27, weight: .semibold)
    surface.label(
      "在系统设置中为 Terra 打开以下权限。", in: CGRect(x: 347, y: 86, width: 394, height: 23),
      size: 14, color: .permissionDetail)
    refresh.image = NSImage(systemSymbolName: "arrow.clockwise", accessibilityDescription: "重新检查权限")
    refresh.setAccessibilityLabel("重新检查权限")
    refresh.toolTip = "重新检查权限"
    refresh.imagePosition = .imageOnly
    refresh.bezelStyle = .circular
    refresh.controlSize = .large
    refresh.target = self
    refresh.action = #selector(checkAgain)
    refresh.frame = CGRect(x: 708, y: 40, width: 42, height: 42)
    surface.addSubview(refresh)
    for (index, item) in TerraPermission.allCases.enumerated() {
      let y = CGFloat(index) * 80 + 125
      if index > 0 {
        let line = NSBox(frame: CGRect(x: 387, y: y - 1, width: 357, height: 1))
        line.boxType = .separator
        surface.addSubview(line)
      }
      let row = PermissionRow(item, frame: CGRect(x: 336, y: y, width: 420, height: 79), jump: jump)
      surface.addSubview(row)
      rows.append(row)
    }
    help.title = "授权遇到问题？"
    help.bezelStyle = .rounded
    help.isBordered = false
    help.font = .systemFont(ofSize: 13)
    help.image = NSImage(systemSymbolName: "questionmark.circle", accessibilityDescription: nil)
    help.imagePosition = .imageLeading
    help.contentTintColor = .permissionDetail
    help.target = self
    help.action = #selector(showHelp)
    help.frame = CGRect(x: 344, y: 391, width: 125, height: 36)
    surface.addSubview(help)
    let later = NSButton(title: "稍后设置", target: self, action: #selector(deferSetup))
    later.bezelStyle = .rounded
    later.controlSize = .large
    later.frame = CGRect(x: 638, y: 390, width: 110, height: 38)
    later.keyEquivalent = "\u{1b}"
    surface.addSubview(later)
    initialFirstResponder = rows.first
    center()
  }

  override var canBecomeKey: Bool { true }
  override func cancelOperation(_ sender: Any?) { deferSetup() }
  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
      event.charactersIgnoringModifiers == "w"
    {
      deferSetup()
      return true
    }
    return super.performKeyEquivalent(with: event)
  }
  @objc private func deferSetup() { orderOut(nil) }
  @objc private func checkAgain() {
    check()
    guard isVisible else { return }
    resetTask?.cancel()
    refresh.image = NSImage(systemSymbolName: "checkmark", accessibilityDescription: "已检查")
    resetTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(1))
      if !Task.isCancelled {
        self?.refresh.image = NSImage(
          systemSymbolName: "arrow.clockwise", accessibilityDescription: "重新检查权限")
      }
    }
  }
  func update(_ state: TerraAccess) {
    art.update(3 - state.missing.count)
    for row in rows { row.set(allowed: state.allows(row.permission)) }
  }
  @objc private func showHelp() {
    showError(
      "在「隐私与安全性」中找到 Terra 并打开开关。列表里没有 Terra 时，可点击「＋」添加应用。麦克风需要先在这里点一次「去设置」。\n\n如果更新后开关已开却仍未生效，请退出并重新打开 Terra。仍无效时，可在对应设置中移除旧条目，再添加当前版本。"
    )
  }
  func showError(_ message: String) {
    helpPopover?.close()
    let popover = NSPopover()
    popover.behavior = .transient
    let view = NSViewController()
    let field = NSTextField(wrappingLabelWithString: message)
    field.font = .systemFont(ofSize: 13)
    field.preferredMaxLayoutWidth = 258
    field.frame = NSRect(
      origin: NSPoint(x: 18, y: 16),
      size: CGSize(width: 258, height: ceil(field.fittingSize.height)))
    view.view = NSView(frame: NSRect(x: 0, y: 0, width: 294, height: field.frame.height + 32))
    view.view.addSubview(field)
    popover.contentViewController = view
    helpPopover = popover
    popover.show(relativeTo: help.bounds, of: help, preferredEdge: .maxY)
  }
  func reveal() {
    if !isVisible { center() }
    makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }
}
