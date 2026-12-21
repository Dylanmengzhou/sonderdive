import AppKit

// Active tasks may return focus to another application. Passive video readers,
// speech previews and input validation must never activate a window.
struct FocusRecovery {
  enum Intent: Equatable {
    case resume, desktop, workspace, dock(pid_t), quit(pid_t)
  }
  enum Step: Equatable {
    case wait, activate(pid_t), capture(pid_t), expired
  }

  let intent: Intent
  let partial: Bool
  private var candidate: pid_t?
  private var since: TimeInterval = 0
  private var attempted = false
  private(set) var needsFreshFrame: Bool

  init?(_ request: [String: Any]) {
    guard request["preview"] as? Bool != true,
      let focus = request["focus"] as? [String: Any] else { return nil }
    partial = focus["partial"] as? Bool == true
    switch focus["kind"] as? String {
    case "resume" where !partial: intent = .resume
    case "desktop": intent = .desktop
    case "switch": intent = .workspace
    case "dock", "quit":
      guard let pid = focus["pid"] as? pid_t, pid > 0, pid != getpid() else { return nil }
      intent = focus["kind"] as? String == "dock" ? .dock(pid) : .quit(pid)
    default: return nil
    }
    needsFreshFrame = intent != .resume
  }

  // Only a verified Dock press can nominate a specific application. Never
  // reopen the app we just asked to quit, even while it is still terminating.
  func destination(dock: pid_t?, previous: pid_t?, finder: pid_t?) -> pid_t? {
    switch intent {
    case .dock(let pid): return dock == pid ? pid : nil
    case .quit(let pid): return finder == pid ? nil : finder
    case .desktop: return finder
    case .workspace, .resume: return previous ?? finder
    }
  }

  // ScreenFeed hands back native Int values before JSON serialization.
  static func matches(_ frame: [String: Any], expected: pid_t, current: pid_t?) -> Bool {
    expected != getpid() && current == expected && frame["pid"] as? Int == Int(expected)
  }

  @MainActor mutating func settle(
    dock: NSRunningApplication?, previous: NSRunningApplication?, allowed: () -> Bool
  ) async -> pid_t? {
    let start = ProcessInfo.processInfo.systemUptime
    while allowed() && !Task.isCancelled {
      let active = NSWorkspace.shared.frontmostApplication
      let front = active?.processIdentifier == getpid() ? nil : active?.processIdentifier
      var target: NSRunningApplication?
      if front == nil && !partial {
        let finder = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.finder").first
        let prior = previous.flatMap { application -> pid_t? in
          guard application.activationPolicy == .regular, !application.isTerminated,
            !application.isHidden, application.processIdentifier != getpid() else { return nil }
          return application.processIdentifier
        }
        let chosen = destination(dock: dock?.processIdentifier, previous: prior, finder: finder?.processIdentifier)
        target = [dock, previous, finder].compactMap { $0 }.first {
          $0.processIdentifier == chosen && !$0.isTerminated && $0.processIdentifier != getpid()
        }
      }
      switch advance(front: front, destination: target?.processIdentifier,
                     elapsed: ProcessInfo.processInfo.systemUptime - start) {
      case .wait: break
      case .activate:
        guard let target, allowed() else { return nil }
        // Do not undo a real activation that arrived while checking the Dock.
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == active?.processIdentifier {
          if NSApp.isActive { NSApp.yieldActivation(to: target) }
          target.activate()
        }
      case .expired: return nil
      case .capture(let pid): return pid
      }
      try? await Task.sleep(for: .milliseconds(40))
    }
    return nil
  }

  // A nil external PID means the front app is absent or Terra itself.
  // Never steal focus from a different application or dispatch an old gesture.
  mutating func advance(front: pid_t?, destination: pid_t?, elapsed: TimeInterval) -> Step {
    guard elapsed < 1.4 else { return .expired }
    if let front {
      if !needsFreshFrame { return .capture(front) }
      if candidate != front {
        candidate = front
        since = elapsed
      }
      // Give the Dock time to finish switching. A quit confirmation may keep
      // the original app in front; inspect that dialog without retrying Cmd+Q.
      switch intent {
      case .dock(let pid) where front != pid && elapsed < 0.5: return .wait
      case .quit(let pid) where front == pid && elapsed < 0.4: return .wait
      default: break
      }
      return elapsed - since >= 0.10 ? .capture(front) : .wait
    }
    needsFreshFrame = true
    candidate = nil
    if !partial, !attempted, elapsed >= 0.12, let destination {
      attempted = true
      return .activate(destination)
    }
    return .wait
  }
}
