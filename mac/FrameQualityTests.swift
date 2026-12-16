// Offline only. From mac/, run
// swiftc -swift-version 5 -O Desktop.swift Video.swift FrameQualityTests.swift -o ../.debug/frame-tests
// ../.debug/frame-tests
import AppKit
import CoreVideo

@MainActor func clearPanel(at _: CGPoint) throws {
  fatalError("Offline tests must not touch the desktop")
}

@main struct FrameQualityTests {
  static func pixels() throws {
    let width = 1200, height = 900, stride = 4 * width + 16
    var bytes = [UInt8](repeating: 255, count: height * stride)
    func put(_ x: Int, _ y: Int, _ value: UInt8, _ alpha: UInt8 = 255) {
      let i = y * stride + x * 4
      bytes[i] = value
      bytes[i + 1] = value
      bytes[i + 2] = value
      bytes[i + 3] = alpha
    }
    func check(_ uniform: Bool, _ opaque: Bool = true, line: UInt = #line) {
      let quality = bytes.withUnsafeBufferPointer {
        FrameQuality.measure($0.baseAddress!, width: width, height: height, stride: stride)
      }
      precondition(quality == FrameQuality(uniform: uniform, opaque: opaque), "line \(line)")
    }
    check(true)
    for y in 0..<height {
      for x in 0..<width { put(x, y, 0, 0) }
    }
    check(true, false)  // Opaque padding bytes are not pixels.
    put(0, 0, 0, 1)
    check(true)
    for value in [UInt8(0), UInt8(255)] {
      for y in 0..<height {
        for x in 0..<width { put(x, y, value ^ UInt8((x + y) % 5)) }
      }
      for i in 0..<1800 { put((i * 103) % width, (i * 67) % height, 255 - value) }
      check(true)  // Scattered isolated outliers and low-amplitude noise.
    }
    // A tiny glyph spanning four tile boundaries on a large, nearly white background.
    for x in [475, 479, 483] {
      for y in 474...485 { put(x, y, 45) }
    }
    for x in 475...483 { put(x, 480, 45) }
    check(false)
    for storage in [
      CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue,
      CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue,
    ] {
      let ctx = CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: stride,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: storage)!
      ctx.clear(CGRect(x: 0, y: 0, width: width, height: height))
      let blank = try FrameQuality.measure(ctx.makeImage()!)
      precondition(blank.uniform && !blank.opaque)
      ctx.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
      ctx.fill(CGRect(x: 45, y: 26, width: 16, height: 16))
      let mark = try FrameQuality.measure(ctx.makeImage()!)
      precondition(!mark.uniform && mark.opaque)
    }
    var video: CVPixelBuffer?
    let result = CVPixelBufferCreate(
      nil, 637, 359, kCVPixelFormatType_32BGRA, nil, &video)
    precondition(result == kCVReturnSuccess)
    let frame = video!
    CVPixelBufferLockBaseAddress(frame, [])
    let size = CVPixelBufferGetBytesPerRow(frame) * CVPixelBufferGetHeight(frame)
    memset(CVPixelBufferGetBaseAddress(frame)!, 0, size)
    CVPixelBufferUnlockBaseAddress(frame, [])
    let detached = copyWindowImage(frame)!
    CVPixelBufferLockBaseAddress(frame, [])
    memset(CVPixelBufferGetBaseAddress(frame)!, 255, size)
    CVPixelBufferUnlockBaseAddress(frame, [])
    let transparent = try FrameQuality.measure(detached)
    let white = try FrameQuality.measure(copyWindowImage(frame)!)
    precondition(transparent == FrameQuality(uniform: true, opaque: false))
    precondition(white == FrameQuality(uniform: true, opaque: true))
  }

  @MainActor static func pinning() throws {
    let bounds = CGRect(x: 0, y: 0, width: 1320, height: 763)
    precondition(windowImageSize(bounds) == (1200, 693))
    precondition(windowImageSize(bounds, maxWidth: 640, maxHeight: 480) == (640, 369))
    let (w, h) = windowImageSize(bounds)
    let ctx = CGContext(
      data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 4 * w,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    let cache = LatestVideoSource()
    func publish(_ seq: UInt64) throws {
      let image = ctx.makeImage()!
      cache.replace(VideoSource(image: image, quality: try FrameQuality.measure(image), seq: seq, at: 1))
    }
    try publish(1)
    precondition((try? cache.lookup(1)) == nil)
    ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    try publish(2)
    precondition((try? cache.lookup(2)) == nil)
    ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
    ctx.fill(CGRect(x: 14, y: 250, width: 12, height: 20))
    try publish(3)
    let original = try cache.lookup(3)
    precondition((try? cache.lookup(4)) == nil)
    let jpeg = try snapshotJPEG(original.image)
    let decoded = NSBitmapImageRep(data: Data(base64Encoded: jpeg)!)!
    precondition(decoded.pixelsWide == w && decoded.pixelsHigh == h)
    let observation = try cache.commit(original) { ["ok": true] }
    precondition(observation["ok"] as? Bool == true)
    try publish(4)
    let stale = try? cache.commit(original) { fatalError("replaced sample was committed") }
    precondition(stale == nil)
    let latest = try cache.lookup(4)
    cache.close()
    cache.replace(latest)  // A late encoder cannot republish after a stop.
    precondition((try? cache.lookup(4)) == nil)
    let closed = try? cache.commit(latest) { fatalError("closed stream was committed") }
    precondition(closed == nil)
  }

  @MainActor static func readers() {
    let seq = DispatchTime.now().uptimeNanoseconds / 1000 - 20_000
    let frame: Obj = [
      "seq": seq, "frameSeq": seq, "token": "one", "jpeg": "sample", "thumb": "preview",
    ]
    var results = [Obj]()
    let batch = VideoReaders("one") { results.append($0) }
    batch.append("two") { results.append($0) }
    precondition(results.count == 1 && results[0]["error"] != nil)
    for _ in 1..<8 { batch.append("one") { results.append($0) } }
    batch.append("one") { results.append($0) }
    precondition(results.count == 2 && results[1]["error"] != nil)
    batch.finish(frame)
    batch.finish(frame)
    precondition(results.count == 10)
    for reply in results.dropFirst(2) {
      precondition(reply["seq"] as? UInt64 == seq && reply["frameSeq"] as? UInt64 == seq)
      precondition(reply["frameToken"] as? String == "one:\(seq)")
      precondition(reply["jpeg"] as? String == "sample" && reply["thumb"] as? String == "preview")
      precondition((reply["ageMs"] as? UInt64 ?? 0) >= 20)
      precondition(JSONSerialization.isValidJSONObject(reply))
    }
    let stale = VideoReaders("two") { results.append($0) }
    stale.append("two") { results.append($0) }
    stale.finish(frame)
    precondition(results.count == 12)
    for reply in results.suffix(2) { precondition(reply.count == 1 && reply["error"] != nil) }
    let next = VideoReaders("one") { results.append($0) }
    next.finish(frame)
    precondition(results[12]["frameToken"] as? String == results[2]["frameToken"] as? String)
    precondition((results[12]["ageMs"] as! UInt64) >= (results[2]["ageMs"] as! UInt64))
    let cancelled = VideoReaders("one") { results.append($0) }
    cancelled.append("one") { results.append($0) }
    cancelled.finish(["error": "closed", "jpeg": "discard"])
    precondition(results.count == 15)
    for reply in results.suffix(2) {
      precondition(reply.count == 1 && reply["error"] as? String == "closed")
    }
  }

  @MainActor static func main() throws {
    try pixels()
    try pinning()
    readers()
    print("PASS: isolated frame quality, immutable pins and bounded same-scene readers")
  }
}
