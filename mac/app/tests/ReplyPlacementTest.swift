import CoreGraphics
import Foundation

@main
enum ReplyPlacementTest {
  // A dense grid with empty rectangles cut out. Build in global AppKit points,
  // then rasterize at independent scales, like different display streams.
  static func scene(_ screen: CGRect, scale: CGFloat, dark: Bool, clear: [CGRect]) -> CGImage {
    let context = CGContext(
      data: nil, width: Int(screen.width * scale), height: Int(screen.height * scale),
      bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.scaleBy(x: scale, y: scale)
    context.translateBy(x: -screen.minX, y: -screen.minY)
    let background: CGFloat = dark ? 0.1 : 0.98
    context.setFillColor(gray: background, alpha: 1)
    context.fill(screen)
    context.setFillColor(gray: 1 - background, alpha: 1)
    for x in stride(from: screen.minX, to: screen.maxX, by: 14) {
      for y in stride(from: screen.minY, to: screen.maxY, by: 18) {
        context.fill(CGRect(x: x, y: y, width: 10, height: 4))
      }
    }
    context.setFillColor(gray: background, alpha: 1)
    for rect in clear { context.fill(rect) }
    return context.makeImage()!
  }

  static func main() {
    let screen = CGRect(x: -1280, y: 230, width: 1280, height: 800)
    let visible = screen.insetBy(dx: 20, dy: 42)
    let size = CGSize(width: 240, height: 154)
    func place(
      _ image: CGImage? = nil, near target: CGRect? = nil, avoiding: [CGRect] = [],
      preferred: CGPoint? = nil
    ) -> CGRect {
      let point = ReplyPlacement.origin(
        image: image, screen: screen, visible: visible, size: size,
        focus: target, obstacles: avoiding, preferred: preferred)
      let card = CGRect(origin: point, size: size)
      precondition(visible.contains(card))
      return card
    }
    let upper = CGRect(x: -390, y: 765, width: 320, height: 215)
    let lower = CGRect(x: -1230, y: 295, width: 320, height: 215)
    let middle = CGRect(x: -810, y: 530, width: 320, height: 215)
    for (scale, hole) in [(0.5, upper), (2.0, lower), (1.0, middle)] {
      let image = scene(screen, scale: scale, dark: scale != 2, clear: [hole])
      precondition(hole.contains(place(image)), "misplaced on a scaled or offset display")
    }
    let two = scene(screen, scale: 1, dark: false, clear: [upper, lower])
    let subject = CGRect(x: -490, y: 811, width: 86, height: 76)
    let center = place()
    precondition(center.midX == visible.midX && center.midY == visible.midY)
    let three = scene(screen, scale: 2, dark: true, clear: [upper, lower, middle])
    precondition(middle.contains(place(three)), "choose easy-to-see whitespace by default")

    // A fractional suggestion on another monitor must not snap to the sample grid.
    // Even with a subject in the top right, the model can choose a different gap.
    let hint = CGPoint(x: lower.minX + 23.5, y: lower.maxY - 17.25)
    let chosen = place(three, near: subject, preferred: hint)
    precondition(chosen.minX == hint.x && chosen.maxY == hint.y)
    precondition(
      upper.contains(place(two, preferred: CGPoint(x: upper.minX - 150, y: upper.maxY - 16))),
      "move out of dense content to the nearest clear patch")
    precondition(
      upper.contains(place(two, near: lower, preferred: hint)),
      "a suggestion cannot override the protected subject")
    let pointer = CGRect(x: hint.x + 12, y: hint.y - 30, width: 22, height: 22)
    let corrected = place(avoiding: [pointer], preferred: hint)
    precondition(!corrected.intersects(pointer) && corrected.minX == hint.x)
    precondition(corrected.maxY == pointer.minY - 10, "only move as far as needed")
    let clamped = place(preferred: CGPoint(x: screen.maxX - 5, y: screen.minY + 1))
    precondition(clamped.maxX == visible.maxX && clamped.minY == visible.minY)
    precondition(place(preferred: CGPoint(x: screen.maxX + 3, y: screen.midY)) == center)
    precondition(place(preferred: CGPoint(x: CGFloat.nan, y: screen.midY)) == center)

    precondition(upper.contains(place(two, near: subject)), "prefer the closer empty region")
    precondition(
      lower.contains(place(two, near: subject, avoiding: [upper])),
      "prefer another region to covering the control panel")
    precondition(lower.contains(place(two, near: upper)), "do not cover the subject itself")
    let adjacent = place(near: middle)
    precondition(
      !adjacent.intersects(middle) && adjacent.insetBy(dx: -14, dy: -14).intersects(middle))
    let left = CGRect(x: visible.minX, y: visible.minY, width: 285, height: visible.height)
    let right = CGRect(
      x: left.maxX + size.width, y: visible.minY,
      width: visible.width - left.width - size.width, height: visible.height)
    precondition(place(avoiding: [left, right]).minX == left.maxX, "find an exact fit")
    let crowded = place(near: visible, avoiding: [adjacent, lower])
    precondition(!crowded.intersects(adjacent) && !crowded.intersects(lower))
    precondition(crowded == place(near: visible, avoiding: [adjacent, lower]))
    print("ReplyPlacementTest passed")
  }
}
