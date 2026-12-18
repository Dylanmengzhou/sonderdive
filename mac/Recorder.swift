import AVFoundation
import ScreenCaptureKit

@MainActor
final class Recorder {
  var onFailure: ((String) -> Void)?
  private var session: RecordingSession?
  // A typed command needs screen observations but never creates a recording.
  private var textGeneration = 0
  private(set) var textActive = false
  @available(macOS 15, *)
  private var textFeed: ScreenFeed?

  func beginText() {
    guard session == nil else { return }
    textGeneration &+= 1
    textActive = true
  }

  func endText() {
    textGeneration &+= 1
    textActive = false
    if #available(macOS 15, *) {
      textFeed?.stop {}
      textFeed = nil
    }
  }

  private var lastResult: Obj = ["displays": []]

  func start(directory: String, completion: @escaping (Obj) -> Void) {
    guard !textActive, session == nil else {
      completion(["error": "上一段录屏尚未结束"])
      return
    }
    lastResult = ["displays": []]
    guard #available(macOS 15, *) else {
      completion(["error": "录屏需要 macOS 15 或更高版本"])
      return
    }
    guard CGPreflightScreenCaptureAccess() else {
      completion(["error": "请授权屏幕录制后重新启动"])
      return
    }
    let url = URL(fileURLWithPath: directory, isDirectory: true)
    guard directory.hasPrefix("/"), FileManager.default.isWritableFile(atPath: url.path),
      (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
    else {
      completion(["error": "录屏目录不可写"])
      return
    }
    let group = CaptureGroup()
    session = group
    group.closed = { [weak self] result in
      self?.lastResult = result
      self?.session = nil
    }
    group.onFailure = { [weak self] reason in self?.onFailure?(reason) }
    group.start(url, completion)
  }

  func stop(completion: @escaping (Obj) -> Void) {
    guard let session else {
      completion(lastResult)
      return
    }
    session.stop(completion)
  }

  func videoFrame(_ request: Obj, completion: @escaping (Obj) -> Void) {
    guard #available(macOS 15, *), let group = session as? CaptureGroup else {
      completion(["error": "录屏未启动"])
      return
    }
    group.videoFrame(request, completion: completion)
  }

  func replySnapshotProvider() -> @MainActor () async -> ReplySnapshot? {
    if #available(macOS 15, *), let textFeed { return textFeed.finalSnapshotProvider() }
    return {
      guard #available(macOS 15, *), let group = self.session as? CaptureGroup else { return nil }
      return await group.replySnapshot()
    }
  }

  func computerFrame(_ request: Obj, completion: @escaping (Obj) -> Void) {
    if #available(macOS 15, *), textActive {
      if let textFeed { textFeed.read(request, completion: completion); return }
      let generation = textGeneration
      Task { @MainActor in
        do {
          let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
          guard textActive, generation == textGeneration else {
            completion(["error": "文字指令已取消"])
            return
          }
          if textFeed == nil { textFeed = ScreenFeed(content) }
          textFeed?.read(request, completion: completion)
        } catch { completion(["error": "无法读取屏幕，请检查录屏权限"]) }
      }
      return
    }
    guard #available(macOS 15, *), let group = session as? CaptureGroup else {
      completion(["error": "录屏未启动"])
      return
    }
    group.computerFrame(request, completion: completion)
  }
}

@MainActor
private protocol RecordingSession: AnyObject {
  func stop(_ completion: @escaping (Obj) -> Void)
}

private func epochMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

@available(macOS 15, *)
@MainActor
private final class DisplayTrack {
  let id: CGDirectDisplayID
  let url: URL
  let stream: SCStream
  let output: SCRecordingOutput
  let width: Int
  let height: Int
  var startedAt: Int64?
  var capturing = false
  var requestedStop = false
  var stopped = false
  var finalized = false
  var fileDuration: Double?

  init(_ display: SCDisplay, _ directory: URL, _ delegate: CaptureGroup) throws {
    id = display.displayID
    url = directory.appendingPathComponent("display-\(id).mp4")
    guard !FileManager.default.fileExists(atPath: url.path) else {
      throw CocoaError(.fileWriteFileExists)
    }
    let config = SCStreamConfiguration()
    let scale = min(1, 2560 / Double(max(display.width, display.height)))
    width = max(2, Int(Double(display.width) * scale) / 2 * 2)
    height = max(2, Int(Double(display.height) * scale) / 2 * 2)
    config.width = width
    config.height = height
    config.minimumFrameInterval = CMTime(value: 1, timescale: 24)
    config.queueDepth = 4
    config.showsCursor = true
    config.showMouseClicks = true
    config.capturesAudio = false
    config.captureMicrophone = false
    let filter = SCContentFilter(display: display, excludingWindows: [])
    stream = SCStream(filter: filter, configuration: config, delegate: delegate)
    let recording = SCRecordingOutputConfiguration()
    recording.outputURL = url
    recording.videoCodecType = .h264
    recording.outputFileType = .mp4
    output = SCRecordingOutput(configuration: recording, delegate: delegate)
    try stream.addRecordingOutput(output)
  }

  func stats() -> Obj {
    var result: Obj = [
      "id": id, "filename": url.lastPathComponent, "width": width, "height": height,
    ]
    if let startedAt { result["startedAt"] = startedAt }
    if finalized {
      let duration = fileDuration ?? output.recordedDuration.seconds
      result["durationMs"] = duration.isFinite ? Int64(duration * 1000) : 0
      result["bytes"] =
        (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? output.recordedFileSize
    }
    return result
  }
}

@available(macOS 15, *)
@MainActor
private final class CaptureGroup: NSObject, RecordingSession, SCStreamDelegate,
  SCRecordingOutputDelegate
{
  enum Phase { case starting, live, stopping, closed }
  var closed: ((Obj) -> Void)?
  var onFailure: ((String) -> Void)?
  private var phase: Phase = .starting
  private var tracks = [DisplayTrack]()
  private var startup: ((Obj) -> Void)?
  private var stops = [(Obj) -> Void]()
  private var failure: String?
  private var stoppedAt: Int64?
  private var video: VideoFeed?
  private var screen: ScreenFeed?
  private var videoStopped = false
  private var screenStopped = false

  func replySnapshot() async -> ReplySnapshot? {
    guard phase == .live else { return nil }
    return await screen?.replySnapshot()
  }

  // Only start the legacy isolated window stream when it actually has a reader.
  func videoFrame(_ request: Obj, completion: @escaping (Obj) -> Void) {
    guard phase == .live else { return completion(["error": "录屏未启动"]) }
    if video == nil {
      let feed = VideoFeed()
      feed.start(tracks.map { $0.id })
      video = feed
    }
    video?.read(request, completion: completion)
  }

  func computerFrame(_ request: Obj, completion: @escaping (Obj) -> Void) {
    guard phase == .live, let screen else { return completion(["error": "录屏未启动"]) }
    screen.read(request, completion: completion)
  }

  func start(_ folder: URL, _ completion: @escaping (Obj) -> Void) {
    startup = completion
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
      if self?.phase == .starting { self?.fail("录屏启动超时") }
    }
    Task { @MainActor [weak self] in
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(
          false, onScreenWindowsOnly: true)
        guard let self, phase == .starting else { return }
        guard !content.displays.isEmpty else {
          fail("没有可录制的屏幕")
          return
        }
        screen = ScreenFeed(content)
        tracks = try content.displays.map { try DisplayTrack($0, folder, self) }
        for track in tracks { beginCapture(track) }
      } catch { self?.fail("无法建立屏幕录制（\((error as NSError).code)）") }
    }
  }

  private func beginCapture(_ track: DisplayTrack) {
    track.stream.startCapture { [weak self] error in
      DispatchQueue.main.async {
        // A late start after the timeout must never leave a live capture.
        guard let self, self.phase != .closed else {
          if error == nil { track.stream.stopCapture(completionHandler: nil) }
          return
        }
        if let error {
          track.stopped = true
          track.finalized = true
          self.fail("屏幕录制未启动（\((error as NSError).code)）")
        } else {
          track.capturing = true
          self.advance()
        }
      }
    }
  }

  func stop(_ completion: @escaping (Obj) -> Void) {
    stops.append(completion)
    beginStop()
  }

  private func fail(_ message: String) {
    guard phase != .closed else { return }
    let notify = phase == .live && failure == nil
    if failure == nil { failure = message }
    beginStop()
    if notify { onFailure?(message) }
  }

  private func beginStop() {
    if phase != .stopping {
      phase = .stopping
      stoppedAt = epochMs()
      videoStopped = video == nil
      screenStopped = screen == nil
      video?.stop { [weak self] in
        guard let self, self.phase == .stopping else { return }
        self.videoStopped = true
        self.advance()
      }
      screen?.stop { [weak self] in
        guard let self, self.phase == .stopping else { return }
        self.screenStopped = true
        self.advance()
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
        guard let self, self.phase == .stopping else { return }
        for track in self.tracks where !track.stopped {
          track.stream.stopCapture(completionHandler: nil)
        }
        self.failure = self.failure ?? "录屏结束超时，视频可能不完整"
        self.finish()
      }
    }
    advance()
  }

  private func report() -> Obj {
    var result: Obj = ["displays": tracks.map { $0.stats() }]
    if let first = tracks.compactMap({ $0.startedAt }).min() { result["startedAt"] = first }
    if let stoppedAt { result["stoppedAt"] = stoppedAt }
    if let failure { result["error"] = failure }
    return result
  }

  private func advance() {
    if phase == .starting && tracks.allSatisfy({ $0.capturing && $0.startedAt != nil }) {
      phase = .live
      let callback = startup
      startup = nil
      callback?(report())
      return
    }
    guard phase == .stopping else { return }
    for track in tracks where track.capturing && !track.stopped && !track.requestedStop {
      track.requestedStop = true
      track.stream.stopCapture { [weak self] error in
        DispatchQueue.main.async {
          guard let self, self.phase == .stopping else { return }
          track.stopped = true
          if let error { self.fail("停止录屏失败（\((error as NSError).code)）") } else { self.advance() }
        }
      }
    }
    // stopCapture completion alone is not proof that the MP4 has been flushed.
    if videoStopped && screenStopped && tracks.allSatisfy({ $0.stopped && $0.finalized }) {
      finish()
    }
  }

  private func finish() {
    phase = .closed
    let result = report()
    tracks.removeAll()
    closed?(result)
    if let startup { startup(["error": failure ?? "录屏启动已取消"]) }
    startup = nil
    for callback in stops { callback(result) }
    stops.removeAll()
  }

  nonisolated func recordingOutputDidStartRecording(_ output: SCRecordingOutput) {
    let at = epochMs()
    let identity = ObjectIdentifier(output)
    DispatchQueue.main.async { [weak self] in
      guard let self,
        let track = self.tracks.first(where: { ObjectIdentifier($0.output) == identity })
      else { return }
      track.startedAt = at
      self.advance()
    }
  }

  nonisolated func recordingOutputDidFinishRecording(_ output: SCRecordingOutput) {
    let identity = ObjectIdentifier(output)
    DispatchQueue.main.async { [weak self] in
      guard let self,
        let track = self.tracks.first(where: { ObjectIdentifier($0.output) == identity })
      else { return }
      // ScreenCaptureKit can report zero for a playable short recording.
      // Read duration from the finalized movie before publishing the receipt.
      if self.phase != .stopping { self.fail("录屏提前结束") }
      Task { @MainActor in
        let duration = try? await AVURLAsset(url: track.url).load(.duration)
        guard self.phase != .closed else { return }
        if let seconds = duration?.seconds, seconds.isFinite, seconds > 0 {
          track.fileDuration = seconds
        }
        track.finalized = true
        self.advance()
      }
    }
  }

  nonisolated func recordingOutput(_ output: SCRecordingOutput, didFailWithError error: Error) {
    let identity = ObjectIdentifier(output)
    DispatchQueue.main.async { [weak self] in
      guard let self,
        let track = self.tracks.first(where: { ObjectIdentifier($0.output) == identity })
      else { return }
      track.finalized = true
      self.fail("视频写入失败（\((error as NSError).code)）")
    }
  }

  nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
    let identity = ObjectIdentifier(stream)
    DispatchQueue.main.async { [weak self] in
      guard let self,
        let track = self.tracks.first(where: { ObjectIdentifier($0.stream) == identity })
      else { return }
      track.stopped = true
      self.fail("屏幕采集已中断（\((error as NSError).code)）")
    }
  }
}
