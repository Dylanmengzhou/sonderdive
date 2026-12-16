import AppKit
import CoreImage
import ScreenCaptureKit

func copyWindowSample(_ sample: CMSampleBuffer, width: Int, height: Int) -> CGImage? {
  guard sample.isValid, CMSampleBufferDataIsReady(sample), let pixels = sample.imageBuffer,
    CVPixelBufferGetWidth(pixels) == width, CVPixelBufferGetHeight(pixels) == height
  else { return nil }
  return copyWindowImage(pixels)
}

// Detach from ScreenCaptureKit's pool immediately. A lazy CIImage, or an
// image provider wrapping the base address, would retain a recyclable surface.
func copyWindowImage(_ buffer: CVPixelBuffer) -> CGImage? {
  let width = CVPixelBufferGetWidth(buffer)
  let height = CVPixelBufferGetHeight(buffer)
  let row = CVPixelBufferGetBytesPerRow(buffer)
  guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA,
    (1...1200).contains(width), (1...900).contains(height), row >= width * 4,
    CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess
  else { return nil }
  defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
  guard let bytes = CVPixelBufferGetBaseAddress(buffer),
    let data = CFDataCreate(nil, bytes.assumingMemoryBound(to: UInt8.self), row * height),
    let provider = CGDataProvider(data: data)
  else { return nil }
  // Both callers explicitly request sRGB. Keep the same profile even when
  // one sample does not carry a color-space attachment.
  guard let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
  return CGImage(
    width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: row,
    space: space,
    bitmapInfo: [
      .byteOrder32Little, CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue),
    ],
    provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
}

// A fresh comparison for a pinned SCStream image must use the same
// compositor. ScreenshotManager can round text and colors differently even
// with matching sizes and profiles. Never reuse a cached frame for review.
final class FreshWindowSample: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var reply: CheckedContinuation<CGImage, Error>?
  private let width: Int
  private let height: Int

  private init(_ config: SCStreamConfiguration) {
    width = config.width
    height = config.height
  }

  private func finish(_ value: CGImage?) {
    let receiver = lock.withLock {
      let current = reply
      reply = nil
      return current
    }
    if let value {
      receiver?.resume(returning: value)
    } else {
      receiver?.resume(throwing: Issue("无法核对最新窗口视频"))
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) { finish(nil) }

  func stream(
    _ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer,
    of type: SCStreamOutputType
  ) {
    guard type == .screen, sample.isValid,
      let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]],
      let raw = info.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw),
      status == .complete || status == .started,
      let frame = copyWindowSample(sample, width: width, height: height)
    else { return }
    finish(frame)
  }

  @MainActor static func capture(_ filter: SCContentFilter, _ config: SCStreamConfiguration)
    async throws -> CGImage
  {
    config.minimumFrameInterval = CMTime(value: 1, timescale: 8)
    config.queueDepth = 3
    let output = FreshWindowSample(config)
    let stream = SCStream(filter: filter, configuration: config, delegate: output)
    let queue = DispatchQueue(label: "terra.verify", qos: .userInitiated)
    try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: queue)
    defer {
      Task { @MainActor in
        try? await stream.stopCapture()
        withExtendedLifetime(output) {}
      }
    }
    return try await withCheckedThrowingContinuation { continuation in
      output.lock.withLock { output.reply = continuation }
      DispatchQueue.global().asyncAfter(deadline: .now() + 1.1) { [weak output] in
        output?.finish(nil)
      }
      stream.startCapture { error in
        if error != nil { output.finish(nil) }
      }
    }
  }
}

struct VideoSource {
  let image: CGImage
  let quality: FrameQuality
  let seq: UInt64
  let at: Int64
}

// Publish a source only after its small preview has been encoded. Revalidate
// the exact source at commit time, without locking out arrivals during JPEG or AX.
final class LatestVideoSource {
  private let lock = NSLock()
  private var source: VideoSource?
  private var closed = false

  func replace(_ next: VideoSource?) {
    lock.withLock {
      if !closed { source = next }
    }
  }

  func close() {
    lock.withLock {
      closed = true
      source = nil
    }
  }

  func lookup(_ seq: UInt64) throws -> VideoSource {
    try lock.withLock {
      guard let source, source.seq == seq else { throw Issue("视频帧已过期") }
      guard source.quality.opaque, !source.quality.uniform else { throw Issue("视频帧为空白") }
      return source
    }
  }

  func commit(_ expected: VideoSource, _ body: () -> Obj) throws -> Obj {
    try lock.withLock {
      guard let source, source.seq == expected.seq, source.image === expected.image else {
        throw Issue("视频帧已更新")
      }
      return body()
    }
  }
}

// The display recording includes overlays and other apps. Use a second, window-
// isolated SCStream for model input rather than cropping composited desktop pixels.
@available(macOS 15, *)
private final class WindowSamples: NSObject, SCStreamOutput, SCStreamDelegate {
  let queue = DispatchQueue(label: "terra.video.samples", qos: .userInitiated)
  private static let context = CIContext(options: [.cacheIntermediates: false])
  private static let rgb = CGColorSpaceCreateDeviceRGB()
  private static let gray = CGColorSpaceCreateDeviceGray()
  let latest = LatestVideoSource()
  private let fullSize: (width: Int, height: Int)
  private let preview: (width: Int, height: Int)
  private var pending: ((Obj) -> Void)?
  private var image: CGImage?
  private var encoded: Obj?
  private var seq: UInt64 = 0
  private var timestamp: Int64 = 0
  private var failure: String?

  init(bounds: CGRect) {
    fullSize = windowImageSize(bounds)
    preview = windowImageSize(bounds, maxWidth: 640, maxHeight: 480)
  }

  private func invalidate() {
    latest.replace(nil)
    image = nil
    encoded = nil
  }

  // The serial output queue holds only the latest detached image or preview.
  func stream(
    _ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType
  ) {
    guard type == .screen, failure == nil else { return }
    guard sample.isValid,
      let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]],
      let raw = info.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw)
    else {
      invalidate()
      finish(["error": "窗口视频帧无效"])
      return
    }
    switch status {
    case .idle: return  // An unchanged frame keeps its original time and sequence.
    case .started, .complete:
      invalidate()
      // ScreenCaptureKit may signal startup before the first usable image.
      if status == .started && sample.imageBuffer == nil { return }
      timestamp = Int64(Date().timeIntervalSince1970 * 1000)
      // Session-wide monotonic sequence, including across stream replacement.
      seq = DispatchTime.now().uptimeNanoseconds / 1000
      guard let detached = copyWindowSample(sample, width: fullSize.width, height: fullSize.height)
      else {
        finish(["error": "无法读取窗口视频帧"])
        return
      }
      image = detached
      deliver()
    default:
      invalidate()
      finish(["error": "当前窗口没有可用视频帧"])
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    close("窗口视频流中断（\((error as NSError).code)）")
  }

  func close(_ reason: String = "窗口视频流已关闭") {
    latest.close()
    queue.async {
      self.failure = reason
      self.invalidate()
      self.finish(["error": reason])
    }
  }

  func read(_ completion: @escaping (Obj) -> Void) {
    queue.async {
      self.pending = completion
      self.deliver()
    }
  }

  private func finish(_ value: Obj) {
    let callback = pending
    pending = nil
    callback?(value)
  }

  // Transient change detector input only. Downsample the source directly so
  // JPEG artifacts do not contribute to frame differences.
  private static func thumbnail(_ image: CIImage) -> String {
    let width = 96
    let height = 72
    let transform = CGAffineTransform(
      scaleX: CGFloat(width) / image.extent.width, y: CGFloat(height) / image.extent.height)
    let scaled = image.transformed(by: transform, highQualityDownsample: true)
    var bytes = Data(count: width * height)
    bytes.withUnsafeMutableBytes { storage in
      context.render(
        scaled, toBitmap: storage.baseAddress!, rowBytes: width,
        bounds: CGRect(x: 0, y: 0, width: width, height: height), format: .L8, colorSpace: gray)
    }
    return bytes.base64EncodedString()
  }

  private func deliver() {
    guard pending != nil else { return }
    if let failure {
      finish(["error": failure])
      return
    }
    if let encoded {
      finish(encoded)
      return
    }
    guard let raw = image else { return }
    let width = preview.width
    let height = preview.height
    let scale = CGAffineTransform(
      scaleX: CGFloat(width) / CGFloat(raw.width), y: CGFloat(height) / CGFloat(raw.height))
    let source = CIImage(cgImage: raw).clampedToExtent()
      .transformed(by: scale, highQualityDownsample: true)
      .cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
    // Flatten transparent corners onto a solid background, never onto the desktop.
    let image = source.composited(over: CIImage(color: .black).cropped(to: source.extent))
    guard width > 0, height > 0, width <= 640, height <= 480,
      let quality = try? FrameQuality.measure(raw),
      let jpeg = Self.context.jpegRepresentation(
        of: image, colorSpace: Self.rgb,
        options: [
          CIImageRepresentationOption(
            rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.78
        ])
    else {
      finish(["error": "窗口视频帧编码失败"])
      return
    }
    let result: Obj = [
      "jpeg": jpeg.base64EncodedString(), "width": width, "height": height,
      "at": timestamp, "seq": seq, "frameSeq": seq, "thumb": Self.thumbnail(image),
      "frameQuality": quality.summary,
    ]
    latest.replace(VideoSource(image: raw, quality: quality, seq: seq, at: timestamp))
    self.image = nil
    encoded = result
    finish(result)
  }
}

@available(macOS 15, *)
@MainActor
private final class WindowTrack {
  let scene: Scene
  let displayID: CGDirectDisplayID
  let stream: SCStream
  let samples: WindowSamples
  private var running = false
  private var retiring = false

  init(_ scene: Scene, _ window: SCWindow, _ displayID: CGDirectDisplayID) throws {
    self.scene = scene
    self.displayID = displayID
    samples = WindowSamples(bounds: scene.bounds)
    let config = windowCaptureConfiguration(scene.bounds)
    config.minimumFrameInterval = CMTime(value: 1, timescale: 8)
    config.queueDepth = 3
    let filter = SCContentFilter(desktopIndependentWindow: window)
    stream = SCStream(filter: filter, configuration: config, delegate: samples)
    try stream.addStreamOutput(samples, type: .screen, sampleHandlerQueue: samples.queue)
  }

  func start(_ group: DispatchGroup) {
    group.enter()
    stream.startCapture { [self] error in
      DispatchQueue.main.async {
        if let error {
          self.samples.close("窗口视频启动失败（\((error as NSError).code)）")
          group.leave()
        } else {
          self.running = true
          // The recording may have ended while ScreenCaptureKit was starting.
          if self.retiring { self.stop(group) }
        }
      }
    }
  }

  func stop(_ group: DispatchGroup) {
    retiring = true
    samples.close()
    guard running else { return }
    running = false
    stream.stopCapture { [self] _ in
      withExtendedLifetime(self) { group.leave() }
    }
  }
}

// One fetch per foreground scene. Even a stale or malformed reply must never
// fan out a different window's pixels to the readers waiting for this scene.
@MainActor
final class VideoReaders {
  let token: String
  private var callbacks: [(Obj) -> Void]

  init(_ token: String, _ first: @escaping (Obj) -> Void) {
    self.token = token
    callbacks = [first]
  }

  func append(_ token: String, _ completion: @escaping (Obj) -> Void) {
    guard token == self.token, !callbacks.isEmpty else {
      completion(["error": "前台窗口已变化"])
      return
    }
    guard callbacks.count < 8 else {
      completion(["error": "等待同一视频帧的请求过多"])
      return
    }
    callbacks.append(completion)
  }

  func finish(_ result: Obj) {
    let waiting = callbacks
    callbacks.removeAll()
    let output: Obj
    if let error = result["error"] as? String {
      output = ["error": error]
    } else if result["token"] as? String == token, let seq = result["seq"] as? UInt64 {
      let now = DispatchTime.now().uptimeNanoseconds / 1000
      var frame = result
      frame["ageMs"] = (max(now, seq) - seq) / 1000
      // Identifies the source sample, never an authorization to click. A
      // stationary window can keep the same sample for a long time.
      frame["frameToken"] = "\(token):\(seq)"
      output = frame
    } else {
      output = ["error": "视频帧与窗口不匹配"]
    }
    for callback in waiting { callback(output) }
  }
}

@available(macOS 15, *)
@MainActor
final class VideoFeed {
  private var displays = [CGDirectDisplayID]()
  private var current: WindowTrack?
  private var preparing: String?
  private var pending: VideoReaders?
  private var ticket = 0
  private let streams = DispatchGroup()

  func start(_ ids: [CGDirectDisplayID]) {
    displays = ids
    // Warm the first window without delaying the MP4/microphone startup.
    guard let scene = try? Scene() else { return }
    prepare(scene, ticket)
  }

  func stop(_ completion: @escaping () -> Void) {
    displays.removeAll()
    invalidate("录屏已结束")
    streams.notify(queue: .main, execute: completion)
  }

  private func invalidate(_ message: String) {
    ticket &+= 1
    preparing = nil
    current?.stop(streams)
    current = nil
    finish(["error": message])
  }

  private func finish(_ value: Obj) {
    let readers = pending
    pending = nil
    readers?.finish(value)
  }

  private func display(for scene: Scene) -> CGDirectDisplayID? {
    displays.first { CGDisplayIsActive($0) != 0 && CGDisplayBounds($0).contains(scene.bounds) }
  }

  private func pinFrame(_ request: Obj, in scene: Scene) throws -> Obj {
    // Pinning is an observation only. Approval checks always capture a fresh
    // screenshot and compare it against the previous uncompressed image.
    guard request["pid"] as? Int == Int(scene.pid), request["token"] as? String == scene.token,
      let seq = request["seq"] as? UInt64, seq != 0,
      request["reviewCheck"] == nil, request["originalID"] == nil,
      request["x"] == nil, request["y"] == nil,
      let track = current, track.scene.token == scene.token, display(for: scene) == track.displayID
    else { throw Issue("视频帧与目标窗口不匹配") }
    let latest = track.samples.latest
    let frame = try latest.lookup(seq)
    let size = windowImageSize(scene.bounds)
    guard frame.image.width == size.width, frame.image.height == size.height else {
      throw Issue("窗口视频尺寸已变化")
    }
    let jpeg = try snapshotJPEG(frame.image)
    let focus = FocusState(scene.pid)
    guard CGPreflightScreenCaptureAccess(), current === track,
      let active = try? Scene(), active.token == scene.token,
      display(for: active) == track.displayID
    else { throw Issue("窗口已变化，已取消视频帧绑定") }
    var data = active.summary
    data["at"] = frame.at
    data["seq"] = frame.seq
    data["frameSeq"] = frame.seq
    data["frameToken"] = "\(scene.token):\(frame.seq)"
    data["displayId"] = track.displayID
    let now = DispatchTime.now().uptimeNanoseconds / 1000
    data["ageMs"] = (max(now, frame.seq) - frame.seq) / 1000
    return try latest.commit(frame) {
      commitObservation(
        frame.image, scene: active, focus: focus, quality: frame.quality,
        jpeg: jpeg, attempts: 1, metadata: data)
    }
  }

  func read(_ request: Obj, completion: @escaping (Obj) -> Void) {
    guard !displays.isEmpty, CGPreflightScreenCaptureAccess() else {
      invalidate("录屏未启动或屏幕访问未授权")
      completion(["error": "录屏未启动或屏幕访问未授权"])
      return
    }
    guard let scene = try? Scene() else {
      invalidate("前台窗口已变化")
      completion(["error": "前台窗口已变化"])
      return
    }
    if let bound = current?.scene.token ?? preparing, bound != scene.token {
      invalidate("前台窗口已切换")
    }
    if request["op"] as? String == "pinFrame" {
      do { completion(try pinFrame(request, in: scene)) } catch {
        completion(["error": (error as? Issue)?.reason ?? "无法绑定视频帧"])
      }
      return
    }
    guard request["pid"] == nil || request["pid"] as? Int == Int(scene.pid),
      request["token"] == nil || request["token"] as? String == scene.token
    else {
      // A late request from a previous scene cannot cancel a valid new batch.
      completion(["error": "前台窗口已变化"])
      return
    }
    if let pending {
      pending.append(scene.token, completion)
      return
    }
    let readers = VideoReaders(scene.token, completion)
    pending = readers
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self, weak readers] in
      guard let self, let readers, self.pending === readers else { return }
      self.invalidate("等待前台视频帧超时")
    }
    if let current {
      fetch(current, ticket)
    } else if preparing == nil {
      prepare(scene, ticket)
    }
  }

  private func prepare(_ scene: Scene, _ requestID: Int) {
    guard let displayID = display(for: scene) else {
      invalidate("当前窗口跨屏或不在录制范围内")
      return
    }
    preparing = scene.token
    Task { @MainActor [weak self] in
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(
          true, onScreenWindowsOnly: true)
        guard let self, self.ticket == requestID else { return }
        guard CGPreflightScreenCaptureAccess(), (try? Scene().token) == scene.token,
          self.display(for: scene) == displayID,
          let window = content.windows.first(where: {
            $0.windowID == scene.id && $0.owningApplication?.processID == scene.pid && $0.isOnScreen
          })
        else {
          self.invalidate("无法验证前台视频窗口")
          return
        }
        let track = try WindowTrack(scene, window, displayID)
        self.preparing = nil
        self.current = track
        track.start(self.streams)
        if self.pending != nil { self.fetch(track, requestID) }
      } catch {
        guard let self, self.ticket == requestID else { return }
        self.invalidate("无法建立前台视频流（\((error as NSError).code)）")
      }
    }
  }

  private func fetch(_ track: WindowTrack, _ requestID: Int) {
    track.samples.read { [weak self, weak track] result in
      DispatchQueue.main.async {
        guard let self, let track, self.ticket == requestID, self.current === track else { return }
        if let error = result["error"] as? String {
          self.invalidate(error)
          return
        }
        guard CGPreflightScreenCaptureAccess(), let active = try? Scene(),
          active.token == track.scene.token,
          self.display(for: active) == track.displayID
        else {
          self.invalidate("编码期间前台窗口已变化")
          return
        }
        var output = active.summary
        output["displayId"] = track.displayID
        output.merge(result) { _, new in new }
        self.finish(output)
      }
    }
  }
}
