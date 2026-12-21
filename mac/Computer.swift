import AppKit

// A gesture is tied to the display in the observed JPEG, not to the current
// mouse location. Quartz coordinates already have a top-left origin in points.
private func integer(_ value: Any?) throws -> Int {
  guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
    let number = number as? Int
  else { throw Issue("电脑动作需要整数参数") }
  return number
}

@MainActor enum ComputerWorkspace {
  // Retain the actual running applications, not just reusable process IDs.
  private(set) static var lastDockTarget: NSRunningApplication?
  private(set) static var lastKeyTarget: NSRunningApplication?

  static func clearTargets() {
    lastDockTarget = nil
    lastKeyTarget = nil
  }

  static func rememberKeyTarget(_ pid: pid_t) {
    lastKeyTarget = NSRunningApplication(processIdentifier: pid)
  }

  static func inventory() -> [Obj] {
    let windows = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [Obj] ?? []
    var groups: [pid_t: [Obj]] = [:]
    for window in windows {
      guard window[kCGWindowLayer as String] as? Int == 0,
        let pid = window[kCGWindowOwnerPID as String] as? pid_t,
        let rect = window[kCGWindowBounds as String] as? [String: NSNumber],
        let width = rect["Width"], let height = rect["Height"],
        width.intValue >= 40, height.intValue >= 30 else { continue }
      let title = window[kCGWindowName as String] as? String ?? ""
      groups[pid, default: []].append([
        "title": String(title.prefix(100)),
        "onScreen": window[kCGWindowIsOnscreen as String] as? Bool ?? false
      ])
    }
    return NSWorkspace.shared.runningApplications.filter {
      $0.activationPolicy == .regular && !$0.isTerminated && $0.processIdentifier != getpid()
    }.prefix(80).map { app in
      ["pid": app.processIdentifier, "app": app.localizedName ?? "", "hidden": app.isHidden,
       "windows": Array((groups[app.processIdentifier] ?? []).prefix(12))]
    }
  }

  static func dockIcon(_ pid: pid_t) throws -> AXUIElement {
    guard let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy == .regular,
      let url = app.bundleURL, !app.isTerminated,
      let dock = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock").first
    else { throw Issue("应用已退出或程序坞不可用，请重新查看桌面") }
    let root = AXUIElementCreateApplication(dock.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 0.25)
    func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
      var value: CFTypeRef?
      guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
      return value
    }
    let deadline = ProcessInfo.processInfo.systemUptime + 0.7
    for list in attribute(root, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
      for icon in attribute(list, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
        if ProcessInfo.processInfo.systemUptime > deadline { throw Issue("程序坞响应超时") }
        guard let link = attribute(icon, kAXURLAttribute) as? URL,
          link.standardizedFileURL.path == url.standardizedFileURL.path,
          !app.isTerminated else { continue }
        return icon
      }
    }
    throw Issue("未找到对应的程序坞图标，请使用调度中心或应用切换器")
  }
  static func pressDock(_ pid: pid_t) throws {
    guard pid != getpid(), let target = NSRunningApplication(processIdentifier: pid)
    else { throw Issue("程序坞目标已不可用") }
    let icon = try dockIcon(pid)
    guard AXUIElementPerformAction(icon, kAXPressAction as CFString) == .success else {
      throw Issue("程序坞未确认切换，请检查窗口或使用调度中心")
    }
    lastDockTarget = target
  }

  static func ownDockCenter() -> NSPoint? {
    guard AXIsProcessTrusted(), let icon = try? dockIcon(getpid()),
      let primary = NSScreen.screens.first else { return nil }
    func value(_ key: String) -> AXValue? {
      var result: CFTypeRef?
      guard AXUIElementCopyAttributeValue(icon, key as CFString, &result) == .success,
        let result, CFGetTypeID(result) == AXValueGetTypeID() else { return nil }
      return (result as! AXValue)
    }
    var p = CGPoint.zero, size = CGSize.zero
    guard let position = value(kAXPositionAttribute), let extent = value(kAXSizeAttribute),
      AXValueGetValue(position, .cgPoint, &p), AXValueGetValue(extent, .cgSize, &size),
      size.width > 0, size.height > 0 else { return nil }
    return NSPoint(x: p.x + size.width / 2, y: primary.frame.maxY - p.y - size.height / 2)
  }

}

struct DisplayTile {
  let id: CGDirectDisplayID
  let image: CGRect
  let desktop: CGRect

  init(_ item: Obj) throws {
    guard let display = CGDirectDisplayID(exactly: try integer(item["id"])),
      let pixels = item["image"] as? [NSNumber], pixels.count == 4,
      let bounds = item["desktop"] as? [NSNumber], bounds.count == 4
    else { throw Issue("无效的多屏布局") }
    id = display
    image = CGRect(x: pixels[0].doubleValue, y: pixels[1].doubleValue,
      width: pixels[2].doubleValue, height: pixels[3].doubleValue)
    desktop = CGRect(x: bounds[0].doubleValue, y: bounds[1].doubleValue,
      width: bounds[2].doubleValue, height: bounds[3].doubleValue)
    guard image.width > 0, image.height > 0, desktop.width > 0, desktop.height > 0
    else { throw Issue("无效的屏幕尺寸") }
  }
  func convert(_ point: CGPoint) -> CGPoint? {
    guard image.contains(point) else { return nil }
    return CGPoint(x: desktop.minX + (point.x - image.minX) * desktop.width / image.width,
                   y: desktop.minY + (point.y - image.minY) * desktop.height / image.height)
  }
}

private struct ComputerScreen {
  let tiles: [DisplayTile]
  let id: CGDirectDisplayID
  let bounds: CGRect
  let width, height: Int
  let pid: Int

  init(_ request: Obj) throws {
    guard let display = CGDirectDisplayID(exactly: try integer(request["displayID"])),
      CGDisplayIsActive(display) != 0
    else { throw Issue("显示器已断开") }
    if let raw = request["displays"], !(raw is NSNull) {
      guard let layout = raw as? [Obj], !layout.isEmpty else { throw Issue("缺少多屏坐标") }
      tiles = try layout.map(DisplayTile.init)
    } else {
      tiles = []
    }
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
    if !tiles.isEmpty {
      for tile in tiles {
        if let point = tile.convert(CGPoint(x: x, y: y)) { return point }
      }
      throw Issue("落点在屏幕间隙，请重新观察")
    }
    let location = CGPoint(
      x: bounds.minX + CGFloat(x) * bounds.width / CGFloat(width),
      y: bounds.minY + CGFloat(y) * bounds.height / CGFloat(height))
    guard bounds.contains(location) else { throw Issue("鼠标坐标超出屏幕") }
    return location
  }

  @MainActor func check() throws {
    guard tiles.allSatisfy({ CGDisplayIsActive($0.id) != 0 && CGDisplayBounds($0.id) == $0.desktop }),
      CGDisplayIsActive(id) != 0, CGDisplayBounds(id) == bounds,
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
  private let pace: Double
  private var buttonUp: CGEvent?
  private static var pressNumber: Int64 = 0
  private static var lastPress: (point: CGPoint, right: Bool, time: TimeInterval)?
  private static var lastRelease: TimeInterval = 0
  private(set) var events = 0

  init(_ request: Obj) throws {
    screen = try ComputerScreen(request)
    if let value = request["inputPace"] {
      guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.isFinite, number.doubleValue >= 1
      else { throw Issue("鼠标速度倍率无效") }
      pace = number.doubleValue
    } else {
      pace = 1
    }
  }

  func check(sameTarget: Bool = true) throws {
    guard currentInput === self, !Task.isCancelled else { throw Issue("电脑动作已打断") }
    if sameTarget { try screen.check() }
  }

  // Sleep relative to the last actual post. A busy run loop must not catch up
  // by delivering a burst of points in a single display frame.
  private func wait(_ milliseconds: Double, sameTarget: Bool = true) async throws {
    let end = ProcessInfo.processInfo.systemUptime + milliseconds / 1000
    while true {
      try check(sameTarget: sameTarget)
      let remaining = end - ProcessInfo.processInfo.systemUptime
      if remaining <= 0 { return }
      try await Task.sleep(nanoseconds: UInt64(min(0.024, remaining) * 1_000_000_000))
    }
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
    event.flags = type == .mouseMoved || type == .leftMouseDragged ? [.maskNonCoalesced] : []
    return event
  }

  func releaseButton() {
    if let event = buttonUp {
      buttonUp = nil
      Self.lastRelease = ProcessInfo.processInfo.systemUptime
      event.timestamp = DispatchTime.now().uptimeNanoseconds
      send(event)
    }
  }

  // Separate independent gestures, especially two presses near the same spot.
  // A caller-requested double click uses its own explicit click counts below.
  private func approach(_ pt: CGPoint, right: Bool) async throws {
    var earliest = Self.lastRelease + 0.032 * pace
    if let last = Self.lastPress, last.right == right,
      hypot(pt.x - last.point.x, pt.y - last.point.y) <= 4
    {
      earliest = max(earliest, last.time + NSEvent.doubleClickInterval)
    }
    try await wait((earliest - ProcessInfo.processInfo.systemUptime) * 1000)
    try clearPanel(at: pt)
    send(try mouse(.mouseMoved, pt))
    try await wait(18 * pace)
  }

  private func press(_ pt: CGPoint, right: Bool, count: Int64) throws {
    let down = try mouse(right ? .rightMouseDown : .leftMouseDown, pt, right: right)
    let up = try mouse(right ? .rightMouseUp : .leftMouseUp, pt, right: right)
    Self.pressNumber &+= 1
    for event in [down, up] {
      event.setIntegerValueField(.mouseEventNumber, value: Self.pressNumber)
      event.setIntegerValueField(.mouseEventClickState, value: count)
    }
    down.setDoubleValueField(.mouseEventPressure, value: 1)
    up.setDoubleValueField(.mouseEventPressure, value: 0)
    Self.lastPress = (pt, right, ProcessInfo.processInfo.systemUptime)
    buttonUp = up
    send(down)
  }

  private func click(at pt: CGPoint, right: Bool, twice: Bool) async throws {
    try await approach(pt, right: right)
    // Stay within the system's double-click interval for an explicit pair.
    let hold = twice ? min(24 * pace, 200 * NSEvent.doubleClickInterval) : 24 * pace
    for count in 1...(twice ? 2 : 1) {
      if count > 1 { try await wait(hold * 1.5) }
      try press(pt, right: right, count: Int64(count))
      defer { releaseButton() }
      // A click may legitimately bring a different application forward.
      try await wait(hold, sameTarget: false)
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
    try await approach(start, right: false)
    try press(start, right: false, count: 1)
    defer { releaseButton() }
    var previous = start
    var delay = 24.0
    for end in path.dropFirst() {
      let dx = end.x - start.x
      let dy = end.y - start.y
      let distance = hypot(dx, dy)
      // Keep the polyline's exact vertices. Interpolating straight segments
      // prevents rounded corners or overshoot beyond the requested path.
      let steps = max(distance >= 2 ? 2 : 1, Int(ceil(distance / 6)))
      for i in 1...steps {
        try await wait(delay * pace)
        let t = CGFloat(i) / CGFloat(steps)
        let pt = i == steps ? end : CGPoint(x: start.x + t * dx, y: start.y + t * dy)
        try clearPanel(at: pt)
        let event = try mouse(.leftMouseDragged, pt)
        event.setIntegerValueField(.mouseEventNumber, value: Self.pressNumber)
        event.setIntegerValueField(.mouseEventClickState, value: 1)
        event.setDoubleValueField(.mouseEventPressure, value: 1)
        event.setIntegerValueField(
          .mouseEventDeltaX, value: Int64(pt.x.rounded() - previous.x.rounded()))
        event.setIntegerValueField(
          .mouseEventDeltaY, value: Int64(pt.y.rounded() - previous.y.rounded()))
        buttonUp?.location = pt
        send(event)
        previous = pt
        // Consumers may still sample once per animation frame even when
        // Quartz delivers every point. Give each waypoint its own frame.
        delay = i == steps ? 20 : 8
      }
      start = end
    }
    try await wait(24 * pace)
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

  // Games and canvases often expect discrete wheel notches. Scroll views
  // also support precise two-axis pixels. Give hover targeting a display
  // frame before either gesture and recheck the foreground between events.
  private func scroll(_ action: Obj, at pt: CGPoint, discrete: Bool) async throws {
    let dx: Int, dy: Int, steps: Int
    if discrete {
      let ticks = try integer(action["ticks"])
      guard (-24...24).contains(ticks), ticks != 0 else { throw Issue("无效的滚轮格数") }
      dx = 0
      dy = ticks
      steps = abs(ticks)
    } else {
      dx = try integer(action["dx"])
      dy = try integer(action["dy"])
      guard Int32(exactly: dx) != nil, Int32(exactly: dy) != nil, dx != 0 || dy != 0
      else { throw Issue("无效的滚动距离") }
      steps = min(32, (max(abs(dx), abs(dy)) + 47) / 48)
    }
    try clearPanel(at: pt)
    try check()
    send(try mouse(.mouseMoved, pt))
    try await wait(24 * pace)
    for i in 1...steps {
      if i > 1 { try await wait((discrete ? 42 : 12) * pace) }
      // Subtract successive cumulative positions to preserve the exact total.
      func delta(_ n: Int) -> Int32 {
        Int32(n * (i - 1) / steps - n * i / steps)
      }
      guard let event = CGEvent(
        scrollWheelEvent2Source: nil, units: discrete ? .line : .pixel,
        wheelCount: dx == 0 ? 1 : 2, wheel1: delta(dy), wheel2: delta(dx), wheel3: 0)
      else { throw Issue("无法生成滚轮事件") }
      event.location = pt
      event.flags = []
      send(event)
    }
  }

  func run(_ action: Obj) async throws {
    try check()
    ComputerWorkspace.clearTargets()
    switch action["op"] as? String {
    case "dock":
      guard let pid = pid_t(exactly: try integer(action["pid"])), pid > 0 else { throw Issue("无效应用") }
      try ComputerWorkspace.pressDock(pid)
      events += 1
    case "drag":
      try await drag(action)
    case "key":
      let key = try ComputerKey(action["key"] as? String ?? "")
      if key.code == 12 && key.flags == .maskCommand {
        ComputerWorkspace.rememberKeyTarget(pid_t(screen.pid))
      }
      try keyboard(key.code, flags: key.flags)
    case "type":
      try await typeText(action["text"] as? String ?? "")
    case "scroll", "wheel":
      let pt = try screen.point(action["x"], action["y"])
      try await scroll(action, at: pt, discrete: action["op"] as? String == "wheel")
    case "move":
      let pt = try screen.point(action["x"], action["y"])
      try clearPanel(at: pt)
      try check()
      send(try mouse(.mouseMoved, pt))
    case "click", "right", "double":
      let pt = try screen.point(action["x"], action["y"])
      let op = action["op"] as? String
      try await click(at: pt, right: op == "right", twice: op == "double")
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
