import AVFoundation

// Only synthetic states. No system permission checks, prompts or windows.
@main
enum PermissionGateTest {
  static func main() {
    let panes: [TerraPermission: String] = [
      .microphone: "Privacy_Microphone",
      .screen: "Privacy_ScreenCapture",
      .accessibility: "Privacy_Accessibility",
    ]
    precondition(Set(panes.keys) == Set(TerraPermission.allCases))
    for (item, pane) in panes {
      precondition(
        item.url.absoluteString == "x-apple.systempreferences:com.apple.preference.security?\(pane)"
      )
    }

    // Bit set = permission missing. Exercise every launch and every transition,
    // including restoration, partial progress and revocation while dismissed.
    let states = (0..<8).map { mask in
      TerraAccess(
        microphone: mask & 1 == 0 ? .authorized : .denied,
        screen: mask & 2 == 0, accessibility: mask & 4 == 0)
    }
    for (mask, state) in states.enumerated() {
      var gate = PermissionGate()
      precondition(state.ready == (mask == 0))
      precondition(state.canUseText == (mask & 6 == 0))
      precondition(state.missing.count == mask.nonzeroBitCount)
      precondition(gate.check(state) == (state.ready ? .hide : .update))
      for _ in 0..<3 {
        precondition(gate.check(state) == (state.ready ? .hide : .update))
      }
      for (nextMask, next) in states.enumerated() {
        var dismissed = gate
        let expected: PermissionGate.Presentation =
          nextMask == 0 ? .hide : (nextMask & ~mask != 0 ? .present : .update)
        precondition(dismissed.check(next) == expected, "Transition \(mask) -> \(nextMask)")
        precondition(dismissed.access == next)
        precondition(dismissed.check(next, requested: true) == (next.ready ? .hide : .present))
      }
    }

    var gate = PermissionGate()
    for mic in [AVAuthorizationStatus.notDetermined, .restricted, .denied] {
      let state = TerraAccess(microphone: mic, screen: true, accessibility: true)
      precondition(state.missing == [.microphone])
      precondition(gate.check(state) == .update)
      precondition(state.fields["mic"] as? Int == mic.rawValue)
    }
    precondition(gate.check(states[0]) == .hide)
    print("PermissionGateTest passed")
  }
}
