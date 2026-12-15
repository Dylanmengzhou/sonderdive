import AppKit
import CoreImage
import ScreenCaptureKit

// The display recording includes overlays and other apps. Use a second, window-
// isolated SCStream for model input rather than cropping composited desktop pixels.
@available(macOS 15, *)
private final class WindowSamples: NSObject, SCStreamOutput, SCStreamDelegate {
  let queue = DispatchQueue(label: "terra.video.samples", qos: .userInitiated)
  private static let context = CIContext(options: [.cacheIntermediates: false])
  private static let rgb = CGColorSpaceCreateDeviceRGB()
  private static let gray = CGColorSpaceCreateDeviceGray()
  private var pending: ((Obj) -> Void)?
  private var buffer: CVPixelBuffer?
  private var encoded: Obj?
  private var seq: UInt64 = 0
  private var timestamp: Int64 = 0
  private var failure: String?

  // All sample state belongs to the serial output queue. Retain at most one
  // surface, then release it as soon as the first consumer requests a JPEG.
  func stream(
    _ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType
  ) {
    guard type == .screen, failure == nil, sample.isValid,
      let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]],
      let raw = info.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw)
    else { return }
    switch status {
    case .idle: return  // An unchanged frame keeps its original time and sequence.
    case .started, .complete:
      guard let pixels = sample.imageBuffer else { return }
      buffer = pixels
      encoded = nil
      timestamp = Int64(Date().timeIntervalSince1970 * 1000)
      // Session-wide monotonic sequence, including across stream replacement.
      seq = DispatchTime.now().uptimeNanoseconds / 1000
      deliver()
    default:
      buffer = nil
      encoded = nil
      finish(["error": "当前窗口没有可用视频帧"])
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    close("窗口视频流中断（\((error as NSError).code)）")
  }

  func close(_ reason: String = "窗口视频流已关闭") {
    queue.async {
      self.failure = reason
      self.buffer = nil
      self.encoded = nil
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
    let width = 96, height = 72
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
    guard let buffer else { return }
    let source = CIImage(cvPixelBuffer: buffer)
    // Flatten transparent corners onto a solid background, never onto the desktop.
    let image = source.composited(over: CIImage(color: .black).cropped(to: source.extent))
    let width = CVPixelBufferGetWidth(buffer)
    let height = CVPixelBufferGetHeight(buffer)
    guard width > 0, height > 0, width <= 640, height <= 480,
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
      "at": timestamp, "seq": seq, "thumb": Self.thumbnail(image),
    ]
    self.buffer = nil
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
  let samples = WindowSamples()
  private var running = false
  private var retiring = false

  init(_ scene: Scene, _ window: SCWindow, _ displayID: CGDirectDisplayID) throws {
    self.scene = scene
    self.displayID = displayID
    let size = scene.bounds.size
    let scale = min(1, 640 / size.width, 480 / size.height)
    let config = SCStreamConfiguration()
    config.width = max(1, Int(size.width * scale))
    config.height = max(1, Int(size.height * scale))
    config.minimumFrameInterval = CMTime(value: 1, timescale: 8)
    config.queueDepth = 3
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = false
    config.capturesAudio = false
    config.captureMicrophone = false
    config.ignoreShadowsSingleWindow = true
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

@available(macOS 15, *)
@MainActor
final class VideoFeed {
  private var displays = [CGDirectDisplayID]()
  private var current: WindowTrack?
  private var pending: ((Obj) -> Void)?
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
    current?.stop(streams)
    current = nil
    finish(["error": message])
  }

  private func finish(_ value: Obj) {
    let callback = pending
    pending = nil
    callback?(value)
  }

  private func display(for scene: Scene) -> CGDirectDisplayID? {
    displays.first { CGDisplayIsActive($0) != 0 && CGDisplayBounds($0).contains(scene.bounds) }
  }

  func read(_ request: Obj, completion: @escaping (Obj) -> Void) {
    guard pending == nil else {
      completion(["error": "上一帧仍在处理中"])
      return
    }
    guard !displays.isEmpty, CGPreflightScreenCaptureAccess() else {
      completion(["error": "录屏未启动或屏幕访问未授权"])
      return
    }
    guard let scene = try? Scene(),
      request["pid"] == nil || request["pid"] as? Int == Int(scene.pid),
      request["token"] == nil || request["token"] as? String == scene.token
    else {
      invalidate("前台窗口已变化")
      completion(["error": "前台窗口已变化"])
      return
    }
    if current?.scene.token != scene.token { invalidate("前台窗口已切换") }
    pending = completion
    ticket &+= 1
    let requestID = ticket
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
      guard let self, self.ticket == requestID, self.pending != nil else { return }
      self.invalidate("等待前台视频帧超时")
    }
    if let current { fetch(current, requestID) } else { prepare(scene, requestID) }
  }

  private func prepare(_ scene: Scene, _ requestID: Int) {
    guard let displayID = display(for: scene) else {
      invalidate("当前窗口跨屏或不在录制范围内")
      return
    }
    Task { @MainActor [weak self] in
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(
          true, onScreenWindowsOnly: true)
        guard let self, self.ticket == requestID else { return }
        guard (try? Scene().token) == scene.token,
          let window = content.windows.first(where: {
            $0.windowID == scene.id && $0.owningApplication?.processID == scene.pid && $0.isOnScreen
          })
        else {
          self.invalidate("无法验证前台视频窗口")
          return
        }
        let track = try WindowTrack(scene, window, displayID)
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
        guard let active = try? Scene(), active.token == track.scene.token,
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
