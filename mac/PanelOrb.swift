import AppKit
import QuartzCore

/// A transparent part of the panel: pointer tracking and dragging belong to its parent.
@MainActor
final class PanelOrb: NSView {
  private let petals = CALayer()
  private let luminous = CALayer()
  private let pointer = CALayer()
  private let litPointer = CALayer()
  private var listening = false
  private var speaking = false
  private var working = false
  private var hovered = false
  private var blocked = false

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    setAccessibilityElement(false)
    petals.contents = Self.quietGlass
    luminous.contents = Self.liveGlass
    pointer.contents = Self.arrow
    litPointer.contents = Self.activeArrow
    petals.shadowColor = NSColor.black.cgColor
    petals.shadowOffset = CGSize(width: 0, height: -1)
    petals.shadowRadius = 3
    petals.shadowOpacity = 0.18
    layer?.addSublayer(petals)
    petals.addSublayer(luminous)
    layer?.addSublayer(pointer)
    pointer.addSublayer(litPointer)
    update(animated: false)
  }

  required init?(coder: NSCoder) { nil }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }

  override func layout() {
    super.layout()
    let edge = min(bounds.width, bounds.height)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for plane in [petals, luminous, pointer, litPointer] {
      plane.bounds = CGRect(x: 0, y: 0, width: edge, height: edge)
      plane.position = CGPoint(x: edge / 2, y: edge / 2)
    }
    petals.position = CGPoint(x: bounds.midX, y: bounds.midY)
    pointer.position = petals.position
    CATransaction.commit()
  }

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    update(animated: false)
  }
  override func viewDidHide() {
    super.viewDidHide()
    stopMotion()
  }
  override func viewDidUnhide() {
    super.viewDidUnhide()
    update(animated: false)
  }

  func setState(listening: Bool, speaking: Bool, working: Bool, hovered: Bool, blocked: Bool) {
    guard self.listening != listening || self.speaking != speaking
      || self.working != working || self.hovered != hovered || self.blocked != blocked else { return }
    if self.blocked != blocked {
      self.blocked = blocked
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      petals.contents = blocked ? Self.mutedGlass : Self.quietGlass
      pointer.contents = blocked ? Self.mutedArrow : Self.arrow
      CATransaction.commit()
    }
    self.listening = listening
    self.speaking = speaking
    self.working = working
    self.hovered = hovered
    update(animated: true)
  }

  private func stopMotion() {
    petals.removeAllAnimations()
    luminous.removeAllAnimations()
    pointer.removeAllAnimations()
    litPointer.removeAllAnimations()
  }

  private func update(animated: Bool) {
    let visible = window != nil && !isHiddenOrHasHiddenAncestor
    let motion = visible && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    let bright = speaking || working
    CATransaction.begin()
    CATransaction.setDisableActions(!animated || !motion)
    CATransaction.setAnimationDuration(bright ? 0.16 : 0.27)
    CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .easeInEaseOut))
    luminous.opacity = blocked ? 0 : bright ? 1 : (hovered ? 0.23 : 0)
    litPointer.opacity = !blocked && bright ? 1 : 0
    pointer.opacity = working && !speaking ? 0.42 : (bright ? 1 : 0.75)
    let zoom: CGFloat = hovered && motion ? 1.025 : 1
    petals.transform = CATransform3DMakeScale(zoom, zoom, 1)
    CATransaction.commit()
    guard motion && !blocked && (listening || bright) else { stopMotion(); return }
    // The compositor drives the motion. No display link, redraws or per-frame allocations.
    if petals.animation(forKey: "sway") == nil {
      let turn = CABasicAnimation(keyPath: "transform.rotation.z")
      turn.fromValue = 0.015
      turn.toValue = -0.21
      turn.duration = 2.65
      turn.autoreverses = true
      turn.repeatCount = .infinity
      turn.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      petals.add(turn, forKey: "sway")
    }
    let period = speaking ? 0.39 : (working ? 0.82 : 1.62)
    if petals.animation(forKey: "breathe")?.duration != period {
      let pulse = CABasicAnimation(keyPath: "transform.scale")
      pulse.isAdditive = true
      pulse.fromValue = bright ? -0.012 : -0.008
      pulse.toValue = bright ? 0.012 : 0.003
      pulse.duration = period
      pulse.repeatCount = .infinity
      pulse.autoreverses = true
      pulse.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      petals.add(pulse, forKey: "breathe")
    }
  }

  // Static optical profiles blended by the compositor. Distances are in
  // normalized panel coordinates so highlights stay crisp on Retina displays.
  private static let quietGlass = glass(live: false)
  private static let mutedGlass = grayscale(quietGlass)
  private static let mutedArrow = grayscale(arrow)
  private static let liveGlass = glass(live: true)
  private static let arrow = cursor(live: false)
  private static let activeArrow = cursor(live: true)
  private static let resolution = 256
  private static let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!

  // Desaturate once, preserving the premultiplied alpha of the translucent rim.
  private static func grayscale(_ image: CGImage?) -> CGImage? {
    guard let image,
      let canvas = CGContext(data: nil, width: resolution, height: resolution, bitsPerComponent: 8,
        bytesPerRow: 4 * resolution, space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
      let data = canvas.data
    else { return nil }
    canvas.draw(image, in: CGRect(x: 0, y: 0, width: resolution, height: resolution))
    let pixel = data.assumingMemoryBound(to: UInt8.self)
    for i in stride(from: 0, to: resolution * resolution * 4, by: 4) {
      let light = 54 * Int(pixel[i]) + 183 * Int(pixel[i + 1]) + 19 * Int(pixel[i + 2])
      let gray = UInt8(light >> 8)
      pixel[i] = gray
      pixel[i + 1] = gray
      pixel[i + 2] = gray
    }
    return canvas.makeImage()
  }

  private static func glass(live: Bool) -> CGImage? {
    let side = resolution
    let centers = (0..<6).map { i -> SIMD2<Double> in
      let angle = (Double(i) * 60 - 106) * Double.pi / 180
      return SIMD2(cos(angle), sin(angle)) * 0.256
    }
    typealias RGB = SIMD3<Double>
    let top = live ? RGB(76, 193, 236) : RGB(119, 151, 193)
    let bottom = live ? RGB(19, 112, 237) : RGB(54, 89, 151)
    let frost = live ? RGB(187, 227, 246) : RGB(177, 196, 229)
    let line = live ? RGB(219, 252, 255) : RGB(218, 229, 255)
    func blend(_ a: RGB, _ b: RGB, _ weight: Double) -> RGB {
      a + (b - a) * min(1, max(0, weight))
    }
    var pixels = [UInt8](repeating: 0, count: side * side * 4)
    for y in 0..<side {
      for x in 0..<side {
        let point = (SIMD2(Double(x), Double(y)) + 0.5) / Double(side) - 0.5
        let radius = sqrt(point.x * point.x + point.y * point.y)
        var nearest = 1.0
        var next = 1.0
        for center in centers {
          let v = point - center
          let square = v.x * v.x + v.y * v.y
          next = min(next, max(nearest, square))
          nearest = min(nearest, square)
        }
        // Sharply defined silhouette, with soft optical transitions under the surface.
        let inset = max(0.394 - radius, 0.227 - sqrt(nearest))
        if inset < -0.016 { continue }
        let alpha = min(1, max(0, 1 + inset * 75))
        let arc = min(1, abs(point.y) * 2.55)
        let overlap = max(0, 1 - (sqrt(next) - sqrt(nearest)) * 8)
        let depth = max(0.422 - radius, inset + 0.03125 * overlap * overlap)
        let falloff = min(1, max(0, depth * 7.2 - 0.08))
        let fade = 1 - falloff * falloff * (3 - 2 * falloff)
        let ice = fade * (0.57 + arc * 0.15 - point.x * 0.24 - 0.22 * point.y)
        let band = (point.y + 0.26 - point.x * 0.1) / 0.52
        var color = blend(top, bottom, band)
        color = blend(color, frost, ice)
        let specular = max(0, 1 - abs(inset - 0.005) * 184)
        color = blend(color, line, arc * specular)
        let shade = max(0, 1 - arc * 1.1) * max(0, 1 - inset * 48)
        color = blend(color, RGB(22, 40, 80), shade * 0.87)
        let i = 4 * (y * side + x)
        for c in 0..<3 { pixels[i + c] = UInt8(clamping: Int(color[c] * alpha)) }
        pixels[i + 3] = UInt8(alpha * 255)
      }
    }
    guard let provider = CGDataProvider(data: Data(pixels) as CFData) else { return nil }
    return CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32,
      bytesPerRow: side * 4, space: colorSpace,
      bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
      provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
  }

  private static func cursor(live: Bool) -> CGImage? {
    let side = resolution
    guard let canvas = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8,
      bytesPerRow: side * 4, space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    canvas.translateBy(x: 0, y: CGFloat(side))
    canvas.scaleBy(x: CGFloat(side) / 232, y: -CGFloat(side) / 232)
    canvas.move(to: CGPoint(x: 84, y: 99))
    canvas.addCurve(to: CGPoint(x: 104, y: 83), control1: CGPoint(x: 80, y: 87),
                    control2: CGPoint(x: 91, y: 78))
    canvas.addLine(to: CGPoint(x: 144, y: 97))
    canvas.addCurve(to: CGPoint(x: 144, y: 123), control1: CGPoint(x: 157, y: 102),
                    control2: CGPoint(x: 157, y: 119))
    canvas.addLine(to: CGPoint(x: 132, y: 127))
    canvas.addQuadCurve(to: CGPoint(x: 128, y: 131), control: CGPoint(x: 129, y: 128))
    canvas.addLine(to: CGPoint(x: 125, y: 143))
    canvas.addCurve(to: CGPoint(x: 97, y: 143), control1: CGPoint(x: 122, y: 157),
                    control2: CGPoint(x: 102, y: 158))
    canvas.closePath()
    canvas.clip()
    let colors: [CGFloat] = live ? [0.05, 0.26, 0.37, 1, 0.01, 0.15, 0.31, 1]
                                : [0.12, 0.18, 0.26, 1, 0.07, 0.12, 0.21, 1]
    guard let gradient = CGGradient(colorSpace: colorSpace, colorComponents: colors,
                                     locations: [0, 1], count: 2) else { return nil }
    canvas.drawLinearGradient(gradient, start: CGPoint(x: 110, y: 80),
                             end: CGPoint(x: 121, y: 156), options: [])
    return canvas.makeImage()
  }
}
