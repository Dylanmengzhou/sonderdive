import AppKit

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let w = NSWindow(
  contentRect: NSRect(x: 0, y: 0, width: 640, height: 380), styleMask: [.titled, .closable],
  backing: .buffered, defer: false)
w.title = "Terra Voice · 本机测试"
let status = NSTextField(labelWithString: "所有灯均已关闭")
status.frame = NSRect(x: 40, y: 245, width: 560, height: 55)
status.alignment = .center
status.font = .systemFont(ofSize: 28, weight: .semibold)
w.contentView!.addSubview(status)
final class Lights: NSObject {
  @objc func light(_ b: NSButton) {
    status.stringValue = b.title + "已开启"
    print("hit:" + b.title)
    fflush(stdout)
  }
}
let listener = Lights()
let choices = ["厨房", "阳台", "卧室"].shuffled()
let changing = CommandLine.arguments.contains("--changing")
var buttons = [NSButton]()
for (i, name) in choices.enumerated() {
  let b = NSButton(title: name, target: listener, action: #selector(Lights.light(_:)))
  b.bezelStyle = .regularSquare
  b.frame = NSRect(x: 36 + 195 * i, y: 120, width: 178, height: 72)
  b.font = .systemFont(ofSize: 22)
  buttons.append(b)
  w.contentView!.addSubview(b)
}
let field = NSTextField(frame: NSRect(x: 36, y: 35, width: 568, height: 46))
field.placeholderString = "在这里输入文字"
field.font = .systemFont(ofSize: 20)
w.contentView!.addSubview(field)
w.center()
w.makeKeyAndOrderFront(nil)
w.makeFirstResponder(field)
app.activate(ignoringOtherApps: true)
if changing {
  // A local test can rotate the controls while audio is streaming.
  FileHandle.standardInput.readabilityHandler = { pipe in
    let chunk = pipe.availableData
    if chunk.isEmpty { pipe.readabilityHandler = nil; return }
    DispatchQueue.main.async {
      let updated = Array(choices.dropFirst()) + [choices[0]]
      for (button, name) in zip(buttons, updated) { button.title = name }
      status.stringValue = "房间顺序已调整"
      print("rightmost:" + updated.last!)
      fflush(stdout)
    }
  }
}
print("ready")
fflush(stdout)
app.run()
