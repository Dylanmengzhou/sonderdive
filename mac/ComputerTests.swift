// Offline only. Compile these two files together. The event sink below never
// posts to macOS and no real window, screen capture or permission is required.
// swiftc -swift-version 5 Computer.swift ComputerTests.swift -o ../.debug/computer-tests
import AppKit

typealias Obj = [String: Any]
struct Issue: Error {
  let reason: String
  init(_ reason: String) { self.reason = reason }
}

@MainActor private var posted = [CGEvent]()
@MainActor private var times = [TimeInterval]()
@MainActor private var onPress: (() -> Void)?
@MainActor private var cleared = [CGPoint]()
@MainActor private var pid: pid_t = 32
@MainActor private var onWheel: (() -> Void)?
@MainActor private var onDrag: (() -> Void)?
struct FakeApplication { let processIdentifier: pid_t }
@MainActor func foreground() throws -> FakeApplication { FakeApplication(processIdentifier: pid) }
func CGDisplayIsActive(_ display: CGDirectDisplayID) -> Int32 { display == 19 || display == 27 ? 1 : 0 }
func CGDisplayBounds(_ display: CGDirectDisplayID) -> CGRect {
  if display == 27 { return CGRect(x: -80, y: -1600, width: 900, height: 1600) }
  return CGRect(x: -1600, y: -100, width: 1600, height: 900)
}
func AXIsProcessTrusted() -> Bool { true }
@MainActor func post(_ event: CGEvent?) {
  guard let event else { fatalError("invalid event") }
  posted.append(event)
  times.append(ProcessInfo.processInfo.systemUptime)
  if event.type == .scrollWheel {
    let once = onWheel
    onWheel = nil
    once?()
  }
  if event.type == .leftMouseDown {
    let once = onPress
    onPress = nil
    once?()
  }
  if event.type == .leftMouseDragged {
    let once = onDrag
    onDrag = nil
    once?()
  }
}
@MainActor func clearPanel(at point: CGPoint) throws { cleared.append(point) }

@main @MainActor struct ComputerTests {
  static func replay(_ action: Obj, epoch: UInt64? = nil, pace: Any? = nil) async throws -> Obj {
    posted.removeAll()
    times.removeAll()
    cleared.removeAll()
    var request: Obj = [
      "op": "computer", "pid": 32, "displayID": 19, "width": 800, "height": 450, "action": action,
    ]
    request["inputPace"] = pace
    let json = try JSONSerialization.data(withJSONObject: request)
    let decoded = try JSONSerialization.jsonObject(with: json) as! Obj
    let result = try await computerInput(decoded, epoch: epoch)
    precondition(result["events"] as? Int == posted.count && result["posted"] as? Bool == true)
    return result
  }

  static func rejected(_ action: Obj, epoch: UInt64? = nil, pace: Any? = nil) async {
    do {
      _ = try await replay(action, epoch: epoch, pace: pace)
      fatalError("Invalid action accepted")
    } catch {
      precondition(error is Issue && posted.isEmpty)
    }
  }

  static func compactPath() async throws {
    let loop = [[411, 310], [414, 307], [417, 310], [414, 313], [411, 310]]
    let vertices = loop.map { CGPoint(x: -1600 + 2 * $0[0], y: -100 + 2 * $0[1]) }
    _ = try await replay(["op": "drag", "points": loop])
    let down = posted[1]
    let up = posted.last!
    precondition(down.location == vertices.first && up.location == vertices.last)
    let id = down.getIntegerValueField(.mouseEventNumber)
    precondition(id == up.getIntegerValueField(.mouseEventNumber))
    var previous = down.location
    let moves = posted.indices.filter { posted[$0].type == .leftMouseDragged }
    for i in moves {
      let event = posted[i]
      precondition(event.getIntegerValueField(.mouseEventNumber) == id)
      precondition(event.getDoubleValueField(.mouseEventPressure) > 0)
      precondition(event.flags.contains(.maskNonCoalesced))
      precondition(hypot(event.location.x - previous.x, event.location.y - previous.y) <= 6.01)
      previous = event.location
    }
    precondition(previous == up.location)
    // Model a consumer keeping only the latest point each 60 Hz frame,
    // at multiple offsets relative to button-down. Every corner must survive.
    for offset in 0...16 {
      var sample = [Int: CGPoint]()
      for i in moves {
        let bucket = Int((times[i] - times[1] + Double(offset) / 1000) * 60)
        sample[bucket] = posted[i].location
      }
      var remaining = vertices.dropFirst()
      for frame in sample.keys.sorted() where remaining.first == sample[frame] {
        remaining = remaining.dropFirst()
      }
      precondition(remaining.isEmpty)
    }
  }

  static func timing() async throws {
    let short: Obj = ["op": "drag", "points": [[32, 71], [33, 71]]]
    _ = try await replay(short, pace: 1.5)
    precondition(posted.count == 5)
    precondition(posted[2].location == CGPoint(x: -1535, y: 42))
    precondition(posted[3].location == CGPoint(x: -1534, y: 42))
    precondition(posted[4].location == posted[3].location)
    precondition(times[2] - times[1] >= 0.035 && times[4] - times[3] >= 0.035)
    for pace in [0, -1, true, "2"] as [Any] { await rejected(short, pace: pace) }
    let click: Obj = ["op": "click", "x": 90, "y": 74]
    _ = try await replay(click)
    let first = times[1]
    _ = try await replay(click)
    precondition(times[1] - first >= NSEvent.doubleClickInterval)
    precondition(posted[1].getIntegerValueField(.mouseEventClickState) == 1)
    onPress = { cancelComputerInput() }
    let stopped = try await replay(["op": "double", "x": 124, "y": 90])
    precondition(stopped["ok"] as? Bool == false)
    precondition(posted.map(\.type) == [.mouseMoved, .leftMouseDown, .leftMouseUp])
  }

  static func main() async throws {
    let upper = try DisplayTile(["id": 27, "image": [550, 120, 450, 800],
      "desktop": [-80, -1600, 900, 1600]])
    precondition(upper.convert(CGPoint(x: 575, y: 150)) == CGPoint(x: -30, y: -1540))
    precondition(upper.convert(CGPoint(x: 549, y: 200)) == nil)
    precondition(upper.convert(CGPoint(x: 1000, y: 200)) == nil)
    let left: Obj = ["id":19, "image":[0,0,500,280], "desktop":[-1600,-100,1600,900]]
    var second: Obj = ["id":27, "image":[550,120,450,800], "desktop":[-80,-1600,900,1600]]
    var frame: Obj = ["pid":32, "displayID":19, "width":1000, "height":960,
      "displays":[left,second], "action":["op":"click","x":575,"y":150]]
    _ = try await computerInput(frame)
    precondition(posted.count == 3 && posted.allSatisfy { $0.location == CGPoint(x: -30, y: -1540) })
    posted.removeAll()
    frame["action"] = ["op":"move","x":540,"y":200]
    do {
      _ = try await computerInput(frame)
      fatalError("accepted a gap")
    } catch { precondition(posted.isEmpty) }
    second["desktop"] = [0,-1600,900,1600]
    frame["displays"] = [left,second]
    frame["action"] = ["op":"move","x":575,"y":150]
    do {
      _ = try await computerInput(frame)
      fatalError("accepted a stale display")
    } catch { precondition(posted.isEmpty) }
    try await compactPath()
    try await timing()
    _ = try await replay(["op": "double", "x": 125, "y": 100])
    precondition(
      posted.map(\.type) == [
        .mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp,
      ])
    precondition(posted.last?.getIntegerValueField(.mouseEventClickState) == 2)
    precondition(cleared == [CGPoint(x: -1350, y: 100)])
    precondition(posted.allSatisfy { $0.location == cleared[0] })
    _ = try await replay(["op": "right", "x": 0, "y": 0])
    precondition(posted.map(\.type) == [.mouseMoved, .rightMouseDown, .rightMouseUp])
    _ = try await replay(["op": "move", "x": 799, "y": 449])
    precondition(posted.count == 1 && posted[0].location == CGPoint(x: -2, y: 798))
    _ = try await replay(["op": "scroll", "x": 700, "y": 40, "dx": 30, "dy": -20])
    let wheel = posted.last!
    precondition(wheel.type == .scrollWheel && wheel.location == CGPoint(x: -200, y: -20))
    precondition(wheel.getIntegerValueField(.scrollWheelEventPointDeltaAxis1) == 20)
    precondition(wheel.getIntegerValueField(.scrollWheelEventPointDeltaAxis2) == -30)

    _ = try await replay(["op": "wheel", "x": 50, "y": 40, "ticks": 3])
    precondition(posted.map(\.type) == [.mouseMoved, .scrollWheel, .scrollWheel, .scrollWheel])
    precondition(times[1] - times[0] >= 0.023)
    precondition(posted.dropFirst().allSatisfy {
      $0.location == CGPoint(x: -1500, y: -20)
        && $0.getIntegerValueField(.scrollWheelEventDeltaAxis1) == -1
        && $0.getIntegerValueField(.scrollWheelEventIsContinuous) == 0
    })
    _ = try await replay(["op": "scroll", "x": 400, "y": 113, "dx": -259, "dy": 503])
    precondition(posted.count > 2)
    precondition(posted.dropFirst().reduce(0) { $0 + $1.getIntegerValueField(.scrollWheelEventPointDeltaAxis1) } == -503)
    precondition(posted.dropFirst().reduce(0) { $0 + $1.getIntegerValueField(.scrollWheelEventPointDeltaAxis2) } == 259)
    for n in [0, 25, -25] { await rejected(["op": "wheel", "x": 50, "y": 40, "ticks": n]) }
    onWheel = { cancelComputerInput() }
    let interrupted = try await replay(["op": "wheel", "x": 50, "y": 40, "ticks": -4])
    precondition(interrupted["ok"] as? Bool == false && posted.count == 2)
    precondition(posted.last!.getIntegerValueField(.scrollWheelEventDeltaAxis1) == 1)

    _ = try await replay(["op": "key", "key": "cmd+shift+t"])
    precondition(posted.map(\.type) == [.keyDown, .keyUp])
    precondition(
      posted.allSatisfy {
        $0.flags == [.maskCommand, .maskShift]
          && $0.getIntegerValueField(.keyboardEventKeycode) == 17
      })
    let message = String(repeating: "中文测试 ABC 😀", count: 90)
    _ = try await replay(["op": "type", "text": message])
    let replayed = posted.filter { $0.type == .keyDown }.map { event in
      var data = [UniChar](repeating: 0, count: 32)
      var count = 0
      event.keyboardGetUnicodeString(
        maxStringLength: data.count, actualStringLength: &count, unicodeString: &data)
      return String(decoding: data.prefix(count), as: UTF16.self)
    }.joined()
    precondition(replayed == message)

    let path: Obj = ["op": "drag", "points": [[100, 50], [130, 51], [123, 90]]]
    let result = try await replay(path)
    precondition(result["ok"] as? Bool == true)
    precondition(posted[1].type == .leftMouseDown && posted[2].type == .leftMouseDragged)
    precondition(posted.last?.location == CGPoint(x: -1354, y: 80))
    precondition(posted.last?.type == .leftMouseUp && posted.count > 6)
    for interrupt in [{ cancelComputerInput() }, { pid = 73 }] {
      onDrag = interrupt
      let partial = try await replay(path)
      precondition(partial["ok"] as? Bool == false && partial["reason"] is String)
      precondition(
        posted.map(\.type) == [.mouseMoved, .leftMouseDown, .leftMouseDragged, .leftMouseUp])
      precondition(posted[3].location == posted[2].location)
      pid = 32
    }
    let expired = computerInputEpoch
    cancelComputerInput()
    await rejected(path, epoch: expired)
    await rejected(["op": "drag", "points": [[2, 0], [56, 77], [800, 34]]])
    await rejected(["op": "move", "x": false, "y": 0])
    await rejected(["op": "click", "x": 1.5, "y": 2])
    await rejected(["op": "key", "key": "cmd+unknown+a"])
    pid = 73
    await rejected(["op": "type", "text": "stale"])
    print("Computer input offline checks passed")
  }
}
