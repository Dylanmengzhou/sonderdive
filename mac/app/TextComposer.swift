import AppKit

private final class CommandEditor: NSTextView {
  var submit: () -> Void = {}
  var dismiss: () -> Void = {}

  override func keyDown(with event: NSEvent) {
    // Let the input method handle conversion, candidate selection and cancellation.
    guard !hasMarkedText() else { super.keyDown(with: event); return }
    switch event.keyCode {
    case 36, 76:
      if event.modifierFlags.contains(.shift) { insertNewline(nil) }
      else { submit() }
    case 53: dismiss()
    default: super.keyDown(with: event)
    }
  }

  // A nonactivating panel can be key while another app still owns the menu bar.
  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    let flags = event.modifierFlags.intersection([.command, .control, .option, .shift])
    if flags == .command {
      switch event.charactersIgnoringModifiers?.lowercased() {
      case "a": selectAll(nil)
      case "c": copy(nil)
      case "x": cut(nil)
      case "v": pasteAsPlainText(nil)
      case "z": undoManager?.undo()
      default: return super.performKeyEquivalent(with: event)
      }
      return true
    }
    return super.performKeyEquivalent(with: event)
  }
}

/// Key only while editing. The current app remains the target after submission.
@MainActor final class TextComposer: NSPanel, NSTextViewDelegate {
  private let editor = CommandEditor()
  private let scroll = NSScrollView()
  private let placeholder = NSTextField(labelWithString: "输入问题或操作指令…")
  private let hint = NSTextField(labelWithString: "")
  private let send = NSButton()
  private let submit: (String) -> Bool
  private weak var panel: NSWindow?
  private var draft: String { editor.string.trimmingCharacters(in: .whitespacesAndNewlines) }

  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }

  init(submit: @escaping (String) -> Bool) {
    self.submit = submit
    super.init(contentRect: NSRect(x: 0, y: 0, width: 416, height: 94),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    title = "Terra 文字输入"
    isFloatingPanel = true
    hidesOnDeactivate = false
    isReleasedWhenClosed = false
    isOpaque = false
    backgroundColor = .clear
    hasShadow = true
    level = .floating
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    let material = NSVisualEffectView(frame: NSRect(origin: .zero, size: frame.size))
    material.material = .popover
    material.state = .active
    material.wantsLayer = true
    material.layer?.cornerRadius = 18
    material.layer?.masksToBounds = true
    material.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
    material.layer?.borderWidth = 0.75
    contentView = material
    scroll.drawsBackground = false
    scroll.hasVerticalScroller = false
    scroll.frame = NSRect(x: 16, y: 44, width: 384, height: 36)
    scroll.autoresizingMask = .width
    editor.frame = NSRect(origin: .zero, size: scroll.contentSize)
    editor.isRichText = false
    editor.isAutomaticQuoteSubstitutionEnabled = false
    editor.isAutomaticDashSubstitutionEnabled = false
    editor.isAutomaticTextReplacementEnabled = false
    editor.isContinuousSpellCheckingEnabled = false
    editor.isAutomaticSpellingCorrectionEnabled = false
    editor.allowsUndo = true
    editor.drawsBackground = false
    editor.font = .systemFont(ofSize: 15)
    editor.textColor = .labelColor
    editor.insertionPointColor = .labelColor
    editor.isVerticallyResizable = true
    editor.isHorizontallyResizable = false
    editor.autoresizingMask = [.width]
    editor.textContainer?.widthTracksTextView = true
    editor.textContainer?.lineFragmentPadding = 0
    editor.delegate = self
    editor.setAccessibilityLabel("文字指令")
    editor.submit = { [weak self] in self?.sendText() }
    editor.dismiss = { [weak self] in self?.dismiss() }
    scroll.documentView = editor
    placeholder.font = editor.font
    placeholder.textColor = .placeholderTextColor
    placeholder.sizeToFit()
    hint.font = .systemFont(ofSize: 11)
    hint.textColor = .secondaryLabelColor
    hint.frame = NSRect(x: 16, y: 15, width: 340, height: 16)
    hint.autoresizingMask = .width
    send.frame = NSRect(x: 372, y: 7, width: 34, height: 34)
    send.autoresizingMask = .minXMargin
    send.isBordered = false
    send.image = NSImage(systemSymbolName: "arrow.up.circle.fill", accessibilityDescription: "发送")
    send.symbolConfiguration = .init(pointSize: 25, weight: .medium)
    send.target = self
    send.action = #selector(sendText)
    send.toolTip = "发送 · 回车"
    for v in [placeholder, scroll, hint, send] as [NSView] { material.addSubview(v) }
    NotificationCenter.default.addObserver(self, selector: #selector(reposition(_:)),
      name: NSWindow.didMoveNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(reposition(_:)),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
  }

  func present(below panel: NSWindow) {
    self.panel = panel
    refresh()
    makeKeyAndOrderFront(nil)
    makeFirstResponder(editor)
    editor.scrollRangeToVisible(editor.selectedRange())
  }
  func dismiss() { orderOut(nil) }
  override func resignKey() {
    super.resignKey()
    if isVisible { orderOut(nil) }
  }
  func clear() {
    editor.string = ""
    editor.undoManager?.removeAllActions()
    refresh()
  }
  func textDidChange(_ notification: Notification) { refresh() }
  private func refresh() {
    let tooLong = editor.string.unicodeScalars.count > 8192
    send.isEnabled = !draft.isEmpty && !tooLong
    send.contentTintColor = send.isEnabled ? .controlAccentColor : .tertiaryLabelColor
    placeholder.isHidden = !editor.string.isEmpty
    hint.stringValue = tooLong ? "最多输入 8192 个字符" : "执行时本机录屏，不开麦   ·   ⇧ 回车换行   ·   Esc 收起"
    hint.textColor = tooLong ? .systemRed : .secondaryLabelColor
    layoutEditor()
  }
  @objc private func reposition(_ note: Notification) {
    guard isVisible, note.name != NSWindow.didMoveNotification || note.object as? NSWindow === panel else { return }
    layoutEditor()
  }
  private func layoutEditor() {
    guard let panel, let screen = panel.screen ?? NSScreen.main,
      let layout = editor.layoutManager, let container = editor.textContainer else { return }
    let bounds = screen.visibleFrame.insetBy(dx: 8, dy: 8)
    let width = min(416, bounds.width)
    if frame.width != width { setContentSize(NSSize(width: width, height: frame.height)) }
    let left = max(bounds.minX, min(panel.frame.midX - width / 2, bounds.maxX - width))
    // Choose the side for the fully expanded draft, so typing never flips the editor.
    let below = panel.frame.minY - 4 - bounds.minY
    let above = bounds.maxY - panel.frame.maxY - 4
    let maxHeight: CGFloat = 204
    let down = below >= maxHeight || below >= above
    layout.ensureLayout(for: container)
    let textHeight = ceil(max(layout.usedRect(for: container).maxY, layout.extraLineFragmentRect.maxY)) + 2
    let height = max(94, min(textHeight + 58, maxHeight, max(below, above)))
    let y = down ? panel.frame.minY - 4 - height : panel.frame.maxY + 4
    let rect = NSRect(x: left, y: max(bounds.minY, min(y, bounds.maxY - height)), width: width, height: height)
    if frame != rect { setFrame(rect, display: true) }
    scroll.frame.size.height = height - 58
    placeholder.setFrameOrigin(NSPoint(x: 16, y: frame.height - 14 - placeholder.frame.height))
  }
  @objc private func sendText() {
    guard !editor.hasMarkedText(), send.isEnabled else { return }
    let text = draft
    if submit(text) { dismiss() }
  }
}
