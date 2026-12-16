import AppKit

// A gesture is tied to the display in the observed JPEG, not to the current
// mouse location. Quartz coordinates already have a top-left origin in points.
private func integer(_ value: Any?) throws -> Int {
  guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
    let number = number as? Int
  else { throw Issue("电脑动作需要整数参数") }
  return number
}

private struct ComputerScreen {
  let id: CGDirectDisplayID
  let bounds: CGRect
  let width, height: Int
  let pid: Int

  init(_ request: Obj) throws {
    guard let display = CGDirectDisplayID(exactly: try integer(request["displayID"])),
      CGDisplayIsActive(display) != 0
    else { throw Issue("显示器已断开") }
    id = display
    bounds = CGDisplayBounds(display)
    width = try integer(request["width"])
    height = try integer(request["height"])
    pid = try integer(request["pid"])
    guard width > 0, height > 0, pid > 0, !bounds.isEmpty else {
      throw Issue("无效的屏幕画面")
    }
  }

  func point(_ xValue: Any?, _ yValue: Any?) throws -> CGPoint {
    let x = try integer(xValue)
    let y = try integer(yValue)
    guard (0..<width).contains(x), (0..<height).contains(y) else {
      throw Issue("鼠标坐标超出画面")
    }
    let location = CGPoint(
      x: bounds.minX + CGFloat(x) * bounds.width / CGFloat(width),
      y: bounds.minY + CGFloat(y) * bounds.height / CGFloat(height))
    guard bounds.contains(location) else { throw Issue("鼠标坐标超出屏幕") }
    return location
  }

  @MainActor func check() throws {
    guard CGDisplayIsActive(id) != 0, CGDisplayBounds(id) == bounds,
      Int(try foreground().processIdentifier) == pid
    else { throw Issue("显示器或前台应用已切换，请重新观察") }
  }
}

// macOS virtual keys describe physical positions. Arbitrary Unicode text is
// sent independently of this map. Key chords need no app-specific handlers.
private struct ComputerKey {
  let code: CGKeyCode
  var flags = CGEventFlags()

  private static let codes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
    "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "enter": 36, "return": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
    ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "delete": 51, "backspace": 51, "escape": 53, "esc": 53, "help": 114, "home": 115,
    "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "f13": 105, "f14": 107, "f15": 113, "f16": 106, "f17": 64, "f18": 79,
    "f19": 80, "f20": 90,
  ]
  private static let shifted: [String: String] = [
    "~": "`", "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7",
    "*": "8", "(": "9", ")": "0", "_": "-", "plus": "=", "{": "[", "}": "]", "|": "\\",
    ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/",
  ]

  init(_ chord: String) throws {
    var chord = chord.lowercased().filter { !$0.isWhitespace }
    if chord == "+" || chord.hasSuffix("++") { chord = String(chord.dropLast()) + "plus" }
    var parts = chord.split(separator: "+", omittingEmptySubsequences: false)
    guard let last = parts.popLast() else { throw Issue("缺少按键") }
    for name in parts {
      switch name {
      case "command", "cmd", "meta": flags.insert(.maskCommand)
      case "control", "ctrl": flags.insert(.maskControl)
      case "alt", "opt", "option": flags.insert(.maskAlternate)
      case "shift": flags.insert(.maskShift)
      case "fn", "function": flags.insert(.maskSecondaryFn)
      default: throw Issue("修饰键无法识别")
      }
    }
    var key = String(last)
    if let base = Self.shifted[key] {
      flags.insert(.maskShift)
      key = base
    }
    guard let code = Self.codes[key] else { throw Issue("按键无法识别") }
    self.code = code
  }
}

// Reserve a generation in the bridge before enqueueing the main-actor task.
// An emergency stop must cancel queued work as well as a mouse button held now.
@MainActor private(set) var computerInputEpoch: UInt64 = 0
@MainActor private var currentInput: ComputerGesture?

@MainActor func cancelComputerInput() {
  computerInputEpoch &+= 1
  currentInput?.releaseButton()
  currentInput = nil
}

@MainActor private final class ComputerGesture {
  let screen: ComputerScreen
  private var buttonUp: CGEvent?
  private(set) var events = 0

  init(_ request: Obj) throws {
    screen = try ComputerScreen(request)
  }

  func check() throws {
    guard currentInput === self, !Task.isCancelled else { throw Issue("电脑动作已打断") }
    try screen.check()
  }

  private func send(_ event: CGEvent) {
    // Desktop.post marks every event so the physical takeover monitor ignores it.
    post(event)
    events += 1
  }

  private func mouse(_ type: CGEventType, _ pt: CGPoint, right: Bool = false) throws -> CGEvent {
    guard
      let event = CGEvent(
        mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt,
        mouseButton: right ? .right : .left)
    else { throw Issue("无法生成鼠标事件") }
    event.flags = []
    return event
  }

  func releaseButton() {
    if let event = buttonUp {
      buttonUp = nil
      event.timestamp = DispatchTime.now().uptimeNanoseconds
      send(event)
    }
  }

  private func drag(_ action: Obj) async throws {
    guard let points = action["points"] as? [Any], points.count >= 2 else {
      throw Issue("拖动路径需要起点和终点")
    }
    // Validate the entire path before posting mouse-down. An invalid tail
    // cannot leave a partial stroke or a depressed mouse button.
    let path = try points.map { raw -> CGPoint in
      guard let pair = raw as? [Any], pair.count == 2 else { throw Issue("无效的拖动路径") }
      return try screen.point(pair[0], pair[1])
    }
    var start = path[0]
    try clearPanel(at: start)
    try check()
    let move = try mouse(.mouseMoved, start)
    let down = try mouse(.leftMouseDown, start)
    let up = try mouse(.leftMouseUp, start)
    down.setIntegerValueField(.mouseEventClickState, value: 1)
    up.setIntegerValueField(.mouseEventClickState, value: 1)
    send(move)
    buttonUp = up
    send(down)
    defer { releaseButton() }
    for end in path.dropFirst() {
      let dx = end.x - start.x
      let dy = end.y - start.y
      let steps = max(1, Int(ceil(hypot(dx, dy) / 12)))
      for i in 1...steps {
        try await Task.sleep(nanoseconds: 4_000_000)
        try check()
        let t = CGFloat(i) / CGFloat(steps)
        let pt = CGPoint(x: start.x + t * dx, y: start.y + t * dy)
        try clearPanel(at: pt)
        let event = try mouse(.leftMouseDragged, pt)
        up.location = pt
        send(event)
      }
      start = end
    }
    try await Task.sleep(nanoseconds: 4_000_000)
    try check()
  }

  private func keyboard(_ code: CGKeyCode, flags: CGEventFlags = [], text: [UInt16] = []) throws {
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
      let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
    else { throw Issue("无法生成键盘事件") }
    for event in [down, up] {
      event.flags = flags
      if !text.isEmpty {
        event.keyboardSetUnicodeString(stringLength: text.count, unicodeString: text)
      }
      send(event)
    }
  }

  private func typeText(_ text: String) async throws {
    guard !text.isEmpty else { throw Issue("缺少输入内容") }
    // CGEvent has a short per-event UTF-16 payload. Keep surrogate pairs
    // intact, without a total text limit or temporarily replacing the clipboard.
    var units = [UInt16]()
    for scalar in text.unicodeScalars {
      if units.count + scalar.utf16.count > 18 {
        try keyboard(0, text: units)
        units.removeAll(keepingCapacity: true)
        try await Task.sleep(nanoseconds: 2_000_000)
        try check()
      }
      units.append(contentsOf: scalar.utf16)
    }
    if !units.isEmpty { try keyboard(0, text: units) }
  }

  func run(_ action: Obj) async throws {
    try check()
    switch action["op"] as? String {
    case "drag":
      try await drag(action)
    case "key":
      let key = try ComputerKey(action["key"] as? String ?? "")
      try keyboard(key.code, flags: key.flags)
    case "type":
      try await typeText(action["text"] as? String ?? "")
    case "move", "click", "right", "double", "scroll":
      let pt = try screen.point(action["x"], action["y"])
      try clearPanel(at: pt)
      try check()
      let move = try mouse(.mouseMoved, pt)
      let op = action["op"] as? String
      if op == "move" {
        send(move)
      } else if op == "scroll" {
        guard let dx = Int32(exactly: try integer(action["dx"])),
          let dy = Int32(exactly: try integer(action["dy"])),
          dx != .min, dy != .min, dx != 0 || dy != 0,
          let scroll = CGEvent(
            scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx,
            wheel3: 0)
        else { throw Issue("无效的滚动距离") }
        scroll.location = pt
        scroll.flags = []
        send(move)
        send(scroll)
      } else {
        let right = op == "right"
        send(move)
        for count in 1...(op == "double" ? 2 : 1) {
          let down = try mouse(right ? .rightMouseDown : .leftMouseDown, pt, right: right)
          let up = try mouse(right ? .rightMouseUp : .leftMouseUp, pt, right: right)
          down.setIntegerValueField(.mouseEventClickState, value: Int64(count))
          up.setIntegerValueField(.mouseEventClickState, value: Int64(count))
          send(down)
          send(up)
        }
      }
    default: throw Issue("未知的电脑动作")
    }
  }
}

@MainActor func computerInput(_ req: Obj, epoch: UInt64? = nil) async throws -> Obj {
  guard epoch == nil || epoch == computerInputEpoch else { throw Issue("电脑动作已打断") }
  guard currentInput == nil else { throw Issue("上一条电脑动作尚未结束") }
  guard AXIsProcessTrusted() else { throw Issue("需要辅助功能权限") }
  guard let action = req["action"] as? Obj else { throw Issue("缺少电脑动作") }
  let gesture = try ComputerGesture(req)
  currentInput = gesture
  defer {
    gesture.releaseButton()
    if currentInput === gesture { currentInput = nil }
  }
  do {
    try await gesture.run(action)
    return ["ok": true, "posted": true, "events": gesture.events]
  } catch {
    let reason = (error as? Issue)?.reason ?? "电脑动作已中断"
    guard gesture.events > 0 else { throw Issue(reason) }
    return ["ok": false, "posted": true, "events": gesture.events, "reason": reason]
  }
}
