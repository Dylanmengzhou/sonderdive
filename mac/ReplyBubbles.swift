import AppKit
import QuartzCore

/// The planner may choose colors and typography, but never supply markup,
/// font files or view code. Contrast is checked again at the display boundary.
struct ReplyStyle {
  let background: NSColor
  let foreground: NSColor
  let accent: NSColor
  let font: NSFont
  var pitch: CGFloat { ceil(font.pointSize * 1.2) + 23 }
  var inset: CGFloat { ceil(font.pointSize * 0.72) }

  init(_ fields: [String: Any]?, darkScreen: Bool = false) {
    func color(_ key: String) -> NSColor? {
      guard let value = fields?[key] as? String, value.utf8.count == 7,
        value.first == "#", value.dropFirst().allSatisfy(\.isHexDigit),
        let rgb = UInt32(value.dropFirst(), radix: 16) else { return nil }
      return NSColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                     blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }
    let bg = color("background") ?? (darkScreen ? .white : .black)
    let ink: NSColor = Self.contrast(bg, .white) > Self.contrast(bg, .black) ? .white : .black
    func checked(_ color: NSColor?, fallback: NSColor) -> NSColor {
      guard let color, Self.contrast(bg, color) >= 4.5 else { return fallback }
      return color
    }
    background = bg
    let text = checked(color("foreground"), fallback: ink)
    foreground = text
    accent = checked(color("accent"), fallback: text)
    let requested = (fields?["size"] as? NSNumber)?.doubleValue ?? 19
    let size = (14...24).contains(requested) ? CGFloat(requested) : 19
    let system = NSFont.systemFont(ofSize: size, weight: .medium)
    let face = fields?["font"] as? String
    switch face {
    case "mono": font = .monospacedSystemFont(ofSize: size, weight: .medium)
    case "serif":
      // New York alone falls back to a sans-serif face for Chinese text.
      let serif = system.fontDescriptor.withDesign(.serif) ?? system.fontDescriptor
      let song = NSFontDescriptor(name: "SongtiSC-Regular", size: size)
      font = NSFont(descriptor: serif.addingAttributes([.cascadeList: [song]]), size: size) ?? system
    case "rounded":
      font = system.fontDescriptor.withDesign(.rounded).flatMap {
        NSFont(descriptor: $0, size: size)
      } ?? system
    default: font = system
    }
  }

  static func contrast(_ a: NSColor, _ b: NSColor) -> CGFloat {
    func luminance(_ c: NSColor) -> CGFloat {
      let rgb = c.usingColorSpace(.sRGB)!
      func linear(_ v: CGFloat) -> CGFloat {
        v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
      }
      return 0.2126 * linear(rgb.redComponent) + 0.7152 * linear(rgb.greenComponent)
        + 0.0722 * linear(rgb.blueComponent)
    }
    let x = luminance(a), y = luminance(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)
  }
}

/// Reveal the existing glyph layout. Changing the string per frame would
/// rewrap words, split graphemes and move previously displayed text.
private final class ReplyText: NSTextView {
  var reveal: NSBezierPath?
  override func draw(_ dirtyRect: NSRect) {
    // AppKit treats an empty path as "no clip". During the seed phase
    // this would briefly paint the entire answer behind the first dot.
    guard reveal?.isEmpty != true else { return }
    NSGraphicsContext.saveGraphicsState()
    reveal?.addClip()
    super.draw(dirtyRect)
    NSGraphicsContext.restoreGraphicsState()
  }
}

@MainActor
final class ReplyBubbles: NSView, @preconcurrency NSLayoutManagerDelegate {
  override var isFlipped: Bool { true }
  private let body = ReplyText(frame: .zero)
  private(set) var style = ReplyStyle(nil)
  private(set) var widths: [CGFloat] = []
  private(set) var page = 0
  private(set) var pageCount = 1
  private var clock: Timer?
  private var progress: CGFloat = 1
  private var rowEnds: [CGFloat] = []
  private(set) var duration: TimeInterval = 0
  var animating: Bool { clock != nil }
  var string: String { body.string }
  static let padding: CGFloat = 8
  static let extraWidth: CGFloat = 36

  override init(frame: NSRect) {
    super.init(frame: frame)
    clipsToBounds = true
    addSubview(body)
    body.drawsBackground = false
    body.isEditable = false
    body.isSelectable = true
    body.textContainerInset = .zero
    body.textContainer?.lineFragmentPadding = 0
    body.textContainer?.widthTracksTextView = false
    body.textContainer?.heightTracksTextView = false
    body.isVerticallyResizable = false
    body.isHorizontallyResizable = false
    body.layoutManager?.delegate = self
    body.layoutManager?.usesFontLeading = false
  }
  required init?(coder: NSCoder) { nil }

  func layoutManager(
    _ layoutManager: NSLayoutManager, shouldSetLineFragmentRect lineFragmentRect: UnsafeMutablePointer<NSRect>,
    lineFragmentUsedRect: UnsafeMutablePointer<NSRect>, baselineOffset: UnsafeMutablePointer<CGFloat>,
    in textContainer: NSTextContainer, forGlyphRange glyphRange: NSRange
  ) -> Bool {
    lineFragmentRect.pointee.size.height = style.pitch
    lineFragmentUsedRect.pointee.size.height = style.pitch
    baselineOffset.pointee = round((style.pitch + style.font.ascender + style.font.descender) / 2)
    return true
  }

  /// Measure each native TextKit line including soft wraps. Every page has
  /// the same bounds so the navigation targets don't move between pages.
  func configure(_ text: String, style: ReplyStyle, available: CGSize, page requested: Int) -> CGSize {
    stop()
    self.style = style
    let column = min(560, available.width - Self.extraWidth - 2 * Self.padding)
    let container = body.textContainer!
    let manager = body.layoutManager!
    container.containerSize = CGSize(width: max(24, column - 2 * style.inset), height: .greatestFiniteMagnitude)
    let para = NSMutableParagraphStyle()
    para.lineBreakMode = .byWordWrapping
    let value = NSMutableAttributedString(string: text, attributes: [
      .font: style.font, .foregroundColor: style.foreground, .paragraphStyle: para,
    ])
    if let split = text.firstIndex(of: "\n") {
      value.addAttribute(.foregroundColor, value: style.accent, range: NSRange(text.startIndex..<split, in: text))
    }
    body.textStorage?.setAttributedString(value)
    body.setSelectedRange(.init(location: 0, length: 0))
    manager.ensureLayout(for: container)
    var lines: [CGFloat] = []
    manager.enumerateLineFragments(forGlyphRange: manager.glyphRange(for: container)) {
      _, used, _, _, _ in lines.append(ceil(used.maxX))
    }
    if lines.isEmpty { lines.append(0) }
    let perPage = max(1, min(10, Int(available.height / style.pitch)))
    pageCount = (lines.count + perPage - 1) / perPage
    page = min(pageCount - 1, max(0, requested))
    let first = page * perPage
    widths = Array(lines.dropFirst(first).prefix(perPage))
    let width = min(column, max(style.pitch, (lines.max() ?? 0) + 2 * style.inset))
    let height = CGFloat(min(lines.count, perPage)) * style.pitch
    body.frame = CGRect(x: Self.padding + style.inset, y: -CGFloat(first) * style.pitch,
      width: container.containerSize.width, height: CGFloat(lines.count) * style.pitch)
    // Weight by reading length and cap the time to first full page.
    var total: CGFloat = 0
    rowEnds = widths.map { total += 0.30 + $0 / 580; return total }
    rowEnds = rowEnds.map { $0 / total }
    duration = min(3.2, total)
    return CGSize(width: width + 2 * Self.padding + Self.extraWidth, height: height)
  }

  func clear() {
    stop()
    body.string = ""
    widths.removeAll()
    rowEnds.removeAll()
  }

  func stop() {
    clock?.invalidate()
    clock = nil
    setProgress(1)
  }

  func play() {
    stop()
    guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion, duration > 0 else { return }
    let start = CACurrentMediaTime()
    setProgress(0)
    let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] timer in
      MainActor.assumeIsolated {
        guard let self else { timer.invalidate(); return }
        let elapsed = CACurrentMediaTime() - start
        if elapsed >= self.duration { self.stop() }
        else { self.setProgress(elapsed / self.duration) }
      }
    }
    clock = timer
    RunLoop.main.add(timer, forMode: .common)
  }

  private func phase(_ i: Int) -> CGFloat {
    let start = i == 0 ? 0 : rowEnds[i - 1]
    return min(1, max(0, (progress - start) / (rowEnds[i] - start)))
  }
  private func fraction(_ t: CGFloat) -> CGFloat {
    let s = min(1, max(0, (t - 0.12) / 0.64))
    return s * (1.18 - 0.18 * s)
  }

  func setProgress(_ amount: CGFloat) {
    progress = amount
    let mask = NSBezierPath()
    for (i, width) in widths.enumerated() {
      let t = phase(i)
      let reveal = fraction(t)
      if reveal <= 0 { break }
      mask.appendRect(CGRect(x: 0, y: CGFloat(i) * style.pitch - body.frame.minY,
        width: width * reveal + (reveal == 1 ? 2 : 0), height: style.pitch))
    }
    body.reveal = amount >= 1 ? nil : mask
    body.needsDisplay = true
    needsDisplay = true
  }

  override func draw(_ dirtyRect: NSRect) {
    for (i, width) in widths.enumerated() {
      let t = phase(i)
      if t <= 0 { break }
      drawRow(width, y: (CGFloat(i) + 0.5) * style.pitch, t: t)
    }
  }

  // A seed expands into a capsule. Its ink dot rolls past the growing
  // text, then pulls a narrowing bridge from the cap and breaks free.
  private func drawRow(_ width: CGFloat, y: CGFloat, t: CGFloat) {
    let h = style.pitch - 4, r = h / 2
    let x = Self.padding
    let grow = 1 - pow(1 - min(1, t / 0.15), 3)
    let detach = max(0, (t - 0.76) / 0.24)
    let fade = max(0, (detach - 0.65) / 0.35)
    let separation = min(1, detach * 1.7)
    let dot = 0.20 * h * (1 - fade * fade) * (0.2 + 0.8 * grow)
    let edge = x + style.inset + width * fraction(t)
    let end = max(x + h, edge + style.inset + (1 - separation) * 15)
    let height = h * (0.39 + 0.61 * grow)
    let rect = CGRect(x: x + (h - height) / 2, y: y - height / 2,
      width: max(height, (end - x) * grow), height: height)
    let pill = NSBezierPath(roundedRect: rect, xRadius: height / 2, yRadius: height / 2)
    let point = CGPoint(x: rect.maxX - height / 2 + grow * (r - 16 + 41 * detach), y: y)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.14)
    shadow.shadowBlurRadius = 7
    shadow.shadowOffset = CGSize(width: 0, height: -1)
    shadow.set()
    style.background.setFill()
    pill.fill()
    NSGraphicsContext.restoreGraphicsState()
    guard dot > 0 else { return }
    let ink = NSBezierPath(ovalIn: CGRect(x: point.x - dot, y: y - dot, width: 2 * dot, height: 2 * dot))
    if point.x <= rect.maxX - dot {
      style.foreground.withAlphaComponent(grow).setFill()
      ink.fill()
    } else {
      // Draw both sides of the crossing in opposite colors.
      style.background.setFill()
      ink.fill()
      if point.x < rect.maxX + dot {
        NSGraphicsContext.saveGraphicsState()
        pill.addClip()
        style.foreground.setFill()
        ink.fill()
        NSGraphicsContext.restoreGraphicsState()
      }
      if point.x > rect.maxX, detach < 0.84 {
        let gap = (point.x - rect.maxX) / 18
        let l = rect.maxX - 0.28 * r, right = point.x
        let a = r * 0.67, b = dot * 0.90
        let waist = max(0, (1 - gap) * dot * 0.5)
        let neck = NSBezierPath()
        neck.move(to: .init(x: l, y: y - a))
        neck.curve(to: .init(x: right, y: y - b),
          controlPoint1: .init(x: rect.maxX + 2, y: y - waist),
          controlPoint2: .init(x: right - dot, y: y - waist))
        neck.line(to: .init(x: right, y: y + b))
        neck.curve(to: .init(x: l, y: y + a),
          controlPoint1: .init(x: right - dot, y: y + waist),
          controlPoint2: .init(x: rect.maxX + 2, y: y + waist))
        neck.close()
        style.background.setFill()
        neck.fill()
      }
    }
  }
}
