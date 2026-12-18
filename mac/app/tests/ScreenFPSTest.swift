import AppKit
import ScreenCaptureKit

@MainActor func clearPanel(at _: CGPoint) throws { fatalError("No input in capture smoke test") }

@available(macOS 15, *)
private final class Sink: NSObject, SCStreamOutput {
  var timestamps: [Double] = []
  var latest: ScreenSample?

  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer,
              of type: SCStreamOutputType) {
    dispatchPrecondition(condition: .onQueue(.main))
    guard sample.isValid, CMSampleBufferDataIsReady(sample),
      let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]],
      let raw = info.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
      let buffer = sample.imageBuffer,
      sample.presentationTimeStamp.seconds > (timestamps.last ?? -.infinity)
    else { return }
    timestamps.append(sample.presentationTimeStamp.seconds)
    latest = ScreenSample(buffer, getpid())
  }
}

@available(macOS 15, *)
@main struct ScreenFPSTest {
  @MainActor static func main() async throws {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    guard CGPreflightScreenCaptureAccess() else { throw Issue("需要录屏权限") }
    for screen in NSScreen.screens {
      try await measure(screen)
    }
  }

  @MainActor static func measure(_ screen: NSScreen) async throws {
    let frame = screen.visibleFrame
    let panel = NSPanel(contentRect: CGRect(x: frame.minX + 20, y: frame.minY + 20,
                                            width: 360, height: 72),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.level = .floating
    panel.ignoresMouseEvents = true
    panel.backgroundColor = .white
    panel.contentView!.wantsLayer = true
    let tile = CALayer()
    tile.backgroundColor = NSColor.systemBlue.cgColor
    tile.frame = CGRect(x: 10, y: 12, width: 48, height: 48)
    panel.contentView!.layer!.addSublayer(tile)
    panel.orderFrontRegardless()
    defer { panel.orderOut(nil) }
    let motion = CABasicAnimation(keyPath: "position.x")
    motion.fromValue = 34
    motion.toValue = 326
    motion.duration = 0.7
    motion.autoreverses = true
    motion.repeatCount = .infinity
    motion.preferredFrameRateRange = CAFrameRateRange(minimum: 120, maximum: 120, preferred: 120)
    tile.add(motion, forKey: "motion")
    try await Task.sleep(for: .milliseconds(300))
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32,
      let display = content.displays.first(where: { $0.displayID == id }),
      let window = content.windows.first(where: { $0.windowID == panel.windowNumber })
    else { throw Issue("测试窗口不可用") }
    // Include only the synthetic test window, never other desktop content.
    let filter = SCContentFilter(display: display, including: [window])
    let config = ScreenFeed.configuration(for: CGDisplayBounds(id))
    precondition(config.minimumFrameInterval == CMTime(value: 1, timescale: 60))
    let stream = SCStream(filter: filter, configuration: config, delegate: nil)
    let sink = Sink()
    try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: .main)
    try await stream.startCapture()
    try await Task.sleep(for: .milliseconds(500))
    sink.timestamps.removeAll()
    let start = CACurrentMediaTime()
    try await Task.sleep(for: .seconds(4))
    let elapsed = CACurrentMediaTime() - start
    let count = sink.timestamps.count
    try await stream.stopCapture()
    guard count > 1, let sample = sink.latest else { throw Issue("没有动态帧") }
    for preview in [true, false] {
      let jpeg = try await sample.encoded(preview)
      guard let bytes = Data(base64Encoded: jpeg.jpeg), let image = NSBitmapImageRep(data: bytes),
        image.pixelsWide == config.width, image.pixelsHigh == config.height,
        max(image.pixelsWide, image.pixelsHigh) <= 1440
      else { throw Issue("JPEG 尺寸异常") }
    }
    print("display=\(id) maxHz=\(screen.maximumFramesPerSecond) target=60 model/planner=\(config.width)x\(config.height) frames=\(count) fps=\(String(format: "%.2f", Double(count)/elapsed))")
  }
}
