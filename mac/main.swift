import AVFoundation
import AppKit

func emit(_ value: Obj) {
  guard var bytes = try? JSONSerialization.data(withJSONObject: value) else { return }
  bytes.append(10)
  FileHandle.standardOutput.write(bytes)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let mic = Mic()
let recorder = MainActor.assumeIsolated { Recorder() }
umask(0o077)
let quiet = CommandLine.arguments.contains("--quiet")
// Avoid two live listeners posting duplicate events. The test bridge is headless.
var instance: Int32 = -1
if !quiet {
  let lock = NSTemporaryDirectory() + "local.terra.voice.lock"
  instance = open(lock, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
  if instance < 0 || flock(instance, LOCK_EX | LOCK_NB) != 0 {
    FileHandle.standardError.write(Data("请检查已打开的 Terra 语音面板。\n".utf8))
    exit(1)
  }
}
let panel = NSPanel(
  contentRect: NSRect(x: 0, y: 0, width: 560, height: 110),
  styleMask: [.nonactivatingPanel, .titled, .fullSizeContentView], backing: .buffered, defer: false)
panel.isFloatingPanel = true
panel.hidesOnDeactivate = false
panel.titleVisibility = .hidden
panel.titlebarAppearsTransparent = true
panel.isMovableByWindowBackground = true
panel.level = .floating
panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
panel.backgroundColor = NSColor(calibratedRed: 0.075, green: 0.095, blue: 0.12, alpha: 0.97)
panel.appearance = NSAppearance(named: .darkAqua)
panel.contentView?.wantsLayer = true
let status = NSTextField(labelWithString: "正在准备…")
status.frame = NSRect(x: 16, y: 31, width: 528, height: 23)
status.font = .systemFont(ofSize: 14, weight: .medium)
status.lineBreakMode = .byTruncatingTail
panel.contentView!.addSubview(status)
var rememberedTurns = 0
let sessionInfo = NSTextField(labelWithString: "")
sessionInfo.frame = NSRect(x: 16, y: 9, width: 440, height: 18)
sessionInfo.font = .systemFont(ofSize: 12)
sessionInfo.textColor = .secondaryLabelColor
sessionInfo.lineBreakMode = .byTruncatingTail
panel.contentView!.addSubview(sessionInfo)
let title = NSTextField(labelWithString: "Terra · 音视频")
title.frame = NSRect(x: 13, y: 66, width: 87, height: 24)
title.font = .systemFont(ofSize: 13, weight: .semibold)
title.textColor = .systemMint
panel.contentView!.addSubview(title)
final class Actions: NSObject {
  @objc func button(_ sender: NSButton) {
    guard let id = sender.identifier?.rawValue else { return }
    if id == "approve" {
      guard !sender.isHidden, sender.tag > 0 else { return }
      emit(["event": id, "reviewId": sender.tag])
    } else {
      emit(["event": id])
    }
  }
}
let handler = Actions()
func button(_ title: String, _ id: String, _ x: Int, _ w: Int) -> NSButton {
  let b = NSButton(title: title, target: handler, action: #selector(Actions.button(_:)))
  b.identifier = NSUserInterfaceItemIdentifier(id)
  b.bezelStyle = .rounded
  b.frame = NSRect(x: x, y: 61, width: w, height: 34)
  panel.contentView!.addSubview(b)
  return b
}
let replay = button("回放日志", "replay", 462, 86)
replay.frame = NSRect(x: 462, y: 1, width: 86, height: 30)
replay.toolTip = "查看上一次录屏、原声与操作时间线"
let start = button("开始语音", "toggle", 101, 104)
start.toolTip = "暂停或继续麦克风，保留当前会话（⌃⌥空格）"
let reset = button("清空记忆", "reset", 207, 89)
reset.toolTip = "清空当前会话记忆，从新话题开始"
reset.setAccessibilityLabel("清空当前会话记忆")
reset.setAccessibilityHelp("先前的指令将不再用于后续对话。")
let approve = button("确认执行", "approve", 207, 89)
approve.isHidden = true
let stop = button("停止 Esc", "stop", 298, 94)
let draw = button("去画画", "drawing", 394, 88)
let quit = button("退出", "quit", 483, 66)
if let r = NSScreen.main?.visibleFrame {
  panel.setFrameOrigin(CGPoint(x: r.midX - 280, y: r.minY + 12))
}
if !quiet { panel.orderFrontRegardless() }

// The independent window capture does not include our HUD. Keep the stop button
// available by moving it to the opposite edge before hit testing the actual point.
@MainActor func clearPanel(at point: CGPoint) throws {
  guard panel.isVisible, let primary = NSScreen.screens.first else { return }
  let p = CGPoint(x: point.x, y: primary.frame.maxY - point.y)
  let frame = panel.frame
  guard frame.insetBy(dx: -2, dy: -2).contains(p) else { return }
  guard let visible = panel.screen?.visibleFrame else { throw Issue("无法定位语音面板所在屏幕") }
  let x = min(max(frame.minX, visible.minX), visible.maxX - frame.width)
  let edges = [visible.minY + 12, visible.maxY - frame.height - 12]
  let choices = edges.map { NSRect(origin: CGPoint(x: x, y: $0), size: frame.size) }
  guard
    let next = choices.first(where: {
      visible.contains($0) && !$0.insetBy(dx: -2, dy: -2).contains(p)
    })
  else { throw Issue("请将语音面板移出目标区域") }
  panel.setFrame(next, display: true, animate: false)
}

var monitor: Any?
if !quiet {
  monitor = NSEvent.addGlobalMonitorForEvents(matching: [
    .keyDown, .leftMouseDown, .rightMouseDown, .scrollWheel,
  ]) { e in
    if e.cgEvent?.getIntegerValueField(.eventSourceUserData) == marker { return }
    if e.type == .keyDown && e.keyCode == 53 {
      emit(["event": "stop"])
    } else if e.type == .keyDown && e.keyCode == 49
      && e.modifierFlags.contains([.control, .option]) && !e.isARepeat
    {
      emit(["event": "toggle"])
    } else {
      emit(["event": "takeover"])
    }
  }
}
MainActor.assumeIsolated {
  recorder.onFailure = { message in emit(["event": "recordError", "message": message]) }
}
mic.onFailure = { message in emit(["event": "micError", "message": message]) }
@MainActor func route(_ r: Obj) {
  let id = r["id"] as? Int ?? 0
  func reply(_ obj: Obj) {
    var msg = obj
    msg["id"] = id
    emit(msg)
  }
  do {
    switch r["op"] as? String {
    case "status":
      status.stringValue = r["text"] as? String ?? ""
      status.toolTip = status.stringValue
      let listening = r["listening"] as? Bool == true
      let drawing = r["drawing"] as? Bool == true
      draw.title = drawing ? "回到桌面" : "去画画"
      title.stringValue = drawing ? "Terra · 画笔" : "Terra · 音视频"
      draw.isEnabled = !listening && r["opening"] as? Bool != true
      start.isEnabled = r["opening"] as? Bool != true
      draw.toolTip = "先暂停语音，再切换 Kleki 画笔和通用桌面控制"
      if let turns = r["turns"] as? Int { rememberedTurns = max(0, turns) }
      start.title = listening ? "暂停语音" : (rememberedTurns > 0 ? "继续语音" : "开始语音")
      start.bezelColor = listening ? .systemGreen : nil
      approve.tag = r["reviewId"] as? Int ?? 0
      let review = approve.tag > 0
      reset.isHidden = review
      approve.isHidden = !review
      let recState = r["recording"] as? Bool == true
      replay.isEnabled = !recState && !listening
      sessionInfo.textColor = recState ? .systemRed : .secondaryLabelColor
      let micState = recState ? "● 正在录屏和录音" : (listening ? "准备录屏与麦克风" : "麦克风及录制已关")
      sessionInfo.stringValue = review
        ? "\(micState)  ·  20 秒内说「确认执行」或点击确认"
        : "已记住 \(rememberedTurns) 轮  ·  \(micState)  ·  ⌃⌥空格 暂停或继续"
      return
    case "permissions":
      reply([
        "ax": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess(),
        "mic": AVCaptureDevice.authorizationStatus(for: .audio).rawValue,
      ])
    case "request":
      if !AXIsProcessTrusted() {
        _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
      }
      if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
      reply([:])
    case "catalog": reply(["apps": catalog()])
    case "front":
      let f = try foreground()
      reply([
        "pid": Int(f.processIdentifier), "app": f.localizedName ?? "",
        "bundle": f.bundleIdentifier ?? "",
      ])
    case "scene": reply(try Scene().summary)
    case "videoFrame", "pinFrame": recorder.videoFrame(r, completion: reply)
    case "snapshot":
      Task { @MainActor in
        do { reply(try await snapshot(r)) } catch {
          reply(["error": (error as? Issue)?.reason ?? "无法捕获前台窗口"])
        }
      }
    case "open": try launch(r["appID"] as? String ?? "", answer: reply)
    case "recordStart":
      guard let directory = r["directory"] as? String else { throw Issue("录屏路径缺失") }
      recorder.start(directory: directory, completion: reply)
    case "recordStop":
      recorder.stop(completion: reply)
    case "listen":
      mic.start { error in if let err = error { reply(["error": err]) } else { reply(["ok": true]) }
      }
    case "forget":
      lastImage = nil
      observed = nil
      reply([:])
    case "mute":
      lastImage = nil
      observed = nil
      mic.stop()
      reply([:])
    case "exit":
      mic.stop()
      app.terminate(nil)
    default: reply(try execute(r))
    }
  } catch { reply(["error": (error as? Issue)?.reason ?? "操作失败"]) }
}
DispatchQueue.global(qos: .userInitiated).async {
  while let line = readLine() {
    if let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? Obj {
      DispatchQueue.main.async { route(obj) }
    }
  }
  DispatchQueue.main.async {
    mic.stop()
    app.terminate(nil)
  }
}
app.run()
