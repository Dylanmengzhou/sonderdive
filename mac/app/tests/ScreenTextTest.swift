import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

@main
enum ScreenTextTest {
  static func jpeg(blank: Bool) -> String {
    let context = CGContext(
      data: nil, width: 960, height: 480, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: 960, height: 480))
    if !blank {
      let attributes: [NSAttributedString.Key: Any] = [
        .init(kCTFontAttributeName as String): CTFontCreateWithName(
          "PingFangSC-Regular" as CFString, 42, nil)
      ]
      for (line, x, y) in [("Window Settings", 60, 370), ("应用程序设置", 590, 65)] {
        let string = NSAttributedString(string: line, attributes: attributes)
        context.textPosition = CGPoint(x: x, y: y)
        CTLineDraw(CTLineCreateWithAttributedString(string), context)
      }
    }
    let data = NSMutableData()
    let output = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(output, context.makeImage()!, nil)
    precondition(CGImageDestinationFinalize(output))
    return (data as Data).base64EncodedString()
  }

  static func main() throws {
    for input in ["", "bad base64", Data("not a JPEG".utf8).base64EncodedString()] {
      do {
        _ = try ScreenText.recognize(input)
        preconditionFailure("accepted malformed image")
      } catch ScreenText.Failure.invalidJPEG {}
    }
    let blank = try ScreenText.recognize(jpeg(blank: true))
    precondition(blank.isEmpty)
    let items = try ScreenText.recognize(jpeg(blank: false))
    precondition(JSONSerialization.isValidJSONObject(items))
    func includes(_ label: String, at point: CGPoint) -> Bool {
      items.contains { item in
        guard let text = item["text"] as? String, text.contains(label),
          let b = item["rect"] as? [Int], b.count == 4
        else { return false }
        let box = CGRect(x: b[0], y: b[1], width: b[2], height: b[3])
        return CGRect(x: 0, y: 0, width: 960, height: 480).contains(box) && box.contains(point)
      }
    }
    precondition(
      includes("Window", at: CGPoint(x: 120, y: 95)), "top left text misplaced: \(items)")
    precondition(
      includes("设置", at: CGPoint(x: 795, y: 400)), "bottom right text misplaced: \(items)")
    print("ScreenTextTest passed")
  }
}
