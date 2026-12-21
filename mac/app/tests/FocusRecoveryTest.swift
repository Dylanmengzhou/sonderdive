import Foundation

// Simulated foreground changes. Does not activate apps or read the desktop.
@main enum FocusRecoveryTest {
  static func main() throws {
    func request(_ kind: String, _ pid: pid_t = 0, partial: Bool = false) -> [String: Any] {
      ["focus": ["kind": kind, "pid": pid, "partial": partial] as [String: Any]]
    }
    let finder = getpid() + 1, chrome = finder + 1, chat = finder + 2
    let fresh = ["pid": Int(finder)]
    precondition(FocusRecovery.matches(fresh, expected: finder, current: finder))
    precondition(!FocusRecovery.matches(fresh, expected: finder, current: nil))
    precondition(!FocusRecovery.matches(fresh, expected: chat, current: chat))
    precondition(!FocusRecovery.matches(fresh, expected: finder, current: chrome))
    precondition(!FocusRecovery.matches(["pid": Int(getpid())], expected: getpid(), current: getpid()))
    var dock = FocusRecovery(request("dock", finder))!
    let destination = dock.destination(dock: finder, previous: chat, finder: finder)
    precondition(destination == finder)
    precondition(dock.destination(dock: nil, previous: chat, finder: finder) == nil)
    precondition(dock.advance(front: nil, destination: destination, elapsed: 0) == .wait)
    precondition(dock.advance(front: nil, destination: destination, elapsed: 0.14) == .activate(finder))
    precondition(dock.advance(front: nil, destination: destination, elapsed: 0.22) == .wait)
    precondition(dock.advance(front: chat, destination: destination, elapsed: 0.25) == .wait)
    precondition(dock.advance(front: finder, destination: destination, elapsed: 0.31) == .wait)
    precondition(dock.advance(front: finder, destination: destination, elapsed: 0.43) == .capture(finder))
    precondition(dock.needsFreshFrame)

    let encoded = try JSONSerialization.data(withJSONObject: request("quit", chrome))
    var quit = FocusRecovery(try JSONSerialization.jsonObject(with: encoded) as! [String: Any])!
    precondition(quit.destination(dock: nil, previous: chrome, finder: finder) == finder)
    precondition(quit.advance(front: nil, destination: finder, elapsed: 0.2) == .activate(finder))
    precondition(quit.advance(front: finder, destination: finder, elapsed: 0.28) == .wait)
    precondition(quit.advance(front: finder, destination: finder, elapsed: 0.39) == .capture(finder))
    var dialog = FocusRecovery(request("quit", chrome))!
    precondition(dialog.advance(front: chrome, destination: finder, elapsed: 0.01) == .wait)
    precondition(dialog.advance(front: chrome, destination: finder, elapsed: 0.46) == .capture(chrome))
    var resume = FocusRecovery(request("resume"))!
    precondition(resume.advance(front: chat, destination: finder, elapsed: 0) == .capture(chat))
    precondition(!resume.needsFreshFrame)
    precondition(resume.destination(dock: nil, previous: chat, finder: finder) == chat)
    precondition(resume.destination(dock: nil, previous: nil, finder: finder) == finder)
    precondition(resume.advance(front: nil, destination: chat, elapsed: 0.13) == .activate(chat))
    precondition(resume.needsFreshFrame)
    precondition(resume.advance(front: nil, destination: chat, elapsed: 1.41) == .expired)
    let desktop = FocusRecovery(request("desktop"))!
    precondition(desktop.destination(dock: nil, previous: chat, finder: finder) == finder)
    var space = FocusRecovery(request("switch"))!
    precondition(space.advance(front: chat, destination: chat, elapsed: 0) == .wait)
    precondition(space.advance(front: nil, destination: chat, elapsed: 0.04) == .wait)
    precondition(space.advance(front: finder, destination: chat, elapsed: 0.08) == .wait)
    precondition(space.advance(front: finder, destination: chat, elapsed: 0.15) == .wait)
    precondition(space.advance(front: finder, destination: chat, elapsed: 0.21) == .capture(finder))

    var partial = FocusRecovery(request("dock", finder, partial: true))!
    precondition(partial.advance(front: nil, destination: finder, elapsed: 0.5) == .wait)
    precondition(FocusRecovery(["preview": true, "focus": ["kind": "desktop"]]) == nil)
    precondition(FocusRecovery(request("resume", partial: true)) == nil)
    precondition(FocusRecovery(request("dock", getpid())) == nil)
    precondition(FocusRecovery(request("dock", 0)) == nil)
    precondition(FocusRecovery([:]) == nil)
    print("FocusRecoveryTest passed")
  }
}
