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
  private var top: CGFloat = 0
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
    send.frame = NSRect(x: 372, y: 7, width: 34, height: 34)
    send.isBordered = false
    send.image = NSImage(systemSymbolName: "arrow.up.circle.fill", accessibilityDescription: "发送")
    send.symbolConfiguration = .init(pointSize: 25, weight: .medium)
    send.target = self
    send.action = #selector(sendText)
    send.toolTip = "发送 · 回车"
    for v in [placeholder, scroll, hint, send] as [NSView] { material.addSubview(v) }
  }

  func present(below panel: NSWindow) {
    guard let visible = (panel.screen ?? NSScreen.main)?.visibleFrame else { return }
    top = min(visible.maxY, max(visible.minY + 204, panel.frame.minY + 8))
    let left = max(visible.minX + 8, min(panel.frame.midX - frame.width / 2, visible.maxX - frame.width - 8))
    setFrameOrigin(NSPoint(x: left, y: top - frame.height))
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
    guard let layout = editor.layoutManager, let container = editor.textContainer else { return }
    layout.ensureLayout(for: container)
    let height = min(146, max(36, ceil(max(layout.usedRect(for: container).maxY,
                                          layout.extraLineFragmentRect.maxY)) + 2))
    if frame.height != height + 58 {
      setFrame(NSRect(x: frame.minX, y: top - height - 58, width: frame.width, height: height + 58),
               display: true)
    }
    scroll.frame.size.height = height
    placeholder.setFrameOrigin(NSPoint(x: 16, y: frame.height - 14 - placeholder.frame.height))
  }
  @objc private func sendText() {
    guard !editor.hasMarkedText(), send.isEnabled else { return }
    let text = draft
    if submit(text) { dismiss() }
  }
}
