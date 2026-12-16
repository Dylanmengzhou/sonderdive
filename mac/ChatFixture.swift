import AppKit

func emit(_ event: String) {
  print(event)
  fflush(stdout)
}

// Offline AppKit fixture. All conversations live only for this process.
final class Chat: NSObject, NSApplicationDelegate, NSSearchFieldDelegate {
  let people = ["张伟", "李明", "王小红", "陈雨", "赵一凡"]
  let window = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 800, height: 480),
    styleMask: [.titled, .closable], backing: .buffered, defer: false)
  let search = NSSearchField(frame: NSRect(x: 16, y: 392, width: 192, height: 30))
  let pane = NSView(frame: NSRect(x: 224, y: 0, width: 576, height: 480))
  let title = NSTextField(labelWithString: "")
  let field = NSTextField(frame: NSRect(x: 20, y: 22, width: 438, height: 34))
  let transcript = NSTextField(wrappingLabelWithString: "")
  var rows: [NSButton] = []
  var selected: String?
  var messages: [String: [String]] = [:]
  var drafts: [String: String] = [:]

  func applicationDidFinishLaunching(_ notification: Notification) {
    window.title = "消息 · 本地模拟"
    window.animationBehavior = .none
    window.isReleasedWhenClosed = false
    let root = window.contentView!
    let heading = NSTextField(labelWithString: "联系人")
    heading.frame = NSRect(x: 16, y: 434, width: 192, height: 30)
    heading.font = .systemFont(ofSize: 21, weight: .semibold)
    root.addSubview(heading)
    search.placeholderString = "搜索"
    search.setAccessibilityLabel("搜索")
    search.font = .systemFont(ofSize: 17)
    search.delegate = self
    search.target = self
    search.action = #selector(filter)
    root.addSubview(search)

    for name in people {
      let row = NSButton(title: name, target: self, action: #selector(choose(_:)))
      row.isBordered = false
      row.font = .systemFont(ofSize: 19, weight: .medium)
      row.frame.size = NSSize(width: 192, height: 50)
      row.wantsLayer = true
      row.layer?.cornerRadius = 8
      rows.append(row)
      root.addSubview(row)
    }
    filter()
    pane.wantsLayer = true
    pane.layer?.backgroundColor = NSColor.textBackgroundColor.cgColor
    root.addSubview(pane)
    title.frame = NSRect(x: 22, y: 427, width: 520, height: 32)
    title.font = .systemFont(ofSize: 21, weight: .semibold)
    pane.addSubview(title)
    let divider = NSBox(frame: NSRect(x: 0, y: 414, width: 576, height: 1))
    divider.boxType = .separator
    pane.addSubview(divider)
    transcript.frame = NSRect(x: 22, y: 90, width: 532, height: 300)
    transcript.alignment = .right
    transcript.font = .systemFont(ofSize: 18)
    transcript.textColor = .systemBlue
    pane.addSubview(transcript)
    field.placeholderString = "输入消息"
    field.font = .systemFont(ofSize: 18)
    field.usesSingleLineMode = true
    field.delegate = self
    field.target = self
    field.action = #selector(send)
    pane.addSubview(field)
    let button = NSButton(title: "发送", target: self, action: #selector(send))
    button.frame = NSRect(x: 470, y: 22, width: 86, height: 34)
    button.bezelStyle = .regularSquare
    button.font = .systemFont(ofSize: 17, weight: .medium)
    pane.addSubview(button)
    pane.isHidden = true

    let menu = NSMenu()
    let appMenu = NSMenu()
    menu.addItem(withTitle: "消息", action: nil, keyEquivalent: "").submenu = appMenu
    appMenu.addItem(
      withTitle: "退出", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    let edit = NSMenu()
    menu.addItem(withTitle: "编辑", action: nil, keyEquivalent: "").submenu = edit
    edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    edit.addItem(withTitle: "搜索", action: #selector(focusSearch), keyEquivalent: "f").target = self
    NSApp.mainMenu = menu
    window.center()
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(search)
    NSApp.activate(ignoringOtherApps: true)
    emit("ready")
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

  @objc func focusSearch() {
    window.makeFirstResponder(search)
    search.selectText(nil)
    if CommandLine.arguments.contains("--events") { emit("focused") }
  }

  @objc func filter() {
    let query = search.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    var y = 328
    for row in rows {
      row.isHidden = !query.isEmpty && !row.title.localizedCaseInsensitiveContains(query)
      if row.isHidden { continue }
      row.frame.origin = NSPoint(x: 16, y: y)
      row.layer?.backgroundColor =
        row.title == selected
        ? NSColor.controlAccentColor.withAlphaComponent(0.2).cgColor : NSColor.clear.cgColor
      y -= 56
    }
  }

  @objc func choose(_ row: NSButton) {
    let name = row.title
    selected = name
    title.stringValue = name
    pane.isHidden = false
    field.stringValue = drafts[name] ?? ""
    transcript.stringValue = (messages[name] ?? []).joined(separator: "\n\n")
    filter()
    window.makeFirstResponder(field)
    emit("selected:" + name)
  }

  func controlTextDidChange(_ note: Notification) {
    if note.object as? NSTextField === search {
      if CommandLine.arguments.contains("--events") { emit("query:" + search.stringValue) }
      filter()
      return
    }
    guard let name = selected else { return }
    drafts[name] = field.stringValue
    emit("draft:" + field.stringValue)
  }

  @objc func send() {
    guard let name = selected else { return }
    let text = field.stringValue
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
    messages[name, default: []].append(text)
    transcript.stringValue = messages[name]!.joined(separator: "\n\n")
    drafts[name] = nil
    field.stringValue = ""
    window.makeFirstResponder(field)
    emit("sent:" + name + ":" + text)
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let chat = Chat()
app.delegate = chat
app.run()
