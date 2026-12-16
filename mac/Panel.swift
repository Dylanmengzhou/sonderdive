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
  private let focus = CALayer()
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
    focus.borderColor = NSColor.systemBlue.withAlphaComponent(0.52).cgColor
    focus.borderWidth = 2
    focus.opacity = 0
    rimOverlay.layer?.masksToBounds = false
    rimOverlay.layer?.addSublayer(focus)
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
    focus.frame = bounds.insetBy(dx: -2, dy: -2)
    focus.cornerRadius = focus.frame.height / 2
    CATransaction.commit()
  }
  func focused(_ on: Bool) {
    CATransaction.begin()
    CATransaction.setAnimationDuration(0.14)
    focus.opacity = on ? 1 : 0
    CATransaction.commit()
  }
}

private final class CapsuleButton: NSButton {
  enum Symbol { case mic, stop, collapse }
  let symbol: Symbol
  var locked = false { didSet { needsDisplay = true } }
  var hot = false { didSet { if oldValue != hot { needsDisplay = true } } }
  var large = false { didSet { needsDisplay = true } }
  var active = false { didSet { needsDisplay = true } }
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
    if symbol == .stop {
      let circle = NSBezierPath(ovalIn: square(large ? 24 : 16))
      circle.append(
        NSBezierPath(
          roundedRect: square(large ? 9 : 6), xRadius: large ? 2 : 1.4, yRadius: large ? 2 : 1.4))
      circle.windingRule = .evenOdd
      ink.setFill()
      circle.fill()
      if hot {
        ink.withAlphaComponent(0.12).setFill()
        NSBezierPath(ovalIn: square(large ? 28 : 21)).fill()
      }
      return
    }
    let close = symbol == .collapse
    if hot || isHighlighted || close {
      let fill: NSColor = close ? .windowBackgroundColor : .labelColor
      fill.withAlphaComponent(close ? (hot ? 1 : 0.91) : isHighlighted ? 0.22 : 0.1).setFill()
      NSBezierPath(ovalIn: square(close ? 17 : 24)).fill()
    }
    let name = close ? "xmark" : locked ? "lock.fill" : active ? "mic.fill" : "mic"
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
  override func menu(for event: NSEvent) -> NSMenu? { owner?.options() }
}

@MainActor final class VoicePanel: NSPanel {
  private let surface = PanelSurface()
  private let bubble = CapsuleGlass(frame: .zero)
  private let secondary = CapsuleGlass(frame: .zero)
  private let orb = PanelOrb(frame: .zero)
  private let label = NSTextField(labelWithString: "Terra")
  private let detail = NSTextField(labelWithString: "")
  private let mic = CapsuleButton(.mic, label: "开始语音")
  private let stop = CapsuleButton(.stop, label: "停止 Esc")
  private let closeControl = CapsuleButton(.collapse, label: "收起面板")
  private let sink: (String) -> Void
  private var phase: PanelPhase = .boot
  private(set) var permissionBlocked = false
  private var listening = false, recording = false, expanded = false, hot = false
  private var turns = 0
  private var statusText = "正在准备…", caption = "", notice = ""
  let reply = ReplyCard()
  private var item: NSStatusItem?
  private var trackingStart: (mouse: NSPoint, origin: NSPoint)?
  private var moved = false
  private var anchor: Anchor = .center
  private enum Anchor { case left, center, right }
  private var captureStatus: String {
    if recording { return listening ? "正在录音和录屏" : "正在保存本机回放" }
    return listening ? "正在准备麦克风及录屏" : "麦克风及录制已关"
  }
  private var compact: Bool { (listening || recording) && !expanded }
  private var reduced: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  private var primaryFrame: NSRect = .zero
  private var historyTitle: String { turns > 0 ? "继续语音" : "开始语音" }
  private var allButtons: [CapsuleButton] { [mic, stop, closeControl] }
  private var currentScreen: NSScreen? { screen ?? NSScreen.main }

  init(sink: @escaping (String) -> Void) {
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
    for element in [bubble, secondary, orb, closeControl] as [NSView] {
      surface.addSubview(element)
    }
    for element in [label, mic, stop] as [NSView] { bubble.content.addSubview(element) }
    secondary.content.addSubview(detail)
    for field in [label, detail] {
      field.alignment = .center
      field.textColor = .labelColor
      field.maximumNumberOfLines = 1
      field.lineBreakMode = .byTruncatingTail
      field.isSelectable = false
      field.isEditable = false
      field.wantsLayer = true
    }
    for button in allButtons {
      button.target = self
      button.action = #selector(pressed(_:))
      button.menu = nil
    }
    stop.toolTip = "停止操作并暂停语音 · Esc"
    closeControl.toolTip = "收起到菜单栏，不结束会话"
    surface.setAccessibilityHelp("拖动到屏幕上方两角或居中。右键打开控制菜单。")
    NotificationCenter.default.addObserver(
      self, selector: #selector(screensChanged),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
    place(on: NSScreen.main, animated: false)
    render(animate: false)
  }
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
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
    render(animate: false)
  }
  func setPermissionBlocked(_ blocked: Bool) {
    guard permissionBlocked != blocked else { return }
    permissionBlocked = blocked
    reply.dismiss()
    listening = false
    recording = false
    expanded = false
    caption = ""
    statusText = ""
    phase = .ready
    mic.locked = blocked
    mic.alphaValue = blocked ? 0.68 : 1
    bubble.alphaValue = blocked ? 0.8 : 1
    if blocked && item != nil { showPanel() }
    render(animate: false)
  }

  func update(_ state: [String: Any]) {
    guard !permissionBlocked else { return }
    let wasLive = listening || recording
    listening = state["listening"] as? Bool == true
    recording = state["recording"] as? Bool == true
    turns = max(0, state["turns"] as? Int ?? turns)
    statusText = state["text"] as? String ?? ""
    caption = state["caption"] as? String ?? ""
    phase = (state["phase"] as? String).flatMap(PanelPhase.init(rawValue:)) ?? .notice
    if let info = state["notice"] as? String { notice = info }
    if wasLive != (listening || recording) { expanded = false }
    if !listening || phase == .speaking || phase == .working || phase == .starting {
      reply.dismiss()
    }
    render(animate: isVisible)
  }

  private func render(animate: Bool) {
    let active = listening || recording
    let small = compact
    let speaking = phase == .speaking
    let working = phase == .working
    let showDetail = !small && (active || phase == .notice || phase == .paused)
    let state: String
    switch phase {
    case .boot: state = "正在准备…"
    case .ready: state = "已就绪"
    case .starting: state = "正在准备…"
    case .saving: state = "正在保存…"
    case .speaking: state = "正在聆听"
    case .listening: state = "正在聆听"
    case .working: state = "正在操作"
    case .paused: state = "已暂停"
    case .result: state = "正在聆听"
    case .notice: state = statusText
    }
    let placeholder = !small && (!active || caption.isEmpty)
    let primary: String
    if small {
      primary = (speaking || working) && !caption.isEmpty ? caption : state
    } else if active && !caption.isEmpty {
      primary = caption
    } else {
      primary = permissionBlocked ? "Terra  ·  待授权" : "Terra"
    }
    label.stringValue = primary
    label.font = .systemFont(ofSize: small ? 11.5 : 14, weight: placeholder ? .semibold : .medium)
    label.alignment = small ? .center : .left
    label.lineBreakMode = speaking ? .byTruncatingHead : .byTruncatingTail
    label.alphaValue = permissionBlocked ? 0.68 : placeholder ? 0.8 : 1
    detail.stringValue =
      recording && listening && phase != .notice && phase != .result
      ? state + " · 录音录屏中" : state
    detail.font = .systemFont(ofSize: 12, weight: .medium)
    let h: CGFloat = small ? 28 : 36
    let w: CGFloat = small ? min(336, max(88, ceil(label.intrinsicContentSize.width) + 38)) : 244
    let cx = centerX(w)
    let pad: CGFloat = small ? 8 : 12
    let secondaryWidth = min(336, max(58, ceil(detail.intrinsicContentSize.width) + 24))
    let dst = NSRect(x: cx - w / 2, y: small ? 53 : 12, width: w, height: h)
    let scx = centerX(secondaryWidth)
    let sub = NSRect(x: scx - secondaryWidth / 2, y: 54, width: secondaryWidth, height: 28)
    primaryFrame = dst
    let oldSmall = !orb.isHidden
    let switching = animate && oldSmall != small
    if switching { hover(nil) }
    let speed: Double = !animate || reduced ? 0 : switching ? 0.27 : 0.15
    let info =
      permissionBlocked
      ? ["点击打开权限设置"]
      : [
        phase == .result ? state : statusText, "已记住 \(turns) 轮 · " + captureStatus,
        phase == .boot || phase == .ready ? "" : notice,
      ]
      .filter { !$0.isEmpty }
    surface.toolTip = info.joined(separator: "\n")
    label.setAccessibilityLabel(primary)
    label.setAccessibilityHelp(info.joined(separator: "。"))
    orb.isHidden = !small || !isVisible
    orb.setState(
      listening: small && isVisible && listening, speaking: speaking, working: working, hovered: hot
    )
    secondary.isHidden = !showDetail
    detail.isHidden = !showDetail
    mic.isHidden = small
    mic.active = listening
    mic.isEnabled = phase != .saving
    stop.isHidden = !active
    stop.large = !small
    stop.isEnabled = listening
    let toggleTitle = permissionBlocked ? "打开权限设置" : listening ? "暂停语音" : historyTitle
    mic.setAccessibilityLabel(toggleTitle)
    mic.toolTip = permissionBlocked ? toggleTitle : toggleTitle + " · ⌃⌥空格\n" + notice
    closeControl.isHidden = permissionBlocked || !hot
    bubble.focused(!small && hot)
    let left = pad
    let right = w - (small ? 23 : active ? 67 : 40)
    let lineHeight = ceil(label.intrinsicContentSize.height)
    let textFrame = NSRect(
      x: left, y: h / 2 - lineHeight / 2, width: right - left, height: lineHeight)
    let micFrame = NSRect(x: w - (active ? 62 : 32), y: h / 2 - 14, width: 28, height: 28)
    let stopFrame = NSRect(x: w - (small ? 28 : 32), y: h / 2 - 14, width: 28, height: 28)
    let closeFrame = NSRect(x: dst.minX - 14, y: dst.minY - 10, width: 22, height: 22)
    NSAnimationContext.runAnimationGroup { context in
      context.duration = speed
      context.timingFunction = CAMediaTimingFunction(name: .easeOut)
      func set(_ view: NSView, _ rect: NSRect) {
        guard view.frame != rect else { return }
        if speed > 0 && !view.isHiddenOrHasHiddenAncestor && view.frame != .zero {
          view.animator().frame = rect
        } else {
          view.frame = rect
        }
      }
      set(bubble, dst)
      set(label, textFrame)
      set(orb, NSRect(x: cx - 29, y: 3, width: 58, height: 58))
      set(mic, micFrame)
      set(stop, stopFrame)
      set(closeControl, closeFrame)
      set(secondary, sub)
      set(
        detail,
        NSRect(origin: .zero, size: sub.size).insetBy(
          dx: 10, dy: (sub.height - ceil(detail.intrinsicContentSize.height)) / 2)
      )
    }
    if switching && speed > 0 {
      let appear = CABasicAnimation(keyPath: "transform.scale")
      appear.fromValue = 0.6
      appear.toValue = 1
      appear.duration = speed
      appear.timingFunction = CAMediaTimingFunction(name: .easeOut)
      if small { orb.layer?.add(appear, forKey: "appear") }
    }
    updateItem()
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
    if !secondary.isHidden && secondary.frame.contains(p) { return true }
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
    bubble.focused(hot && !compact)
    orb.setState(
      listening: compact && listening, speaking: phase == .speaking, working: phase == .working,
      hovered: hot)
  }
  fileprivate func beginDrag(with event: NSEvent) {
    if event.modifierFlags.contains(.control) {
      showOptions(at: event)
      return
    }
    trackingStart = (NSEvent.mouseLocation, frame.origin)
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
    guard trackingStart != nil else { return }
    trackingStart = nil
    if moved {
      let p = NSEvent.mouseLocation
      let display = NSScreen.screens.first(where: { $0.frame.contains(p) }) ?? currentScreen
      if let f = display?.visibleFrame {
        anchor = p.x < f.minX + f.width / 3 ? .left : p.x > f.maxX - f.width / 3 ? .right : .center
      }
      hover(nil)
      place(on: display, animated: true)
      render(animate: true)
    } else if permissionBlocked {
      sink("permissions")
    } else if listening {
      expanded.toggle()
      render(animate: true)
    } else {
      showOptions(at: NSApp.currentEvent)
    }
  }
  @objc private func pressed(_ sender: NSButton) {
    if sender === closeControl {
      collapse()
    } else if sender === stop {
      sink("stop")
    } else if sender === mic {
      sink(permissionBlocked ? "permissions" : "toggle")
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
    if NSApp.currentEvent?.type == .rightMouseUp, let b = item?.button {
      options().popUp(positioning: nil, at: NSPoint(x: 0, y: b.bounds.height), in: b)
    } else {
      showPanel()
    }
  }
  @objc private func menuClicked(_ sender: NSMenuItem) {
    if let name = sender.identifier?.rawValue { sink(name) }
  }
  fileprivate func options() -> NSMenu {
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
      menu.addItem(.separator())
      add("退出 Terra", "quit")
      return menu
    }
    add("Terra · 已记住 \(turns) 轮")
    add(captureStatus)
    if !notice.isEmpty { add(notice) }
    menu.addItem(.separator())
    add(listening ? "暂停语音" : historyTitle, "toggle", enabled: phase != .saving)
    add("停止 Esc", "stop", enabled: listening)
    add("回放日志", "replay", enabled: !recording && !listening)
    add("清空记忆", "reset")
    menu.addItem(.separator())
    add("退出 Terra", "quit")
    return menu
  }
  fileprivate func showOptions(at event: NSEvent?) {
    if let event { NSMenu.popUpContextMenu(options(), with: event, for: surface) }
  }
}
