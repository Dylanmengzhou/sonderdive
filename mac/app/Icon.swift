import AppKit

// One silhouette for the Finder artwork, the empty Dock well and the travelling drop.
let artwork = NSImage(contentsOfFile: CommandLine.arguments[1])!
let output = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
let assets = output.deletingLastPathComponent()
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
func color(_ hex: Int) -> NSColor {
  NSColor(srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 255) / 255,
    blue: CGFloat(hex & 255) / 255, alpha: 1)
}
enum State { case full, empty }
func render(_ state: State, _ size: Int, _ file: URL) throws {
  let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.saveGraphicsState()
  defer { NSGraphicsContext.restoreGraphicsState() }
  let gc = NSGraphicsContext(bitmapImageRep: bitmap)!
  NSGraphicsContext.current = gc
  let c = gc.cgContext, k = CGFloat(size) / 1024
  c.scaleBy(x:k,y:k)
  func shade(_ path: NSBezierPath, _ palette: [Int], _ angle: CGFloat) {
    NSGradient(colors: palette.map(color))!.draw(in:path,angle:angle)
  }
  func shadow(_ path: NSBezierPath, _ tint: NSColor, _ blur: CGFloat, _ y: CGFloat) {
    c.saveGState()
    c.setShadow(offset: CGSize(width:0,height:y*k),blur:blur*k,color:tint.cgColor)
    NSColor.white.setFill()
    path.fill()
    c.restoreGState()
  }
  do {
    let tile = NSBezierPath(roundedRect: NSRect(x:100,y:100,width:824,height:824),xRadius:188,yRadius:188)
    shadow(tile, .black.withAlphaComponent(0.21), 17, -10)
    shade(tile,[0xffffff,0xe7f5ff,0xc5d9f4],-65)
    tile.lineWidth = 7
    NSColor.white.withAlphaComponent(0.65).setStroke()
    tile.stroke()
  }
  let width: CGFloat = 658
  let height = width * artwork.size.height / artwork.size.width
  let rect = NSRect(x:512-width/2,y:512-height/2,width:width,height:height)
  gc.imageInterpolation = .high
  if state != .empty {
    c.saveGState()
    c.setShadow(offset: CGSize(width:0,height:-16*k), blur:24*k, color:color(0x174c80).withAlphaComponent(0.32).cgColor)
    artwork.draw(in:rect,from:.zero,operation:.sourceOver,fraction:1)
    c.restoreGState()
  } else {
    // Clip a shadow cast by the surrounding material into each recess.
    func recess(_ path: NSBezierPath, _ palette: [Int], depth: CGFloat) {
      path.lineWidth = 12
      NSColor.white.withAlphaComponent(0.94).setStroke()
      path.stroke()
      shade(path,palette,-80)
      c.saveGState()
      path.addClip()
      let outside = NSBezierPath(rect:NSRect(x:-100,y:-100,width:1224,height:1224))
      outside.append(path)
      outside.windingRule = .evenOdd
      for (offset, tint) in [(-depth, color(0x0b325b).withAlphaComponent(0.66)),
                             (depth * 0.52, NSColor.white.withAlphaComponent(0.7))] {
        c.setShadow(offset:CGSize(width:offset*k*0.35,height:offset*k),blur:depth*k*1.5,color:tint.cgColor)
        tint.setFill()
        outside.fill()
      }
      c.restoreGState()
    }
    let socket = NSBezierPath()
    socket.move(to:NSPoint(x:506,y:827))
    socket.curve(to:NSPoint(x:210,y:455),controlPoint1:NSPoint(x:456,y:827),controlPoint2:NSPoint(x:210,y:637))
    socket.curve(to:NSPoint(x:506,y:191),controlPoint1:NSPoint(x:210,y:306),controlPoint2:NSPoint(x:347,y:191))
    socket.curve(to:NSPoint(x:806,y:455),controlPoint1:NSPoint(x:676,y:191),controlPoint2:NSPoint(x:806,y:307))
    socket.curve(to:NSPoint(x:506,y:827),controlPoint1:NSPoint(x:806,y:637),controlPoint2:NSPoint(x:556,y:827))
    socket.close()
    recess(socket,[0x8dadd2,0xaac6e5,0xbad6f0],depth:26)
    let well = NSBezierPath(ovalIn:NSRect(x:369,y:338,width:278,height:278))
    recess(well,[0x14355a,0x386693,0x82abd1],depth:18)
    let arrow = NSBezierPath()
    arrow.move(to:NSPoint(x:435,y:501))
    arrow.line(to:NSPoint(x:508,y:428))
    arrow.line(to:NSPoint(x:581,y:501))
    arrow.lineWidth = 35
    arrow.lineCapStyle = .round
    arrow.lineJoinStyle = .round
    c.setShadow(offset:.zero,blur:14*k,color:color(0x9edfff).cgColor)
    color(0xc9e7ff).setStroke()
    arrow.stroke()
  }
  try bitmap.representation(using:.png,properties:[:])!.write(to:file)
}
for points in [16,32,128,256,512] {
  for scale in [1,2] {
    try render(.full,points*scale,output.appendingPathComponent("icon_\(points)x\(points)\(scale == 2 ? "@2x" : "").png"))
  }
}
try render(.empty,512,assets.appendingPathComponent("TerraExpanded.png"))
