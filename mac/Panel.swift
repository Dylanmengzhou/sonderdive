import AppKit
import QuartzCore

// The HUD only renders session state and forwards the existing control events.
// Geometry uses screen points. No microphone, screen capture or planner lives here.
private enum PanelPhase: String {
  case boot, ready, starting, listening, speaking, working, result, paused, saving, notice
}

private final class CapsuleGlass: NSView {
  let content = NSView()
  private let material: NSView
  private let rim = CALayer()
  private let rimOverlay = NSView()

  override init(frame: NSRect) {
    if #available(macOS 26, *) {
      let glass = NSGlassEffectView()
      glass.style = .regular
      glass.contentView = content
      material = glass
    } else {
      let blur = NSVisualEffectView()
      blur.blendingMode = .behindWindow
      blur.material = .hudWindow
      blur.state = .active
      blur.wantsLayer = true
      blur.layer?.masksToBounds = true
      blur.addSubview(content)
      material = blur
    }
    super.init(frame: frame)
    wantsLayer = true
    layer?.masksToBounds = false
    layer?.shadowColor = NSColor.black.cgColor
    layer?.shadowRadius = 6
    layer?.shadowOpacity = 0.2
    layer?.shadowOffset = CGSize(width: 0, height: -2)
    addSubview(material)
    rim.borderColor = NSColor.white.withAlphaComponent(0.24).cgColor
    rim.borderWidth = 0.75
    addSubview(rimOverlay)
    rimOverlay.wantsLayer = true
    rimOverlay.layer?.addSublayer(rim)
    setAccessibilityElement(false)
  }
  required init?(coder: NSCoder) { nil }
  override func layout() {
    super.layout()
    material.frame = bounds
    content.frame = bounds
    if #available(macOS 26, *), let glass = material as? NSGlassEffectView {
      glass.cornerRadius = bounds.height / 2
    } else {
      material.layer?.cornerRadius = bounds.height / 2
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layer?.shadowPath = CGPath(
      roundedRect: bounds, cornerWidth: bounds.height / 2, cornerHeight: bounds.height / 2,
      transform: nil)
    rimOverlay.frame = bounds
    rim.frame = bounds
    rim.cornerRadius = bounds.height / 2
    CATransaction.commit()
  }
}

private final class CapsuleButton: NSButton {
  enum Symbol { case play, stop, lock, collapse, keyboard }
  var symbol: Symbol { didSet { if oldValue != symbol { needsDisplay = true } } }
  private var pressSymbol: Symbol?
  var hot = false { didSet { if oldValue != hot { needsDisplay = true } } }
  init(_ symbol: Symbol, label: String) {
    self.symbol = symbol
    super.init(frame: .zero)
    title = ""
    isBordered = false
    focusRingType = .none
    setButtonType(.momentaryChange)
    setAccessibilityLabel(label)
    toolTip = label
    wantsLayer = true
  }
  required init?(coder: NSCoder) { nil }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  // A grant or an asynchronous pause while the mouse is down must not turn
  // a click on the lock or stop control into a new recording.
  override func mouseDown(with event: NSEvent) {
    pressSymbol = symbol
    defer { pressSymbol = nil }
    super.mouseDown(with: event)
  }
  override func sendAction(_ action: Selector?, to target: Any?) -> Bool {
    guard pressSymbol == nil || pressSymbol == symbol else { return false }
    return super.sendAction(action, to: target)
  }
  override func highlight(_ flag: Bool) {
    super.highlight(flag)
    needsDisplay = true
  }
  override func draw(_ dirtyRect: NSRect) {
    let c = CGPoint(x: bounds.midX, y: bounds.midY)
    let scale: CGFloat = isHighlighted ? 0.87 : hot ? 1.04 : 1
    let ink = NSColor.labelColor.withAlphaComponent(isEnabled ? 0.97 : 0.4)
    func square(_ d: CGFloat) -> NSRect {
      let edge = d * scale
      return NSRect(x: c.x - edge / 2, y: c.y - edge / 2, width: edge, height: edge)
    }
    let close = symbol == .collapse
    if hot || isHighlighted || close {
      let fill: NSColor = close ? .windowBackgroundColor : .labelColor
      fill.withAlphaComponent(close ? (hot ? 1 : 0.91) : isHighlighted ? 0.22 : 0.12).setFill()
      NSBezierPath(ovalIn: square(close ? 17 : 21)).fill()
    }
    let name: String
    switch symbol {
    case .stop, .play:
      // Punch out the glyph so the glass shows through in either appearance.
      let circle = NSBezierPath(ovalIn: square(16))
      if symbol == .stop {
        circle.append(NSBezierPath(roundedRect: square(6), xRadius: 1.4, yRadius: 1.4))
      } else {
        func pt(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
          NSPoint(x: c.x + x * scale, y: c.y + y * scale)
        }
        circle.move(to: pt(-2.4, -2.9))
        circle.curve(to: pt(-1.2, -3.6), controlPoint1: pt(-2.4, -3.7), controlPoint2: pt(-1.9, -4))
        circle.line(to: pt(3.5, -0.7))
        circle.curve(to: pt(3.5, 0.7), controlPoint1: pt(4.2, -0.3), controlPoint2: pt(4.2, 0.3))
        circle.line(to: pt(-1.2, 3.6))
        circle.curve(to: pt(-2.4, 2.9), controlPoint1: pt(-1.9, 4), controlPoint2: pt(-2.4, 3.7))
        circle.close()
      }
      circle.windingRule = .evenOdd
      ink.setFill()
      circle.fill()
      return
    case .keyboard: name = "keyboard"
    case .lock: name = "lock.fill"
    case .collapse: name = "xmark"
    }
    let conf = NSImage.SymbolConfiguration(
      pointSize: (close ? 8 : 13) * scale, weight: close ? .bold : .medium
    )
    .applying(.init(paletteColors: [ink]))
    if let icon = NSImage(systemSymbolName: name, accessibilityDescription: nil)?
      .withSymbolConfiguration(conf)
    {
      icon.draw(
        in: NSRect(
          x: c.x - icon.size.width / 2, y: c.y - icon.size.height / 2,
          width: icon.size.width, height: icon.size.height))
    }
  }
}

private final class PanelSurface: NSView {
  weak var owner: VoicePanel?
  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func hitTest(_ point: NSPoint) -> NSView? {
    guard let owner else { return nil }
    return owner.target(convert(point, from: superview))
  }
  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    for a in trackingAreas where a.owner === self { removeTrackingArea(a) }
    addTrackingArea(
      NSTrackingArea(
        rect: .zero, options: [.activeAlways, .inVisibleRect, .mouseEnteredAndExited, .mouseMoved],
        owner: self, userInfo: nil))
  }
  override func mouseEntered(with e: NSEvent) { mouseMoved(with: e) }
  override func mouseMoved(with e: NSEvent) { owner?.hover(convert(e.locationInWindow, from: nil)) }
  override func mouseExited(with e: NSEvent) { owner?.hover(nil) }
  override func mouseDown(with e: NSEvent) { owner?.beginDrag(with: e) }
  override func mouseDragged(with e: NSEvent) { owner?.dragPanel() }
  override func mouseUp(with e: NSEvent) { owner?.endDrag() }
}

@MainActor final class VoicePanel: NSPanel {
  private let surface = PanelSurface()
  private let bubble = CapsuleGlass(frame: .zero)
  private let orb = PanelOrb(frame: .zero)
  private let label = NSTextField(labelWithString: "")
  private let action = CapsuleButton(.play, label: "开始语音")
  private let keyboard = CapsuleButton(.keyboard, label: "文字输入")
  private let supportsText: Bool
  private var textTask = false
  private var busy: Bool { listening || textTask }
  private let closeControl = CapsuleButton(.collapse, label: "收起面板")
  private let sink: (String) -> Void
  private var phase: PanelPhase = .boot
  private(set) var permissionBlocked = false
  private var listening = false, recording = false, hot = false
  private var turns = 0
  private var statusText = "正在准备…", caption = "", notice = ""
  let reply = ReplyCard()
  var updateAvailable = false
  private var item: NSStatusItem?
  private var trackingStart: (mouse: NSPoint, origin: NSPoint, intent: CapsuleButton.Symbol?)?
  private var moved = false
  private var anchor: Anchor = .center
  private enum Anchor { case left, center, right }
  private var captureStatus: String {
    if textTask { return "文字指令 · 正在本机录屏，不开麦" }
    if recording { return listening ? "正在录音和录屏" : "正在保存本机回放" }
    return listening ? "正在准备麦克风及录屏" : "麦克风及录制已关"
  }
  private var reduced: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  private var primaryFrame: NSRect = .zero
  private var historyTitle: String { turns > 0 ? "继续语音" : "开始语音" }
  private var allButtons: [CapsuleButton] { [action, closeControl, keyboard] }
  private var currentScreen: NSScreen? { screen ?? NSScreen.main }

  init(supportsText: Bool = false, sink: @escaping (String) -> Void) {
    self.supportsText = supportsText
    self.sink = sink
    super.init(
      contentRect: NSRect(x: 0, y: 0, width: 396, height: 100),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    title = "Terra"
    isFloatingPanel = true
    hidesOnDeactivate = false
    isReleasedWhenClosed = false
    isOpaque = false
    backgroundColor = .clear
    isMovableByWindowBackground = false
    hasShadow = false
    acceptsMouseMovedEvents = true
    level = .floating
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    contentView = surface
    surface.owner = self
    surface.wantsLayer = true
    for element in [bubble, orb, closeControl] as [NSView] {
      surface.addSubview(element)
    }
    bubble.content.addSubview(label)
    bubble.content.addSubview(action)
    bubble.content.addSubview(keyboard)
    keyboard.toolTip = "文字输入 · ⌃⌥T"
    label.font = .systemFont(ofSize: 11.5, weight: .medium)
    label.alignment = .center
    label.textColor = .labelColor
    label.maximumNumberOfLines = 1
    label.isSelectable = false
    label.isEditable = false
    label.wantsLayer = true
    label.cell?.usesSingleLineMode = true
    label.layer?.masksToBounds = true
    for button in allButtons {
      button.target = self
      button.action = #selector(pressed(_:))
      button.menu = nil
    }
    closeControl.toolTip = "收起到菜单栏，不结束会话"
    surface.setAccessibilityHelp("拖动到屏幕上方两角或居中。右键打开控制菜单。")
    NotificationCenter.default.addObserver(
      self, selector: #selector(screensChanged),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
    place(on: NSScreen.main, animated: false)
    render()
  }
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
  // Handle the orb, capsule and its buttons before AppKit tries to align a
  // contextual menu with the pointer at the very top of the display.
  override func sendEvent(_ event: NSEvent) {
    if event.type == .rightMouseDown ||
      (event.type == .leftMouseDown && event.modifierFlags.contains(.control)),
      surface.hitTest(event.locationInWindow) != nil
    {
      let capsule = convertToScreen(surface.convert(primaryFrame, to: nil))
      showOptions(beside: capsule, on: currentScreen)
      return
    }
    super.sendEvent(event)
  }
  @objc private func screensChanged() {
    reply.dismiss()
    place(on: currentScreen, animated: false)
  }
  private func place(on screen: NSScreen?, animated: Bool) {
    guard let screen else { return }
    let visible = screen.visibleFrame
    let top = min(visible.maxY, screen.frame.maxY - screen.safeAreaInsets.top)
    let x =
      anchor == .left
      ? visible.minX
      : anchor == .right ? visible.maxX - frame.width : visible.midX - frame.width / 2
    let dest = NSRect(
      x: round(x), y: round(top - frame.height), width: frame.width, height: frame.height)
    if animated && !reduced {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.21
        context.timingFunction = CAMediaTimingFunction(name: .easeOut)
        animator().setFrame(dest, display: true)
      }
    } else {
      setFrame(dest, display: true)
    }
  }
  private func centerX(_ width: CGFloat) -> CGFloat {
    switch anchor {
    case .left: return 30 + width / 2
    case .right: return surface.bounds.width - 30 - width / 2
    case .center: return surface.bounds.midX
    }
  }

  func showPanel() {
    if let item {
      NSStatusBar.system.removeStatusItem(item)
      self.item = nil
    }
    hot = false
    orderFrontRegardless()
    render()
  }
  func setPermissionBlocked(_ blocked: Bool) {
    guard permissionBlocked != blocked else { return }
    permissionBlocked = blocked
    reply.dismiss()
    listening = false
    textTask = false
    recording = false
    caption = ""
    statusText = ""
    phase = .ready
    bubble.alphaValue = blocked ? 0.86 : 1
    if blocked && item != nil { showPanel() }
    render()
  }

  func update(_ state: [String: Any]) {
    guard !permissionBlocked else { return }
    textTask = state["typingTask"] as? Bool == true
    listening = state["listening"] as? Bool == true
    recording = state["recording"] as? Bool == true
    turns = max(0, state["turns"] as? Int ?? turns)
    statusText = state["text"] as? String ?? ""
    caption = state["caption"] as? String ?? ""
    phase = (state["phase"] as? String).flatMap(PanelPhase.init(rawValue:)) ?? .notice
    if let info = state["notice"] as? String { notice = info }
    render()
  }

  private var stateTitle: String {
    if permissionBlocked { return "待授权" }
    switch phase {
    case .boot, .ready: return "开始聆听"
    case .starting: return "正在准备…"
    case .saving: return "正在保存…"
    case .speaking, .working:
      if !caption.isEmpty { return caption }
      return phase == .speaking ? "正在聆听" : "正在操作"
    case .listening, .result: return listening ? "正在聆听" : "已完成"
    case .paused: return "已暂停"
    case .notice: return statusText
    }
  }

  private func render() {
    // Change the text and its hit targets together, even during rapid transcripts.
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    label.stringValue = stateTitle.components(separatedBy: .newlines).joined(separator: " ")
    label.lineBreakMode = phase == .speaking ? .byTruncatingHead : .byTruncatingTail
    let inset: CGFloat = 10
    keyboard.isHidden = !supportsText || phase == .saving
    let trailing: CGFloat = phase == .saving ? inset : keyboard.isHidden ? 32 : 60
    let w = min(336, max(96, ceil(label.intrinsicContentSize.width) + inset + trailing + 8))
    let cx = centerX(w)
    let dst = NSRect(x: cx - w / 2, y: 53, width: w, height: 28)
    primaryFrame = dst
    let info =
      permissionBlocked
      ? ["点击打开权限设置"]
      : [
        phase == .result ? stateTitle : statusText, "已记住 \(turns) 轮 · " + captureStatus,
        phase == .boot || phase == .ready ? "" : notice,
      ]
      .filter { !$0.isEmpty }
    surface.toolTip = info.joined(separator: "\n")
    label.setAccessibilityLabel(stateTitle)
    label.setAccessibilityHelp(info.joined(separator: "。"))
    orb.isHidden = !isVisible
    updateOrb()
    action.symbol = permissionBlocked ? .lock : busy ? .stop : .play
    action.isHidden = phase == .saving
    action.isEnabled = !action.isHidden
    let title = permissionBlocked ? "打开权限设置" : busy ? "停止 Esc" : historyTitle
    action.setAccessibilityLabel(title)
    action.toolTip = permissionBlocked ? title :
      busy ? "停止操作并暂停语音 · Esc" : title + " · ⌃⌥空格\n" + notice
    closeControl.isHidden = permissionBlocked || !hot

    let lineHeight = ceil(label.intrinsicContentSize.height)
    bubble.frame = dst
    bubble.layoutSubtreeIfNeeded()
    label.frame = NSRect(
      x: inset, y: 14 - lineHeight / 2, width: w - inset - trailing, height: lineHeight)
    keyboard.frame = NSRect(x: w - 56, y: 0, width: 28, height: 28)
    action.frame = NSRect(x: w - 28, y: 0, width: 28, height: 28)
    orb.frame = NSRect(x: cx - 29, y: 3, width: 58, height: 58)
    closeControl.frame = NSRect(x: dst.minX - 14, y: dst.minY - 10, width: 22, height: 22)
    updateItem()
  }

  private func updateOrb() {
    orb.setState(
      listening: isVisible && listening, speaking: phase == .speaking, working: phase == .working,
      hovered: hot, blocked: permissionBlocked)
  }

  fileprivate func target(_ p: NSPoint) -> NSView? {
    if let b = allButtons.first(where: {
      !$0.isHidden && $0.bounds.contains($0.convert(p, from: surface))
    }) {
      return b
    }
    return inside(p) ? surface : nil
  }
  private func inside(_ p: NSPoint) -> Bool {
    if primaryFrame.insetBy(dx: -3, dy: -3).contains(p) { return true }
    if !orb.isHidden && orb.frame.contains(p) { return true }
    return false
  }
  fileprivate func hover(_ p: NSPoint?) {
    for b in allButtons {
      b.hot = p.map { b.bounds.contains(b.convert($0, from: surface)) } ?? false
    }
    let on =
      p.map { inside($0) || (hot && primaryFrame.insetBy(dx: -17, dy: -12).contains($0)) } ?? false
    if on == hot { return }
    hot = on
    closeControl.isHidden = permissionBlocked || !hot
    updateOrb()
  }
  fileprivate func beginDrag(with event: NSEvent) {
    trackingStart = (NSEvent.mouseLocation, frame.origin, action.isEnabled ? action.symbol : nil)
    moved = false
  }
  fileprivate func dragPanel() {
    guard let start = trackingStart else { return }
    let dx = NSEvent.mouseLocation.x - start.mouse.x
    let dy = NSEvent.mouseLocation.y - start.mouse.y
    if hypot(dx, dy) > 3 { moved = true }
    if moved { setFrameOrigin(NSPoint(x: start.origin.x + dx, y: start.origin.y + dy)) }
  }
  fileprivate func endDrag() {
    guard let start = trackingStart else { return }
    trackingStart = nil
    if moved {
      let p = NSEvent.mouseLocation
      let display = NSScreen.screens.first(where: { $0.frame.contains(p) }) ?? currentScreen
      if let f = display?.visibleFrame {
        anchor = p.x < f.minX + f.width / 3 ? .left : p.x > f.maxX - f.width / 3 ? .right : .center
      }
      hover(nil)
      place(on: display, animated: true)
      render()
    } else if start.intent == action.symbol {
      pressed(action)
    }
  }
  @objc private func pressed(_ sender: NSButton) {
    if sender === keyboard {
      sink("compose")
    } else if sender === closeControl {
      collapse()
    } else if sender === action && action.isEnabled {
      sink(permissionBlocked ? "permissions" : busy ? "stop" : "toggle")
    }
  }
  private func collapse() {
    guard item == nil else { return }
    reply.dismiss()
    let tray = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    guard let b = tray.button else {
      NSStatusBar.system.removeStatusItem(tray)
      return
    }
    b.target = self
    b.action = #selector(trayClicked)
    b.sendAction(on: [.leftMouseUp, .rightMouseUp])
    item = tray
    updateItem()
    hover(nil)
    orb.isHidden = true
    orderOut(nil)
  }
  private func updateItem() {
    guard let b = item?.button else { return }
    b.image = NSImage(
      systemSymbolName: recording ? "mic.fill" : "waveform", accessibilityDescription: "显示 Terra")
    b.contentTintColor = recording ? .systemRed : nil
    b.toolTip = recording ? "Terra 正在录音和录屏 · 点击展开" : "展开 Terra"
  }
  @objc private func trayClicked() {
    if NSApp.currentEvent?.type == .rightMouseUp, let b = item?.button, let window = b.window {
      showOptions(beside: window.convertToScreen(b.convert(b.bounds, to: nil)), on: window.screen)
    } else {
      showPanel()
    }
  }
  @objc private func menuClicked(_ sender: NSMenuItem) {
    guard let name = sender.identifier?.rawValue else { return }
    if name == "replies" { reply.restore(); return }
    if name == "reset" { reply.clearHistory() }
    sink(name)
  }
  func options() -> NSMenu {
    let menu = NSMenu()
    menu.autoenablesItems = false
    func add(_ text: String, _ action: String? = nil, enabled: Bool = true) {
      let entry = NSMenuItem(
        title: text, action: action == nil ? nil : #selector(menuClicked(_:)), keyEquivalent: "")
      entry.target = self
      entry.isEnabled = action != nil && enabled
      if let action { entry.identifier = NSUserInterfaceItemIdentifier(action) }
      menu.addItem(entry)
    }
    if permissionBlocked {
      add("打开权限设置", "permissions")
    } else {
      add("Terra · 已记住 \(turns) 轮")
      add(captureStatus)
      if !notice.isEmpty { add(notice) }
      menu.addItem(.separator())
      if !textTask { add(listening ? "暂停语音" : historyTitle, "toggle", enabled: phase != .saving) }
      add("停止 Esc", "stop", enabled: busy)
      add("查看回复", "replies", enabled: reply.hasHistory)
      add("清空记忆", "reset")
    }
    if supportsText { add("文字输入…   ⌃⌥T", "compose", enabled: phase != .saving) }
    menu.addItem(.separator())
    add("模型设置…", "models")
    #if TERRA_APP
      add(updateAvailable ? "软件更新 · 有新版本…" : "软件更新…", "updates")
    #endif
    add("打开日志文件夹", "logs")
    if !permissionBlocked { add("回放日志", "replay", enabled: !recording && !busy && phase != .saving) }
    menu.addItem(.separator())
    add("退出 Terra", "quit")
    return menu
  }
  // NSMenu uses the top corner in global (bottom-up) screen points. The
  // visible frame excludes the menu bar and Dock, including on other displays.
  static func menuOrigin(beside anchor: NSRect, size: NSSize, visible: NSRect) -> NSPoint {
    let bounds = visible.insetBy(dx: 10, dy: 10)
    let x = max(bounds.minX, min(anchor.midX - size.width / 2, bounds.maxX - size.width))
    var top = min(anchor.minY - 10, bounds.maxY)
    if top - size.height < bounds.minY {
      top = min(bounds.maxY, max(bounds.minY + size.height, anchor.maxY + 10 + size.height))
    }
    return NSPoint(x: x, y: top)
  }
  private func showOptions(beside anchor: NSRect, on screen: NSScreen?) {
    guard let screen = screen ?? NSScreen.main else { return }
    let menu = options()
    let size = menu.size
    var point = Self.menuOrigin(beside: anchor, size: size, visible: screen.visibleFrame)
    if NSApp.userInterfaceLayoutDirection == .rightToLeft { point.x += size.width }
    menu.popUp(positioning: nil, at: point, in: nil)
    hover(nil)
  }
}
