import CoreGraphics
import Foundation
import Vision

/// Local screen evidence for a text-only planner. Run off the main thread on
/// the exact JPEG used for pointer coordinates, never a fresh screen capture.
enum ScreenText {
  enum Failure: Error { case invalidJPEG }

  static func recognize(_ base64JPEG: String) throws -> [[String: Any]] {
    guard let data = Data(base64Encoded: base64JPEG), !data.isEmpty,
      let source = CGDataProvider(data: data as CFData),
      let image = CGImage(
        jpegDataProviderSource: source, decode: nil, shouldInterpolate: false,
        intent: .defaultIntent)
    else { throw Failure.invalidJPEG }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])

    let bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    var items = [[String: Any]]()
    var bytesLeft = 12_000
    for observation in request.results ?? [] {
      guard items.count < 192, bytesLeft > 0 else { break }
      guard let candidate = observation.topCandidates(1).first else { continue }
      let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { continue }
      let line = String(text.prefix(180))
      guard line.utf8.count <= bytesLeft else { continue }

      // Vision normalizes against a bottom-left origin. Round outwards, clip
      // to the image, and invert Y to match the planner's top-left origin.
      let rect = VNImageRectForNormalizedRect(observation.boundingBox, image.width, image.height)
        .integral.intersection(bounds)
      guard !rect.isEmpty else { continue }
      let box = [Int(rect.minX), image.height - Int(rect.maxY), Int(rect.width), Int(rect.height)]
      items.append(["text": line, "rect": box])
      bytesLeft -= line.utf8.count
    }
    return items
  }
}
