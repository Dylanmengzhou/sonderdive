import AppKit
import Darwin

/// The Tauri process and its worker use private control and audio sockets.
/// Neither endpoint listens on a network port.
final class WorkerLink {
  let control: FileHandle
  let audio: FileHandle
  private var endpoints: (FileHandle, FileHandle)?
  var started: Bool { endpoints == nil }

  private static func pair() throws -> (FileHandle, FileHandle) {
    var pair = [Int32](repeating: -1, count: 2)
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0 else { throw POSIXError(.ENFILE) }
    let endpoints = pair.map { fd -> FileHandle in
      _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
      _ = fcntl(fd, F_SETNOSIGPIPE, 1)
      return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }
    return (endpoints[0], endpoints[1])
  }

  init() throws {
    let (commands, worker) = try Self.pair()
    let (pcm, sink) = try Self.pair()
    control = commands
    audio = pcm
    endpoints = (worker, sink)
  }

  // Let the permissions UI work even before an API key is configured.
  // Do not load model workers while first-run setup is incomplete.
  func start() throws {
    guard let (worker, sink) = endpoints else { return }
    let executable = devRoot?.appendingPathComponent("backend/target/release/terra-backend")
      ?? Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/terra-backend")
    // Move both sources above 4 before mapping to 3/4. This also works when
    // Finder supplies no open file descriptors except the standard streams.
    let ctl = fcntl(worker.fileDescriptor, F_DUPFD_CLOEXEC, 5)
    guard ctl >= 0 else { throw POSIXError(.EMFILE) }
    defer { close(ctl) }
    let mic = fcntl(sink.fileDescriptor, F_DUPFD_CLOEXEC, 5)
    guard mic >= 0 else { throw POSIXError(.EMFILE) }
    defer { close(mic) }
    var actions: posix_spawn_file_actions_t?
    var attrs: posix_spawnattr_t?
    func check(_ rc: Int32) throws {
      if rc != 0 { throw POSIXError(POSIXErrorCode(rawValue: rc) ?? .EIO) }
    }
    try check(posix_spawn_file_actions_init(&actions))
    defer { posix_spawn_file_actions_destroy(&actions) }
    try check(posix_spawnattr_init(&attrs))
    defer { posix_spawnattr_destroy(&attrs) }
    try check(posix_spawnattr_setflags(&attrs, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT)))
    try check(posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0))
    try check(posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0))
    try check(posix_spawn_file_actions_addinherit_np(&actions, 2))
    try check(posix_spawn_file_actions_adddup2(&actions, ctl, 3))
    try check(posix_spawn_file_actions_adddup2(&actions, mic, 4))
    var pid: pid_t = 0
    let path = strdup(executable.path)
    defer { free(path) }
    let variables: [String] = [
      "HOME=" + NSHomeDirectory(), "TMPDIR=" + NSTemporaryDirectory(),
      "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=en_US.UTF-8",
    ]
    let env = variables.map { strdup($0) }
    defer { for value in env { free(value) } }
    let mode = strdup("--attached-dev")
    defer { free(mode) }
    let arguments = devRoot == nil ? [path, nil] : [path, mode, nil]
    try check(posix_spawn(&pid, executable.path, &actions, &attrs, arguments, env + [nil]))
    endpoints = nil
    let child = pid
    DispatchQueue.global(qos: .utility).async {
      while waitpid(child, nil, 0) < 0 && errno == EINTR {}
    }
  }
}

@MainActor
final class MacSession: NSObject {
  private let hud: VoicePanel
  private var closing = false
  private var finished = false
  private(set) var previous: NSRunningApplication?
  var canRestoreFocus: Bool {
    !closing && !finished && NSApp.keyWindow == nil && NSApp.modalWindow == nil
  }
  init(_ hud: VoicePanel, previous: NSRunningApplication?) {
    self.hud = hud
    self.previous = previous
    super.init()
    NotificationCenter.default.addObserver(
      self, selector: #selector(permissionWindowResigned(_:)),
      name: NSWindow.didResignKeyNotification,
      object: nil)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(rememberApp(_:)),
      name: NSWorkspace.didActivateApplicationNotification, object: nil)
  }
  @objc private func permissionWindowResigned(_ note: Notification) {
    guard let window = note.object as? NSWindow, window.canBecomeKey else { return }
    DispatchQueue.main.async { self.restoreTarget() }
  }
  @objc private func rememberApp(_ note: Notification) {
    if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
      app.processIdentifier != getpid()
    {
      previous = app
    }
  }
  func restoreTarget() {
    guard !closing && !finished, NSApp.isActive, NSApp.keyWindow == nil,
      let previous, !previous.isTerminated, previous.processIdentifier != getpid()
    else { return }
    NSApp.yieldActivation(to: previous)
    previous.activate()
  }
  func start() {
    // Tao owns the app delegate. Supply the optional Dock menu only when
    // it has no implementation, without replacing Tao's lifecycle methods.
    if let delegate = NSApp.delegate {
      let selector = NSSelectorFromString("applicationDockMenu:")
      if !delegate.responds(to: selector) {
        let menu: @convention(block) (AnyObject, NSApplication) -> NSMenu = { [weak self] _, _ in
          self?.dockMenu() ?? NSMenu()
        }
        class_addMethod(type(of: delegate), selector, imp_implementationWithBlock(menu), "@@:@")
      }
    }
    hud.dockPosition = { ComputerWorkspace.ownDockCenter() }
    hud.showPanel()
    permissions.start()
    DispatchQueue.main.async { self.restoreTarget() }
  }

  private func dockMenu() -> NSMenu {
    let menu = NSMenu()
    menu.addItem(withTitle: "显示控制面板", action: #selector(reveal), keyEquivalent: "").target = self
    menu.addItem(withTitle: "模型设置…", action: #selector(modelSettings), keyEquivalent: ",").target =
      self
    menu.addItem(withTitle: "打开日志文件夹", action: #selector(logs), keyEquivalent: "").target = self
    menu.addItem(withTitle: "打开回放文件夹", action: #selector(recordings), keyEquivalent: "").target =
      self
    return menu
  }
  @objc private func modelSettings() { panelAction("models") }
  @objc private func logs() { panelAction("logs") }
  @objc func recordings() {
    let folder = logRoot.appendingPathComponent("recordings")
    NSWorkspace.shared.open(FileManager.default.fileExists(atPath: folder.path) ? folder : logRoot)
  }
  func toggleFromDock() {
    guard !closing && !finished else { return }
    hud.toggleFromDock()
    DispatchQueue.main.async { self.restoreTarget() }
  }
  @objc func reveal() {
    guard !closing && !finished else { return }
    hud.showPanel()
    guard permissions.refresh(requested: true).ready else { return }
    // Keep the user's previous app as the keyboard and computer-control target.
    DispatchQueue.main.async { self.restoreTarget() }
  }
  func quit() {
    guard !closing && !finished else { return }
    closing = true
    permissions.stop()
    if !link.started { end(); return }
    cancelComputerInput()
    emit(["event": "quit"])
  }
  func end(_ failure: String? = nil) {
    guard !finished else { return }
    finished = true
    if let failure, !closing { Self.alert(failure) }
    postToDesktop("quit")
  }
  static func alert(_ message: String) {
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = "Terra 无法继续运行"
    alert.informativeText = message
    alert.runModal()
  }
}
