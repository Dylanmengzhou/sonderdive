import AppKit
import Foundation

// The Rust host owns NSApplication and the webviews. Only presentation events
// cross into the UI. Audio, frames and modelProfile use WorkerLink exclusively.
public typealias DesktopSink = @convention(c) (UnsafePointer<CChar>) -> Void
private var desktopSink: DesktopSink?
var devRoot: URL?
var logRoot: URL {
  devRoot?.appendingPathComponent(".debug") ??
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Terra")
}

@MainActor func postToDesktop(_ event: String, _ payload: Obj = [:]) {
  guard let sink = desktopSink,
    let data = try? JSONSerialization.data(withJSONObject: ["event": event, "payload": payload])
  else { return }
  String(decoding: data, as: UTF8.self).withCString(sink)
}

@MainActor final class TauriModelWindow {
  private let message: String?
  private(set) var isVisible = false
  init(message: String?) { self.message = message }
  func reveal() {
    postToDesktop("models", ["message": message ?? "", "reload": !isVisible])
    isVisible = true
  }
}

@MainActor final class PermissionWindow {
  private let jump: (TerraPermission) -> Void
  private let check: () -> Void
  private(set) var isVisible = false
  private var state: Obj = [:]

  init(jump: @escaping (TerraPermission) -> Void, check: @escaping () -> Void) {
    self.jump = jump
    self.check = check
  }
  func update(_ access: TerraAccess) {
    state = ["mic": access.allows(.microphone), "ax": access.accessibility, "screen": access.screen]
    if isVisible { postToDesktop("permissions", state) }
  }
  func reveal() {
    isVisible = true
    postToDesktop("permissions", state.merging(["show": true]) { _, new in new })
  }
  func showError(_ text: String) { postToDesktop("permissions", ["error": text]) }
  func orderOut(_ sender: Any?) {
    if isVisible { postToDesktop("hidePermissions") }
    isVisible = false
  }
  func closed() { isVisible = false }
  func action(_ name: String) {
    guard isVisible else { return }
    if name == "refresh" { check() }
    if let item = TerraPermission(rawValue: name) { jump(item) }
  }
}

@_cdecl("terra_start")
public func terraStart(_ sink: DesktopSink, _ root: UnsafePointer<CChar>?) -> Int32 {
  MainActor.assumeIsolated {
    desktopSink = sink
    devRoot = root.map { URL(fileURLWithPath: String(cString: $0), isDirectory: true) }
    previousApplication = NSWorkspace.shared.frontmostApplication
    do { try startRuntime(); return 0 } catch {
      MacSession.alert((error as? Issue)?.reason ?? "无法连接内置服务。")
      return 1
    }
  }
}

@_cdecl("terra_style_window")
public func styleWindow(_ ptr: UnsafeRawPointer) {
  MainActor.assumeIsolated {
    let window = Unmanaged<NSWindow>.fromOpaque(ptr).takeUnretainedValue()
    window.standardWindowButton(.miniaturizeButton)?.isHidden = true
    window.standardWindowButton(.zoomButton)?.isHidden = true
  }
}

@_cdecl("terra_action")
public func terraAction(_ utf8: UnsafePointer<CChar>) {
  let action = String(cString: utf8)
  MainActor.assumeIsolated {
    switch action {
    case "updateAvailable", "updateCurrent": panel.updateAvailable = action == "updateAvailable"
    case "modelsUnavailable": setRepairingModels(true)
    case "modelsRestored": setRepairingModels(false)
    case "reopen": reopen()
    case "reveal": lifecycle.reveal()
    case "recordings": lifecycle.recordings()
    case "models", "logs", "quit": panelAction(action)
    case "modelsClosed": modelsClosed()
    case "permissionsClosed":
      permissions.window?.closed()
      lifecycle.restoreTarget()
    default: permissions.window?.action(action)
    }
  }
}

// Settings run off the main thread. The response type has no credential fields.
// Each call owns its returned buffer until the Rust caller frees it.
@_cdecl("terra_settings")
public func terraSettings(_ utf8: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
  do {
    let data = try SettingsCommand.perform(Data(bytes: utf8, count: strlen(utf8)), in: ModelSettings())
    return strdup(String(decoding: data, as: UTF8.self))
  } catch {
    let message = (error as? ModelProblem)?.errorDescription ?? "无法处理设置，请检查输入。"
    guard let data = try? JSONEncoder().encode(["error": message]) else { return nil }
    return strdup(String(decoding: data, as: UTF8.self))
  }
}

@_cdecl("terra_free")
public func terraFree(_ ptr: UnsafeMutablePointer<CChar>) { free(ptr) }
