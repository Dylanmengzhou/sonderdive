import AppKit

@main @MainActor
enum TextComposerTest {
  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    Task { @MainActor in
      var messages = [String]()
      let box = TextComposer { messages.append($0); return true }
      let panel = VoicePanel(supportsText: true) { event in
        if event == "compose" { box.present(below: NSApp.windows.first { $0 is VoicePanel }!) }
      }
      panel.showPanel()
      panel.update(["phase":"ready"])
      let button = panel.options().items.first { $0.identifier?.rawValue == "compose" }!
      precondition(NSApp.sendAction(button.action!, to: button.target, from: button))
      try? await Task.sleep(for: .milliseconds(180))
      precondition(box.isVisible && box.isKeyWindow && !panel.isKeyWindow)
      let editor = box.firstResponder as! NSTextView
      @MainActor func key(_ code: UInt16, _ flags: NSEvent.ModifierFlags = []) {
        let value = code == 53 ? "\u{1b}" : "\r"
        let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags,
          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: box.windowNumber,
          context: nil, characters: value, charactersIgnoringModifiers: value, isARepeat: false, keyCode: code)!
        editor.keyDown(with: event)
      }
      @MainActor func type(_ s: String) {
        editor.insertText(s, replacementRange: NSRange(location: NSNotFound, length: 0))
      }
      key(36)
      precondition(messages.isEmpty && box.isVisible)
      editor.setMarkedText("pin", selectedRange: NSRange(location: 3, length: 0),
        replacementRange: NSRange(location: NSNotFound, length: 0))
      key(36)
      precondition(messages.isEmpty && box.isVisible)
      editor.unmarkText()
      box.clear()
      type("请看一下当前页面")
      key(36, .shift)
      type("帮我总结三条重点。")
      if CommandLine.arguments.contains("--preview") {
        print(panel.windowNumber, box.windowNumber)
        fflush(stdout)
        try? await Task.sleep(for: .seconds(3))
      }
      key(53)
      precondition(!box.isVisible && messages.isEmpty)
      box.present(below: panel)
      key(36)
      precondition(!box.isVisible && messages == ["请看一下当前页面\n帮我总结三条重点。"])
      box.clear()
      let visible = panel.screen!.visibleFrame
      panel.setFrameOrigin(visible.origin)
      box.present(below: panel)
      let bottom = box.frame.minY
      precondition(visible.contains(box.frame) && bottom > panel.frame.maxY)
      type(String(repeating: "很长的一段话", count: 1500))
      key(36)
      precondition(messages.count == 1 && box.isVisible && box.frame.height <= 204)
      precondition(visible.contains(box.frame) && box.frame.minY == bottom)
      // A visible draft follows the panel without overlapping it or losing focus.
      panel.setFrameOrigin(NSPoint(x: visible.maxX - panel.frame.width, y: visible.maxY - panel.frame.height))
      try? await Task.sleep(for: .milliseconds(80))
      precondition(box.isKeyWindow && box.firstResponder === editor && !editor.string.isEmpty)
      precondition(visible.contains(box.frame) && box.frame.maxY < panel.frame.minY)
      precondition(abs(box.frame.maxX - visible.maxX) <= 9)
      let top = box.frame.maxY
      box.clear()
      precondition(box.frame.maxY == top && box.frame.height == 94)
      box.dismiss()
      panel.orderOut(nil)
      print("Text composer passed")
      app.terminate(nil)
    }
    app.run()
  }
}
