import AppKit
import CoreImage
import ScreenCaptureKit

// MP4 preserves the user's whole desktop. The computer sees a separate stream
// of the active display without Terra's own panel, including menus and popovers.
// One stream serves both the planner and the local audio/video encoder.
@available(macOS 15, *)
@MainActor
final class ScreenFeed: NSObject, SCStreamOutput, SCStreamDelegate {
  private let displays: [SCDisplay]
  private let excluded: [SCRunningApplication]
  private let captures = DispatchGroup()
  private var stream: SCStream?
  private var running = false
  private var displayID: CGDirectDisplayID?
  private var bounds: CGRect?
  private var source: ScreenSample?
  private var failure: String?

  init(_ content: SCShareableContent) {
    displays = content.displays
    // A result card can appear after the stream starts. Exclude its owner,
    // not just the windows present at session start.
    excluded = content.applications.filter { $0.processID == getpid() }
  }

  private struct Target {
    let display: SCDisplay
    let bounds: CGRect
    let app: NSRunningApplication
    let token: String
  }

  private func target() throws -> Target {
    guard CGPreflightScreenCaptureAccess() else { throw Issue("屏幕访问未授权") }
    let app = try foreground()
    let active = displays.filter { CGDisplayIsActive($0.displayID) != 0 }
    let window = try? Scene()
    if let window, window.pid != app.processIdentifier { throw Issue("前台已切换") }
    // Window geometry only picks the monitor. Coordinates always refer to
    // real display bounds, even for apps with no layer-zero window.
    var selected: SCDisplay?
    if active.count == 1 {
      selected = active.first
    } else if let window {
      var best: CGFloat = 0
      for display in active {
        let region = window.bounds.intersection(CGDisplayBounds(display.displayID))
        if !region.isEmpty && region.width * region.height > best {
          selected = display
          best = region.width * region.height
        }
      }
    }
    if selected == nil, let pointer = CGEvent(source: nil)?.location {
      selected = active.first { CGDisplayBounds($0.displayID).contains(pointer) }
    }
    guard let display = selected else { throw Issue("当前显示器未录制") }
    let bounds = CGDisplayBounds(display.displayID)
    guard !bounds.isEmpty else { throw Issue("无法定位当前屏幕") }
    let token = "\(display.displayID):\(bounds):\(app.processIdentifier):\(window?.id ?? 0)"
    return Target(display: display, bounds: bounds, app: app, token: token)
  }

  static func configuration(for bounds: CGRect) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    let scale = min(1, 1440 / max(bounds.width, bounds.height))
    config.width = max(1, Int((bounds.width * scale).rounded()))
    config.height = max(1, Int((bounds.height * scale).rounded()))
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.colorSpaceName = CGColorSpace.sRGB
    config.showsCursor = false  // Cursor coordinates are returned independently.
    config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
    config.queueDepth = 4
    return config
  }

  private func bind(_ target: Target) throws {
    if displayID == target.display.displayID, bounds == target.bounds, failure == nil,
      source == nil || source?.pid == target.app.processIdentifier
    {
      return
    }
    retire()
    let filter = SCContentFilter(
      display: target.display, excludingApplications: excluded, exceptingWindows: [])
    filter.includeMenuBar = true
    let config = Self.configuration(for: target.bounds)
    let next = SCStream(filter: filter, configuration: config, delegate: self)
    try next.addStreamOutput(self, type: .screen, sampleHandlerQueue: .main)
    stream = next
    displayID = target.display.displayID
    bounds = target.bounds
    captures.enter()
    Task { @MainActor in
      do {
        try await next.startCapture()
        if stream === next {
          running = true
          return  // retire() balances enter once this stream stops.
        }
        // A monitor switch or pause can arrive before startup completes.
        try? await next.stopCapture()
      } catch {
        if stream === next { failure = "屏幕视频流启动失败（\((error as NSError).code)）" }
      }
      captures.leave()
    }
  }

  private func retire() {
    if running { stream?.stopCapture { [captures] _ in captures.leave() } }
    running = false
    stream = nil
    displayID = nil
    bounds = nil
    source = nil
    failure = nil
  }

  func stop(_ completion: @escaping () -> Void) {
    retire()
    captures.notify(queue: .main, execute: completion)
  }

  nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
    let identity = ObjectIdentifier(stream)
    DispatchQueue.main.async { [weak self] in
      guard let self, let current = self.stream, ObjectIdentifier(current) == identity else {
        return
      }
      self.source = nil
      self.failure = "屏幕视频流中断（\((error as NSError).code)）"
    }
  }

  nonisolated func stream(
    _ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType
  ) {
    // The SCStream sample handler queue is .main. JPEG encoding is off-main.
    MainActor.assumeIsolated {
      guard self.stream === stream, type == .screen else { return }
      guard sample.isValid,
        let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
          as? [[SCStreamFrameInfo: Any]],
        let raw = info.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw)
      else {
        source = nil
        return
      }
      if status == .idle { return }  // Unchanged pixels keep their original time.
      guard status == .complete || status == .started, CMSampleBufferDataIsReady(sample),
        let buffer = sample.imageBuffer, let app = try? foreground()
      else {
        source = nil
        return
      }
      source = ScreenSample(buffer, app.processIdentifier)
    }
  }

  // Reuse the latest video sample for placement without requesting another
  // frame, reconfiguring capture or passing more pixels across the bridge.
  // Capture only the last sample before a typed turn tears down its stream.
  // Placement still checks the foreground window after encoding.
  func finalSnapshotProvider() -> @MainActor () async -> ReplySnapshot? {
    guard let sample = source, let current = try? target(),
      displayID == current.display.displayID, current.bounds == bounds,
      sample.pid == current.app.processIdentifier
    else { return { nil } }
    return {
      guard let image = await sample.placementImage(),
        (try? self.target().token) == current.token else { return nil }
      return ReplySnapshot(displayID: current.display.displayID, token: current.token, image: image)
    }
  }

  func replySnapshot() async -> ReplySnapshot? {
    guard let sample = source, let current = try? target(),
      displayID == current.display.displayID, current.bounds == bounds,
      sample.pid == current.app.processIdentifier,
      let image = await sample.placementImage(),
      source?.pid == sample.pid, displayID == current.display.displayID,
      (try? target().token) == current.token
    else { return nil }
    return ReplySnapshot(displayID: current.display.displayID, token: current.token, image: image)
  }

  // Keep the video/placement stream on the foreground display. For planning,
  // capture every other visible desktop only when a new observation is requested.
  private func desktops(_ target: Target, frame: ScreenSample) async throws -> Obj {
    let screens = displays.filter {
      CGDisplayIsActive($0.displayID) != 0 && CGDisplayMirrorsDisplay($0.displayID) == kCGNullDirectDisplay
    }.sorted { $0.displayID < $1.displayID }
    let rects = screens.map { CGDisplayBounds($0.displayID) }
    guard !screens.isEmpty, rects.allSatisfy({ !$0.isEmpty }) else { throw Issue("显示器布局已变化") }
    let cols = Int(ceil(sqrt(Double(screens.count))))
    let rows = (screens.count + cols - 1) / cols
    let tileWidth = min(1280, 3072 / cols)
    let tileHeight = min(1000, 2400 / rows)
    let pointer = CGEvent(source: nil)?.location
    let started = DispatchTime.now().uptimeNanoseconds / 1000
    var tiles = [Obj]()
    var cursor: Obj?
    let width = cols * tileWidth, height = rows * tileHeight
    guard let image = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
      bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw Issue("无法创建多屏画面") }
    for (index, display) in screens.enumerated() {
      let area = rects[index]
      let scale = min(CGFloat(tileWidth - 8) / area.width, CGFloat(tileHeight - 8) / area.height)
      let w = Int(area.width * scale), h = Int(area.height * scale)
      let x = index % cols * tileWidth + (tileWidth - w) / 2
      let y = index / cols * tileHeight + (tileHeight - h) / 2
      let focused = display.displayID == target.display.displayID
      let pixels: CGImage
      if focused {
        guard let current = await frame.placementImage() else { throw Issue("无法读取前台屏幕") }
        pixels = current
      } else {
        let filter = SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: [])
        filter.includeMenuBar = true
        let config = Self.configuration(for: area)
        config.width = w
        config.height = h
        pixels = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
      }
      guard stream != nil, CGDisplayBounds(display.displayID) == area else { throw Issue("显示器布局已变化") }
      image.draw(pixels, in: CGRect(x: x, y: height - y - h, width: w, height: h))
      tiles.append(["id": display.displayID, "image": [x,y,w,h], "focused": focused,
        "desktop": [area.minX,area.minY,area.width,area.height]])
      if let point = pointer, area.contains(point) {
        cursor = ["x": x + Int((point.x-area.minX)*CGFloat(w)/area.width),
                  "y": y + Int((point.y-area.minY)*CGFloat(h)/area.height)]
      }
    }
    guard let composite = image.makeImage(),
      let data = NSBitmapImageRep(cgImage: composite).representation(using: .jpeg,
        properties: [.compressionFactor: 0.86])
    else { throw Issue("无法编码多屏画面") }
    var result: Obj = ["width":width,"height":height,"displays":tiles,"seq":started,
      "jpeg":data.base64EncodedString(),"at":frame.at]
    result["cursor"] = cursor
    return result
  }

  func read(_ request: Obj, completion: @escaping (Obj) -> Void) {
    do {
      let active = try target()
      // A Space switch may keep both PID and display unchanged. Restart once
      // to obtain a real post-switch sample, even on a completely static desktop.
      if request["freshFrame"] as? Bool == true { retire() }
      try bind(active)
      guard let stream else { throw Issue("屏幕视频流未启动") }
      let preview = request["preview"] as? Bool == true
      Task { @MainActor in
        do {
          let deadline = ContinuousClock.now + .seconds(2)
          while self.stream === stream && source == nil && failure == nil && .now < deadline {
            try await Task.sleep(for: .milliseconds(10))
          }
          if self.stream === stream && source == nil && failure == nil {
            failure = "屏幕视频流没有返回可用帧"
          }
          if let failure { throw Issue(failure) }
          guard self.stream === stream, let frame = source,
            frame.pid == active.app.processIdentifier
          else { throw Issue("未取得当前应用的屏幕帧") }
          // The local AV model accepts at most 1440 px per side. Only the
          // planner needs the full-resolution multi-display coordinate map.
          if !preview && displays.count > 1 {
            var result = try await desktops(active, frame: frame)
            guard self.stream === stream, try target().token == active.token else {
              throw Issue("多屏采集期间前台已变化")
            }
            result["app"] = active.app.localizedName ?? ""
            result["bundle"] = active.app.bundleIdentifier ?? ""
            result["pid"] = Int(frame.pid)
            result["displayID"] = active.display.displayID
            result["token"] = active.token
            completion(result)
            return
          }
          let encoded = try await frame.encoded(preview)
          guard self.stream === stream, source?.pid == frame.pid,
            try target().token == active.token
          else { throw Issue("编码期间前台已变化") }
          var result: Obj = [
            "app": active.app.localizedName ?? "", "bundle": active.app.bundleIdentifier ?? "",
            "pid": Int(frame.pid), "token": active.token, "displayID": active.display.displayID,
            "width": encoded.width, "height": encoded.height, "jpeg": encoded.jpeg,
            "seq": frame.seq, "at": frame.at,
          ]
          if let point = CGEvent(source: nil)?.location, active.bounds.contains(point) {
            result["cursor"] = [
              "x": Int(
                (point.x - active.bounds.minX) / active.bounds.width * CGFloat(encoded.width)),
              "y": Int(
                (point.y - active.bounds.minY) / active.bounds.height * CGFloat(encoded.height)),
            ]
          }
          completion(result)
        } catch { completion(["error": (error as? Issue)?.reason ?? "无法编码屏幕帧"]) }
      }
    } catch { completion(["error": (error as? Issue)?.reason ?? "无法读取屏幕视频流"]) }
  }
}

// Keep a single source buffer plus a temporary in-flight render, within the
// stream's pool of four. Static screens reuse the previously compressed bytes.
actor ScreenSample {
  struct Encoded {
    let width: Int
    let height: Int
    let jpeg: String
  }
  private static let context = CIContext(options: [.cacheIntermediates: false])
  private let pixels: CVPixelBuffer
  let pid: pid_t
  let seq = DispatchTime.now().uptimeNanoseconds / 1000
  let at = Int64(Date().timeIntervalSince1970 * 1000)
  private var cache: [Bool: Encoded] = [:]

  init(_ pixels: CVPixelBuffer, _ pid: pid_t) {
    self.pixels = pixels
    self.pid = pid
  }

  func placementImage() -> CGImage? {
    let image = CIImage(cvPixelBuffer: pixels)
    return Self.context.createCGImage(image, from: image.extent)
  }

  func encoded(_ preview: Bool) throws -> Encoded {
    if let cached = cache[preview] { return cached }
    let image = CIImage(cvPixelBuffer: pixels)
    // The shared stream already caps the long edge at 1440 for both consumers.
    let width = CVPixelBufferGetWidth(pixels)
    let height = CVPixelBufferGetHeight(pixels)
    let quality = CIImageRepresentationOption(
      rawValue: kCGImageDestinationLossyCompressionQuality as String)
    guard
      let jpeg = Self.context.jpegRepresentation(
        of: image, colorSpace: CGColorSpaceCreateDeviceRGB(),
        options: [quality: preview ? 0.78 : 0.86])
    else { throw Issue("屏幕帧压缩失败") }
    let output = Encoded(width: width, height: height, jpeg: jpeg.base64EncodedString())
    cache[preview] = output
    return output
  }
}
