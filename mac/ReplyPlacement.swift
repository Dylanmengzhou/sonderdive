import CoreGraphics
import Foundation

enum ReplyPlacement {
  /// All rectangles use global AppKit points. Only the observed image uses top-down pixels.
  /// The model places the top-left of the first line. NSWindow needs the bottom-left.
  static func origin(
    image: CGImage?, screen: CGRect, visible: CGRect, size: CGSize, focus: CGRect?,
    obstacles: [CGRect], preferred: CGPoint? = nil
  ) -> CGPoint {
    guard size.width > 0, size.height > 0, visible.width >= size.width,
      visible.height >= size.height, !screen.isEmpty
    else { return visible.origin }

    let density = image.flatMap { Density($0, screen: screen) }
    let target = focus?.intersection(visible)
    let anchor = target?.isEmpty == false ? target : nil
    let protected = (obstacles + [anchor].compactMap { $0 })
      .map { $0.intersection(visible) }.filter { !$0.isEmpty }

    // Respect the exact suggestion even when it falls between grid samples. The
    // model cannot know the final size after wrapping or the Dock's inset.
    let suggestion = preferred.flatMap { point -> CGPoint? in
      guard (screen.minX...screen.maxX).contains(point.x),
        (screen.minY...screen.maxY).contains(point.y)
      else { return nil }
      return CGPoint(
        x: min(max(visible.minX, point.x), visible.maxX - size.width),
        y: min(max(visible.minY, point.y - size.height), visible.maxY - size.height))
    }
    let desired = suggestion ?? CGPoint(
      x: visible.midX - size.width / 2, y: visible.midY - size.height / 2)

    // Sample the entire usable area, plus exact fits next to a target or between obstacles.
    let gap: CGFloat = 10
    func positions(
      _ lower: CGFloat, _ upper: CGFloat, _ length: CGFloat, _ ideal: CGFloat,
      _ extents: (CGRect) -> (CGFloat, CGFloat)
    ) -> [CGFloat] {
      let room = upper - length - lower
      let steps = max(1, Int(ceil(room / 12)))
      var values = [ideal]
      for i in 0...steps { values.append(lower + CGFloat(i) * room / CGFloat(steps)) }
      for rect in protected {
        let (a, b) = extents(rect)
        for value in [a - length - gap, b + gap, (a + b - length) / 2, a - length, b]
        where value >= lower && value <= lower + room {
          values.append(value)
        }
      }
      return values
    }
    let xs = positions(visible.minX, visible.maxX, size.width, desired.x) { ($0.minX, $0.maxX) }
    let ys = positions(visible.minY, visible.maxY, size.height, desired.y) { ($0.minY, $0.maxY) }
    let diagonal = hypot(visible.width, visible.height)
    var best = visible.origin
    var minimum = CGFloat.infinity
    for x in xs {
      for y in ys {
        let card = CGRect(origin: CGPoint(x: x, y: y), size: size)
        var score: CGFloat = 0
        for rect in protected {
          let overlap = rect.intersection(card)
          if !overlap.isEmpty {
            // Any unobstructed candidate wins. In a crowded scene, cover as little
            // of the smaller of the two surfaces as possible.
            let area = min(rect.width * rect.height, size.width * size.height)
            score += 2 + 10 * overlap.width * overlap.height / area
          } else if rect.insetBy(dx: -gap, dy: -gap).intersects(card) {
            score += 0.02
          }
        }
        if score >= minimum { continue }
        score += density?.mean(in: card.insetBy(dx: -9, dy: -9)) ?? 0
        if suggestion == nil, let anchor {
          // Prefer a nearby margin with the answer aligned to the subject.
          let dx = max(0, card.minX - anchor.maxX, anchor.minX - card.maxX)
          let dy = max(0, card.minY - anchor.maxY, anchor.minY - card.maxY)
          let centers = hypot(card.midX - anchor.midX, card.midY - anchor.midY)
          score += (0.10 * hypot(dx, dy) + 0.03 * centers) / diagonal
        } else {
          // Keep corrections local. Without a hint or subject, prefer visible
          // whitespace near the center over a distant empty corner.
          let distance = hypot(x - desired.x, y - desired.y)
          score += (suggestion == nil ? 0.07 : 0.18) * distance / diagonal
        }
        if score == 0 { return card.origin }
        if score < minimum {
          minimum = score
          best = card.origin
        }
      }
    }
    return best
  }

  /// A summed-area table of local contrast. Text, icons and separators have
  /// many transitions on either theme. Smooth backgrounds have very few.
  private struct Density {
    let screen: CGRect
    let width: Int
    let height: Int
    let sums: [Int]

    init?(_ image: CGImage, screen: CGRect) {
      let scale = min(1, 640 / CGFloat(max(image.width, image.height)))
      let w = max(1, Int((CGFloat(image.width) * scale).rounded()))
      let h = max(1, Int((CGFloat(image.height) * scale).rounded()))
      let stride = w * 4
      guard
        let context = CGContext(
          data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: stride,
          space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ), let pixels = context.data?.assumingMemoryBound(to: UInt8.self)
      else { return nil }
      defer { withExtendedLifetime(context) {} }
      context.interpolationQuality = .high
      context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
      var table = [Int](repeating: 0, count: (w + 1) * (h + 1))
      for y in 0..<h {
        var row = 0
        for x in 0..<w {
          let i = y * stride + 4 * x
          let left = x == 0 ? i : i - 4
          let above = y == 0 ? i : i - stride
          var contrast = 0
          for c in 0..<3 {
            let value = Int(pixels[i + c])
            contrast = max(
              contrast, abs(value - Int(pixels[left + c])),
              abs(value - Int(pixels[above + c])))
          }
          row += min(48, max(0, contrast - 3))
          let index = y * (w + 1) + x + 1
          table[index + w + 1] = table[index] + row
        }
      }
      self.screen = screen
      width = w
      height = h
      sums = table
    }

    func mean(in rect: CGRect) -> CGFloat {
      let sx = CGFloat(width) / screen.width
      let sy = CGFloat(height) / screen.height
      let left = max(0, Int(floor((rect.minX - screen.minX) * sx)))
      let right = min(width, Int(ceil((rect.maxX - screen.minX) * sx)))
      let top = max(0, Int(floor((screen.maxY - rect.maxY) * sy)))
      let bottom = min(height, Int(ceil((screen.maxY - rect.minY) * sy)))
      guard right > left, bottom > top else { return 0 }
      let a = top * (width + 1)
      let b = bottom * (width + 1)
      let sum = sums[b + right] - sums[b + left] - sums[a + right] + sums[a + left]
      return CGFloat(sum) / (48 * CGFloat((right - left) * (bottom - top)))
    }
  }
}
