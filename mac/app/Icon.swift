import AppKit

// Convert the square artwork to macOS 1x and 2x icon representations.
// Crop in original pixels so transparent edge noise cannot leak into the Dock.
let artwork = NSImage(contentsOfFile: CommandLine.arguments[1])!
artwork.size = NSSize(width: 1254, height: 1254)
let output = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
let tile = NSRect(x: 100, y: 100, width: 824, height: 824)
let crop = NSRect(x: 94, y: 93, width: 1048, height: 1048)
let outline = NSBezierPath(roundedRect: tile, xRadius: 187, yRadius: 187)

for points in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let pixels = points * scale
    let bitmap = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.current = context
    context.imageInterpolation = .high
    let factor = CGFloat(pixels) / 1024
    context.cgContext.scaleBy(x: factor, y: factor)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor.black.withAlphaComponent(0.2)
    shadow.shadowBlurRadius = 14 * factor
    shadow.shadowOffset = NSSize(width: 0, height: -8 * factor)
    shadow.set()
    NSColor.white.setFill()
    outline.fill()
    NSGraphicsContext.restoreGraphicsState()
    outline.addClip()
    artwork.draw(in: tile, from: crop, operation: .sourceOver, fraction: 1)
    NSGraphicsContext.restoreGraphicsState()
    let suffix = scale == 2 ? "@2x" : ""
    let file = "icon_\(points)x\(points)\(suffix).png"
    try bitmap.representation(using: .png, properties: [:])!.write(to: output.appendingPathComponent(file))
  }
}
