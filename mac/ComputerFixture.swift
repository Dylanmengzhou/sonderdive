// Independent local receiver for verify-computer-native.js. No event posting.
// Report only control state and test geometry, never keyboard contents.
import AppKit

func report(_ event: String, _ data: [String: Any] = [:]) {
  var message = data
  message["event"] = event
  guard var bytes = try? JSONSerialization.data(withJSONObject: message) else { exit(1) }
  bytes.append(10)
  FileHandle.standardOutput.write(bytes)
}

let app = NSApplication.shared
let prior = NSWorkspace.shared.frontmostApplication
let window = NSWindow(
  contentRect: NSRect(x: 0, y: 0, width: 552, height: 292), styleMask: [.titled],
  backing: .buffered, defer: false)
let precision = CommandLine.arguments.contains("--precision")
let targets =
  precision
  ? [
    CGPoint(x: 270, y: 146), CGPoint(x: 276, y: 140), CGPoint(x: 282, y: 146),
    CGPoint(x: 276, y: 152), CGPoint(x: 270, y: 146),
  ] : [CGPoint(x: 78, y: 184), CGPoint(x: 262, y: 86), CGPoint(x: 470, y: 188)]
var ready = false
var stopped = false
func stop() {
  if !stopped { report("abort") }
  stopped = true
}

final class Pad: NSView {
  override var acceptsFirstResponder: Bool { true }
  override var isFlipped: Bool { true }
  private let path = NSBezierPath()
  private var phase = 0
  private var intermediate = 0
  private var next = 1

  override func draw(_ dirty: NSRect) {
    (phase == 4 ? NSColor.systemGreen : NSColor.windowBackgroundColor).setFill()
    bounds.fill()
    NSColor.systemBlue.setStroke()
    path.lineWidth = 6
    path.stroke()
  }

  override func mouseDown(with event: NSEvent) {
    let p = convert(event.locationInWindow, from: nil)
    guard !stopped, phase == 0,
      hypot(p.x - targets[0].x, p.y - targets[0].y) < (precision ? 2.75 : 6)
    else {
      return stop()
    }
    path.move(to: p)
    phase = 1
  }

  override func mouseDragged(with event: NSEvent) {
    let p = convert(event.locationInWindow, from: nil)
    guard !stopped, phase == 1, bounds.contains(p) else { return stop() }
    if precision {
      // Count in-order motion samples, including closure before mouse-up.
      // Seeing the same down/up location alone would also match a click.
      if next < targets.count && hypot(p.x - targets[next].x, p.y - targets[next].y) < 2.75 {
        next += 1
      }
      intermediate += 1
    } else if p.x > targets[0].x + 12 && p.x < targets[2].x - 12 && p.y < 164 {
      intermediate += 1
    }
    path.line(to: p)
    needsDisplay = true
  }

  override func mouseUp(with event: NSEvent) {
    let p = convert(event.locationInWindow, from: nil)
    guard !stopped, phase == 1, intermediate >= 2, let end = targets.last,
      hypot(p.x - end.x, p.y - end.y) < (precision ? 2.75 : 6)
    else { return stop() }
    phase = 2
    report("drag", ["samples": intermediate, "waypoints": next])
  }

  override func keyDown(with event: NSEvent) {
    guard !stopped else { return }
    if phase == 2 && event.characters == "v" {
      phase = 3
      report("type")
    } else if phase == 3 && event.keyCode == 123 {
      phase = 4
      needsDisplay = true
      report("key")
    } else {
      stop()
    }
  }
}

let pad = Pad(frame: window.contentView!.bounds)
func check() {
  guard !stopped, app.isActive, window.isKeyWindow, window.firstResponder === pad,
    let primary = NSScreen.screens.first, let screen = window.screen,
    let display = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")]
      as? CGDirectDisplayID,
    screen.visibleFrame.contains(window.frame),
    NSEvent.modifierFlags.intersection([.control, .option, .command, .shift]).isEmpty,
    NSEvent.pressedMouseButtons == 0
  else { return stop() }

  let bounds = CGDisplayBounds(display)
  func cocoa(_ p: CGPoint) -> CGPoint {
    window.convertPoint(toScreen: pad.convert(p, to: nil))
  }
  // Verify the entire path and its rounding margin are over the test view.
  // No event target is derived from a user's UI or from the keyboard.
  for (a, b) in zip(targets, targets.dropFirst()) {
    for i in 0...64 {
      let t = CGFloat(i) / 64
      let pt = cocoa(CGPoint(x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y)))
      guard NSWindow.windowNumber(at: pt, belowWindowWithWindowNumber: 0) == window.windowNumber
      else { return stop() }
    }
  }
  let path = targets.map { p -> [CGFloat] in
    let q = cocoa(p)
    return [q.x - bounds.minX, primary.frame.maxY - q.y - bounds.minY]
  }
  report(
    "geometry",
    [
      "window": window.windowNumber, "displayID": display, "width": bounds.width,
      "height": bounds.height, "path": path,
    ])
}

app.setActivationPolicy(.regular)
window.isMovable = false
window.animationBehavior = .none
window.title = "Terra · 本机输入测试 · Esc 终止"
window.contentView = pad
window.center()
window.makeKeyAndOrderFront(nil)
window.makeFirstResponder(pad)
let monitor = NSEvent.addLocalMonitorForEvents(matching: [
  .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel, .leftMouseDragged,
  .leftMouseUp,
]) { event in
  guard event.cgEvent?.getIntegerValueField(.eventSourceUserData) == 94_512_876 else {
    stop()
    return nil
  }
  return event
}
let watcher = NotificationCenter.default.addObserver(
  forName: NSWindow.didResignKeyNotification, object: window, queue: .main
) { _ in if ready { stop() } }

func announce(_ remaining: Int) {
  if app.isActive && window.isKeyWindow {
    ready = true
    report("ready")
  } else if remaining == 0 {
    stop()
  } else {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { announce(remaining - 1) }
  }
}

DispatchQueue.global().async {
  while let command = readLine() {
    if command != "check" { break }
    DispatchQueue.main.async { check() }
  }
  DispatchQueue.main.async {
    ready = false
    if app.isActive, let prior, !prior.isTerminated { prior.activate(options: []) }
    app.terminate(nil)
  }
}
app.activate(ignoringOtherApps: true)
DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { announce(50) }
app.run()
