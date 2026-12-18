import AVFoundation
import AppKit

enum TerraPermission: String, CaseIterable {
  case microphone = "Privacy_Microphone"
  case screen = "Privacy_ScreenCapture"
  case accessibility = "Privacy_Accessibility"

  var url: URL {
    URL(string: "x-apple.systempreferences:com.apple.preference.security?\(rawValue)")!
  }

  var title: String {
    switch self {
    case .microphone: return "麦克风"
    case .screen: return "录屏与系统录音"
    case .accessibility: return "辅助功能"
    }
  }
}

struct TerraAccess: Equatable {
  let microphone: AVAuthorizationStatus
  let screen: Bool
  let accessibility: Bool

  static func current() -> Self {
    Self(
      microphone: AVCaptureDevice.authorizationStatus(for: .audio),
      screen: CGPreflightScreenCaptureAccess(), accessibility: AXIsProcessTrusted())
  }

  func allows(_ permission: TerraPermission) -> Bool {
    switch permission {
    case .microphone: return microphone == .authorized
    case .screen: return screen
    case .accessibility: return accessibility
    }
  }
  var missing: Set<TerraPermission> { Set(TerraPermission.allCases.filter { !allows($0) }) }
  var ready: Bool { missing.isEmpty }
  var canUseText: Bool { screen && accessibility }

  var fields: [String: Any] {
    ["mic": microphone.rawValue, "screen": screen, "ax": accessibility, "enforceAll": true]
  }
}

/// A dismissal lasts until an explicit reopen or a fresh revocation. Polls
/// and partial progress must never bring the same dismissed window back.
struct PermissionGate {
  private(set) var access: TerraAccess?
  enum Presentation { case present, update, hide }

  mutating func check(_ next: TerraAccess, requested: Bool = false) -> Presentation {
    let previous = access
    access = next
    if next.ready { return .hide }
    if requested { return .present }
    if let previous, !next.missing.isSubset(of: previous.missing) { return .present }
    return .update
  }
}

@MainActor
final class PermissionController: NSObject {
  private let read: () -> TerraAccess
  private let open: (URL) -> Bool
  private let changed: (TerraAccess, Bool) -> Void
  private var gate = PermissionGate()
  private var timer: Timer?
  private var askingForMic = false
  private(set) var window: PermissionWindow?
  var ready: Bool { gate.access?.ready == true }
  var canUseText: Bool { gate.access?.canUseText == true }

  init(
    read: @escaping () -> TerraAccess = TerraAccess.current,
    open: @escaping (URL) -> Bool = { NSWorkspace.shared.open($0) },
    changed: @escaping (TerraAccess, Bool) -> Void
  ) {
    self.read = read
    self.open = open
    self.changed = changed
  }

  func start() {
    guard timer == nil else { return }
    let timer = Timer(timeInterval: 2, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { _ = self?.refresh() }
    }
    self.timer = timer
    timer.tolerance = 0.25
    RunLoop.main.add(timer, forMode: .common)
    NotificationCenter.default.addObserver(
      self, selector: #selector(recheck(_:)),
      name: NSApplication.didBecomeActiveNotification, object: nil)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(recheck(_:)),
      name: NSWorkspace.didWakeNotification, object: nil)
    refresh()
  }

  func stop() {
    timer?.invalidate()
    timer = nil
    NotificationCenter.default.removeObserver(self)
    NSWorkspace.shared.notificationCenter.removeObserver(self)
    window?.orderOut(nil)
  }

  @objc private func recheck(_ notification: Notification) { refresh() }

  @discardableResult func refresh(requested: Bool = false) -> TerraAccess {
    let current = read()
    let previous = gate.access
    let presentation = gate.check(current, requested: requested)
    if previous != current { changed(current, previous?.ready == true) }
    if presentation == .hide {
      if window?.isVisible == true { window?.orderOut(nil) }
      return current
    }
    if window == nil && presentation != .present { return current }
    if window == nil {
      window = PermissionWindow(
        jump: { [weak self] in self?.jump($0) },
        check: { [weak self] in self?.refresh(requested: true) })
    }
    if previous != current || requested { window?.update(current) }
    if presentation == .present && (requested || window?.isVisible != true) {
      window?.reveal()
    }
    return current
  }

  private func jump(_ item: TerraPermission) {
    // Unlike the two panes with a + button, the microphone list only
    // contains apps that have requested access. Never prompt on a timer.
    if item == .microphone && read().microphone == .notDetermined {
      guard !askingForMic else { return }
      askingForMic = true
      AVCaptureDevice.requestAccess(for: .audio) { [weak self] _ in
        DispatchQueue.main.async {
          guard let self else { return }
          self.askingForMic = false
          self.refresh()
          self.openPane(item)
        }
      }
      return
    }
    openPane(item)
  }

  private func openPane(_ item: TerraPermission) {
    if !open(item.url) {
      window?.showError("请手动打开「系统设置 → 隐私与安全性 → \(item.title)」。")
    }
  }
}
