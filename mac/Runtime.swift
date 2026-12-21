import AVFoundation
import AppKit

func emit(_ value: Obj) {
  #if TERRA_APP
    guard link.started else { return }
  #endif
  guard var bytes = try? JSONSerialization.data(withJSONObject: value) else { return }
  bytes.append(10)
  try? commandOutput.write(contentsOf: bytes)
}
#if TERRA_APP
  var previousApplication: NSRunningApplication?
#endif
let app = NSApplication.shared
let recorder = MainActor.assumeIsolated { Recorder() }
#if TERRA_APP
  let quiet = false
#else
  let quiet = CommandLine.arguments.contains("--quiet")
#endif
// Avoid two live listeners posting duplicate events. The test bridge is headless.
var instance: Int32 = -1
#if TERRA_APP
  var link: WorkerLink!
  @MainActor var repairingModels = false
  @MainActor let composer = TextComposer { text in
    guard !repairingModels, permissions.refresh().canUseText, link.started else {
      if !repairingModels { permissions.refresh(requested: true) }
      return false
    }
    emit(["event": "text", "text": text])
    return true
  }
  @MainActor func setRepairingModels(_ repairing: Bool) {
    repairingModels = repairing
    if repairing {
      cancelComputerInput()
      mic.stop()
      recorder.stop { _ in }
      composer.dismiss()
      emit(["event": "modelsUnavailable"])
      panel.setPermissionBlocked(true)
    } else {
      let access = permissions.refresh()
      panel.setPermissionBlocked(!access.canUseText)
      if access.canUseText && !link.started {
        do { try link.start() } catch { lifecycle.end("无法启动 Terra 后端，请检查应用是否完整。") }
      }
    }
  }
  var commandOutput: FileHandle { link.control }
  let mic = Mic(output: link.audio)
  private var modelWindow: TauriModelWindow?
#else
  let commandOutput = FileHandle.standardOutput
  let mic = Mic()
  private var modelWindow: ModelWindow?
#endif
private var openingModels = false
private let screenTextQueue = DispatchQueue(label: "local.terra.screen-text", qos: .userInitiated)

@MainActor private func showModels(_ message: String? = nil) {
  openingModels = false
  if modelWindow?.isVisible != true {
    #if TERRA_APP
      modelWindow = TauriModelWindow(message: message)
    #else
      modelWindow = ModelWindow(settings: ModelSettings(), message: message)
    #endif
  }
  modelWindow?.reveal()
}

@MainActor func panelAction(_ event: String) {
  if event == "mute" || event == "unmute" {
    mic.setMuted(event == "mute")
    return
  }
  #if TERRA_APP
    if repairingModels && (event == "toggle" || event == "compose") {
      postToDesktop("revealDownloads")
      return
    }
    if event == "compose" {
      if composer.isVisible { composer.dismiss(); return }
      if openingModels || modelWindow?.isVisible == true { modelWindow?.reveal(); return }
      guard permissions.refresh().canUseText else {
        permissions.refresh(requested: true)
        return
      }
      if !panel.isVisible { panel.showPanel() }
      if !link.started {
        do { try link.start() } catch { lifecycle.end("无法启动 Terra 后端"); return }
      }
      cancelComputerInput()
      emit(["event": "compose"])
      return
    }
    if event == "toggle" || event == "models" { composer.dismiss() }
    if event == "reset" { composer.clear() }
    if event == "updates" {
      postToDesktop("updates", ["show": true])
      return
    }
    if event == "quit" {
      lifecycle.quit()
      return
    }
  #endif
  if event == "logs" {
    #if TERRA_APP
      let root = logRoot
    #else
      let root = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        .appendingPathComponent(".debug")
    #endif
    try? FileManager.default.createDirectory(
      at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    NSWorkspace.shared.open(root)
    return
  }
  if event == "models" {
    if modelWindow?.isVisible == true {
      showModels()
      return
    }
    #if TERRA_APP
      if !link.started {
        showModels()
        return
      }
    #endif
    // Wait for the recorder to flush before displaying a key entry field.
    openingModels = true
    cancelComputerInput()
    emit(["event": "models"])
    return
  }
  if event == "toggle", openingModels || modelWindow?.isVisible == true {
    modelWindow?.reveal()
    return
  }
  if event == "permissions" {
    permissions.refresh(requested: true)
    return
  }
  if event == "toggle", !permissions.refresh(requested: true).ready { return }
  cancelComputerInput()
  emit(["event": event])
}

let panel: VoicePanel = MainActor.assumeIsolated {
  #if TERRA_APP
    let panel = VoicePanel(supportsText: true) { event in panelAction(event) }
  #else
    let panel = VoicePanel { event in panelAction(event) }
  #endif
  #if !TERRA_APP
    if !quiet { panel.showPanel() }
  #endif
  return panel
}

let permissions: PermissionController = MainActor.assumeIsolated {
  PermissionController { state, wasReady in
    #if TERRA_APP
      if repairingModels { return }
      if !state.canUseText {
        composer.dismiss()
        if recorder.textActive { recorder.stop { _ in } }
        cancelComputerInput()
      }
      panel.setPermissionBlocked(!state.canUseText)
    #else
      panel.setPermissionBlocked(!state.ready)
    #endif
    if wasReady && !state.ready && !recorder.textActive {
      cancelComputerInput()
      mic.stop()
      recorder.stop { _ in }
    }
    #if TERRA_APP
      if state.ready && !link.started {
        do { try link.start() } catch {
          lifecycle.end("无法启动 Terra 后端，请检查应用是否完整。")
          return
        }
      }
    #endif
    var message = state.fields
    message["event"] = "permission_change"
    emit(message)
  }
}

#if TERRA_APP
  let lifecycle = MainActor.assumeIsolated {
    MacSession(panel, previous: previousApplication)
  }
  @MainActor func modelsClosed() {
    modelWindow = nil
    lifecycle.restoreTarget()
  }
  @MainActor func reopen() {
    if modelWindow?.isVisible == true { modelWindow?.reveal() }
    else if permissions.window?.isVisible == true { permissions.window?.reveal() }
    else { lifecycle.toggleFromDock() }
  }
#endif

// The independent window capture does not include our HUD. Keep the stop button
// available by moving it to the opposite edge before hit testing the actual point.
@MainActor func clearPanel(at point: CGPoint) throws {
  guard panel.isVisible, let primary = NSScreen.screens.first else { return }
  let p = CGPoint(x: point.x, y: primary.frame.maxY - point.y)
  guard panel.makeRoom(at: p) else { throw Issue("请将语音面板移出目标区域") }
}

var monitor: Any?
#if TERRA_APP
  // Only a planner observation can restore focus. The guard is rechecked on
  // every wake-up and again after capture, including Escape and manual takeover.
  @MainActor private func focusedFrame(
    _ request: Obj, recovery: FocusRecovery, reply: @escaping (Obj) -> Void
  ) {
    guard let session = recorder.liveSession else { reply(["error": "录屏未启动"]); return }
    let epoch = computerInputEpoch
    func allowed() -> Bool {
      epoch == computerInputEpoch && recorder.liveSession == session && lifecycle.canRestoreFocus
        && !repairingModels && !openingModels && modelWindow?.isVisible != true
        && permissions.window?.isVisible != true && !composer.isVisible
        && (recorder.textActive ? permissions.canUseText : permissions.ready)
    }
    Task { @MainActor in
      var recovery = recovery
      guard let pid = await recovery.settle(dock: ComputerWorkspace.lastDockTarget,
                                             previous: lifecycle.previous, allowed: allowed)
      else {
        reply(["error": allowed() ? "暂时无法确认前台应用" : "任务已打断"])
        return
      }
      guard allowed() else { reply(["error": "任务已打断"]); return }
      var params = request
      params["freshFrame"] = recovery.needsFreshFrame
      recorder.computerFrame(params) { frame in
        guard allowed() else { reply(["error": "任务已打断"]); return }
        guard frame["jpeg"] != nil else { reply(frame); return }
        guard FocusRecovery.matches(frame, expected: pid,
          current: NSWorkspace.shared.frontmostApplication?.processIdentifier)
        else { reply(["error": "采集期间前台已变化"]); return }
        var result = frame
        result["workspace"] = ComputerWorkspace.inventory()
        if case .quit(let originalPID) = recovery.intent,
          let original = ComputerWorkspace.lastKeyTarget, original.processIdentifier == originalPID
        {
          result["quitTargetRunning"] = !original.isTerminated
        }
        reply(result)
      }
    }
  }
#endif

@MainActor func route(_ r: Obj) {
  let id = r["id"] as? Int ?? 0
  func reply(_ obj: Obj) {
    var msg = obj
    msg["id"] = id
    emit(msg)
  }
  do {
    #if TERRA_APP
      if repairingModels, let op = r["op"] as? String,
        ["listen", "recordStart", "computer", "computerFrame", "screenText", "modelProfile"].contains(op)
      {
        throw Issue("模型不完整，Terra 已暂停")
      }
    #endif
    switch r["op"] as? String {
    #if TERRA_APP
    case "openText":
      guard !repairingModels, permissions.canUseText, !openingModels, modelWindow?.isVisible != true else { return }
      composer.present(below: panel)
      return
    #endif
    case "status":
      panel.update(r)
      if !panel.permissionBlocked, panel.isVisible, r["phase"] as? String == "result",
        let text = r["text"] as? String
      {
        panel.reply.present(
          text, layout: r["layout"] as? Obj, avoiding: panel.frame,
          snapshot: recorder.replySnapshotProvider(),
          placed: { frame, display, anchored, analyzed in
            emit([
              "event": "reply_placed", "displayID": display, "anchored": anchored,
              "analyzed": analyzed, "bounds": [frame.minX, frame.minY, frame.width, frame.height],
            ])
          })
      }
      return
    case "openModels" where !quiet:
      showModels(r["message"] as? String)
    case "modelProfile" where !quiet:
      let textOnly = r["textOnly"] as? Bool == true
      guard (textOnly ? permissions.canUseText : permissions.ready), !openingModels, modelWindow?.isVisible != true else {
        reply(["error": "请先完成设置"])
        return
      }
      Task { @MainActor in
        do {
          let profile = try await Task.detached(priority: .userInitiated) {
            try ModelSettings().profile(textOnly: textOnly)
          }.value
          reply(profile)
        } catch {
          reply(["error": error.localizedDescription])
        }
      }
    case "screenText" where !quiet:
      guard (permissions.ready || (recorder.textActive && permissions.canUseText)), let jpeg = r["jpeg"] as? String else { throw Issue("无法读取屏幕文字") }
      screenTextQueue.async {
        let items = try? ScreenText.recognize(jpeg)
        DispatchQueue.main.async {
          if let items { reply(["items": items]) } else { reply(["error": "本机屏幕文字识别失败"]) }
        }
      }
    case "permissions":
      if quiet {
        var fields = TerraAccess.current().fields
        fields.removeValue(forKey: "enforceAll")
        reply(fields)
      } else {
        reply(permissions.refresh().fields)
      }
    case "request" where !quiet:
      permissions.refresh(requested: true)
      reply([:])
    case "request":
      if !AXIsProcessTrusted() {
        _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
      }
      if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
      reply([:])
    case "catalog" where quiet: reply(["apps": catalog()])
    case "front":
      let f = try foreground()
      reply([
        "pid": Int(f.processIdentifier), "app": f.localizedName ?? "",
        "bundle": f.bundleIdentifier ?? "",
      ])
    case "computerFrame":
      guard quiet || permissions.ready || (recorder.textActive && permissions.canUseText) else { throw Issue("Terra 权限不足") }
      #if TERRA_APP
        if let recovery = FocusRecovery(r) {
          focusedFrame(r, recovery: recovery, reply: reply)
          return
        }
      #endif
      recorder.computerFrame(r) { frame in
        var result = frame
        if frame["jpeg"] != nil && r["preview"] as? Bool != true {
          result["workspace"] = ComputerWorkspace.inventory()
        }
        reply(result)
      }
    case "cancelComputer":
      cancelComputerInput()
      reply([:])
    case "computer":
      guard quiet || permissions.ready || (recorder.textActive && permissions.canUseText) else { throw Issue("Terra 权限不足") }
      if r["hideReply"] as? Bool == true { panel.reply.dismiss() }
      let epoch = computerInputEpoch
      Task { @MainActor in
        panel.reply.beginInput()
        defer { panel.reply.endInput() }
        do { reply(try await computerInput(r, epoch: epoch)) } catch {
          reply(["error": (error as? Issue)?.reason ?? "电脑输入失败"])
        }
      }
    case "scene" where quiet: reply(try Scene().summary)
    case "videoFrame" where quiet, "pinFrame" where quiet: recorder.videoFrame(r, completion: reply)
    case "snapshot" where quiet:
      Task { @MainActor in
        do { reply(try await snapshot(r)) } catch {
          reply(["error": (error as? Issue)?.reason ?? "无法捕获前台窗口"])
        }
      }
    case "open" where quiet: try launch(r["appID"] as? String ?? "", answer: reply)
    case "recordStart":
      let textOnly = r["textOnly"] as? Bool == true
      guard quiet || (textOnly ? permissions.refresh().canUseText : permissions.refresh().ready)
      else { throw Issue("Terra 权限不足") }
      guard let directory = r["directory"] as? String else { throw Issue("录屏路径缺失") }
      ComputerWorkspace.clearTargets()
      recorder.start(directory: directory, textOnly: textOnly) { result in
        #if TERRA_APP
          if textOnly && result["error"] == nil { composer.clear() }
        #endif
        reply(result)
      }
    case "recordStop":
      ComputerWorkspace.clearTargets()
      recorder.stop(completion: reply)
    case "listen":
      guard quiet || permissions.refresh().ready else { throw Issue("Terra 权限不足") }
      mic.start { error in if let err = error { reply(["error": err]) } else { reply(["ok": true]) }
      }
    case "forget":
      lastImage = nil
      observed = nil
      reply([:])
    case "mute":
      cancelComputerInput()
      lastImage = nil
      observed = nil
      mic.stop()
      reply([:])
    case "exit":
      cancelComputerInput()
      mic.stop()
      #if TERRA_APP
        lifecycle.end()
      #else
        app.terminate(nil)
      #endif
    #if TERRA_APP
      case "launchError":
        lifecycle.end(r["message"] as? String ?? "无法启动内置服务")
    #endif
    default:
      // Older regression fixtures talk to the headless bridge only.
      guard quiet else { throw Issue("未知的电脑接口") }
      reply(try execute(r))
    }
  } catch { reply(["error": (error as? Issue)?.reason ?? "操作失败"]) }
}
@MainActor func startRuntime() throws {
  umask(0o077)
  if !quiet {
    let lock = NSTemporaryDirectory() + "local.terra.voice.lock"
    instance = open(lock, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
    guard instance >= 0, flock(instance, LOCK_EX | LOCK_NB) == 0 else {
      throw Issue("已有一个 Terra 语音面板在运行。请先退出原有实例。")
    }
  }
  #if TERRA_APP
    link = try WorkerLink()
    lifecycle.start()
  #else
    app.setActivationPolicy(.accessory)
    if !quiet { permissions.start() }
  #endif
  if !quiet {
    #if TERRA_APP
      // The global monitor does not receive keystrokes delivered to Terra.
      // Leave text editing and settings windows to their own key handlers.
      _ = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { e in
        guard e.keyCode == 53, e.cgEvent?.getIntegerValueField(.eventSourceUserData) != marker
        else { return e }
        let stopped = MainActor.assumeIsolated {
          guard lifecycle.canRestoreFocus, recorder.liveSession != nil, !composer.isVisible
          else { return false }
          cancelComputerInput()
          emit(["event": "stop"])
          return true
        }
        return stopped ? nil : e
      }
    #endif
    monitor = NSEvent.addGlobalMonitorForEvents(matching: [
      .keyDown, .leftMouseDown, .rightMouseDown, .scrollWheel,
    ]) { e in
      if e.cgEvent?.getIntegerValueField(.eventSourceUserData) == marker { return }
      MainActor.assumeIsolated { cancelComputerInput() }
      #if TERRA_APP
        if e.type == .keyDown && e.keyCode == 17 && !e.isARepeat
          && e.modifierFlags.intersection([.control, .option, .command, .shift]) == [.control, .option]
        {
          MainActor.assumeIsolated { panelAction("compose") }
          return
        }
      #endif
      if e.type == .keyDown && e.keyCode == 53 {
        emit(["event": "stop"])
      } else if e.type == .keyDown && e.keyCode == 49
        && e.modifierFlags.contains([.control, .option]) && !e.isARepeat
      {
        MainActor.assumeIsolated {
          if !panel.isVisible { panel.showPanel() }
          panelAction("toggle")
        }
      } else {
        emit(["event": "takeover"])
      }
    }
  }
  MainActor.assumeIsolated {
    recorder.onFailure = { message in emit(["event": "recordError", "message": message]) }
  }
  MainActor.assumeIsolated {
    mic.onLevel = { bands in panel.audioLevel(bands) }
  }
  mic.onFailure = { message in emit(["event": "micError", "message": message]) }
  DispatchQueue.global(qos: .userInitiated).async {
    func receive(_ data: Data) {
      if let obj = try? JSONSerialization.jsonObject(with: data) as? Obj {
        DispatchQueue.main.async { route(obj) }
      }
    }
    #if TERRA_APP
      receiveControlMessages(from: link.control, onMessage: receive)
    #else
      while let line = readLine() { receive(Data(line.utf8)) }
    #endif
    DispatchQueue.main.async {
      cancelComputerInput()
      mic.stop()
      #if TERRA_APP
        lifecycle.end("内置服务已意外停止，请重新打开 Terra。")
      #else
        app.terminate(nil)
      #endif
    }
  }
}
