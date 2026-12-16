import AppKit
import ScreenCaptureKit

typealias Obj = [String: Any]
struct Issue: Error {
  let reason: String
  init(_ reason: String) { self.reason = reason }
}
let marker: Int64 = 94_512_876

func ax(_ e: AXUIElement, _ key: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, key as CFString, &value) == .success ? value : nil
}
func normalized(_ text: String) -> String {
  text.folding(
    options: [.caseInsensitive, .widthInsensitive, .diacriticInsensitive], locale: .current
  )
  .filter { !$0.isWhitespace }
}
func foreground() throws -> NSRunningApplication {
  guard let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != getpid() else {
    throw Issue("请先切到目标应用")
  }
  return app
}
private func catalogName(_ raw: String?) -> String? {
  guard let raw else { return nil }
  var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  if text.lowercased().hasSuffix(".app") { text.removeLast(4) }
  guard !text.isEmpty, text.count <= 128, !text.contains("/"),
    text.rangeOfCharacter(from: .controlCharacters) == nil
  else { return nil }
  return text.precomposedStringWithCanonicalMapping
}

// Read both naming keys without changing the user's preferred languages. A .strings
// file can be a binary/XML plist or an old-style UTF-16 strings dictionary.
private func catalogAliases(_ bundle: Bundle, _ names: [String?]) -> [String] {
  var aliases = Set(names.compactMap(catalogName))
  func include(_ info: Obj?) {
    for key in ["CFBundleDisplayName", "CFBundleName"] {
      if let value = catalogName(info?[key] as? String) { aliases.insert(value) }
    }
  }
  include(bundle.infoDictionary)
  include(bundle.localizedInfoDictionary)
  if let resources = bundle.resourceURL {
    let root = bundle.bundleURL.resolvingSymlinksInPath().path + "/"
    for locale in bundle.localizations {
      let language = locale.lowercased().split { $0 == "-" || $0 == "_" }.first
      guard let language,
        ["base", "en", "english", "zh", "chinese", "simplified chinese", "traditional chinese"]
          .contains(String(language)), !locale.contains("/")
      else { continue }
      let url = resources.appendingPathComponent(locale + ".lproj/InfoPlist.strings")
        .resolvingSymlinksInPath()
      guard url.path.hasPrefix(root),
        let attrs = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
        attrs.isRegularFile == true, let bytes = attrs.fileSize, bytes <= 1024 * 1024,
        let data = try? Data(contentsOf: url),
        let strings = try? PropertyListSerialization.propertyList(from: data, format: nil) as? Obj
      else { continue }
      include(strings)
    }
  }
  return aliases.sorted()
}

private func catalogBundle(_ url: URL) -> Bundle? {
  guard url.isFileURL, url.pathExtension.lowercased() == "app",
    !url.deletingLastPathComponent().pathComponents.contains(where: { component in
      let name = component.lowercased()
      return name.hasPrefix(".")
        || [
          "contents", "helpers", "loginitems", "xpcservices",
          "frameworks", "plug-ins", "apptranslocation",
        ].contains(name)
        || ["app", "framework", "appex", "bundle", "xpc"].contains((name as NSString).pathExtension)
    }),
    let bundle = Bundle(url: url), let id = bundle.bundleIdentifier, !id.isEmpty,
    id != Bundle.main.bundleIdentifier,
    bundle.infoDictionary?["CFBundlePackageType"] as? String == "APPL",
    let executable = bundle.executableURL,
    FileManager.default.isExecutableFile(atPath: executable.path)
  else { return nil }
  // Only the desktop file manager is a public launch target inside CoreServices.
  if url.path.hasPrefix("/System/Library/") && id != "com.apple.finder" { return nil }
  for key in ["LSBackgroundOnly", "LSUIElement"] {
    let value = bundle.infoDictionary?[key]
    if (value as? NSNumber)?.boolValue == true || (value as? NSString)?.boolValue == true {
      return nil
    }
  }
  return bundle
}

func catalog() -> [Obj] {
  let fm = FileManager.default
  let workspace = NSWorkspace.shared
  var candidates = Set<URL>()
  var runningNames = [String: String]()
  for app in workspace.runningApplications
  where app.activationPolicy == .regular && !app.isTerminated && app.processIdentifier != getpid() {
    guard let url = app.bundleURL?.resolvingSymlinksInPath() else { continue }
    candidates.insert(url)
    runningNames[url.path] = app.localizedName
  }
  candidates.insert(
    URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app", isDirectory: true))
  for root in [
    URL(fileURLWithPath: "/System/Applications", isDirectory: true),
    URL(fileURLWithPath: "/Applications", isDirectory: true),
    fm.homeDirectoryForCurrentUser.appendingPathComponent("Applications", isDirectory: true),
  ] {
    guard
      let files = fm.enumerator(
        at: root, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
        options: [.skipsPackageDescendants, .skipsHiddenFiles], errorHandler: { _, _ in true })
    else { continue }
    for case let url as URL in files {
      guard let info = try? url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
        info.isDirectory == true, info.isSymbolicLink != true
      else { continue }
      if url.pathExtension.lowercased() == "app" {
        files.skipDescendants()
        candidates.insert(url.resolvingSymlinksInPath())
      }
    }
  }

  // launch() resolves a bundle ID again. Never offer the name of a different
  // installation when duplicate IDs exist or a registration points elsewhere.
  var result = [String: Obj]()
  for url in candidates {
    guard let bundle = catalogBundle(url), let id = bundle.bundleIdentifier,
      result[id] == nil, let registered = workspace.urlForApplication(withBundleIdentifier: id),
      registered.resolvingSymlinksInPath().path == url.path,
      let name = catalogName(url.lastPathComponent)
    else { continue }
    let localized = catalogName(fm.displayName(atPath: url.path)) ?? name
    result[id] = [
      "id": id, "name": name, "localized": localized,
      "aliases": catalogAliases(bundle, [name, localized, runningNames[url.path]]),
    ]
  }
  return result.keys.sorted().compactMap { result[$0] }
}
func launch(_ id: String, answer: @escaping (Obj) -> Void) throws {
  guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else {
    throw Issue("找不到应用")
  }
  let cfg = NSWorkspace.OpenConfiguration()
  cfg.activates = true
  NSWorkspace.shared.openApplication(at: url, configuration: cfg) { running, error in
    if let app = running {
      app.activate()
      answer(["pid": Int(app.processIdentifier), "app": app.localizedName ?? id])
    } else {
      answer(["error": "打开应用失败"])
    }
  }
}
// Search only visible exact labels. Ambiguity and incomplete scans fall back to vision.
func pressLabel(_ label: String, _ pid: pid_t) throws -> Bool {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.08)
  guard let window = ax(app, kAXFocusedWindowAttribute) else { return false }
  var queue = [window as! AXUIElement]
  var i = 0
  var hits = [AXUIElement]()
  let deadline = ProcessInfo.processInfo.systemUptime + 0.115
  while i < queue.count {
    if i >= 350 || ProcessInfo.processInfo.systemUptime > deadline { return false }
    let e = queue[i]
    i += 1
    let role = ax(e, kAXRoleAttribute) as? String ?? ""
    if [
      "AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTab",
    ].contains(role) {
      for k in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
        if let text = ax(e, k) as? String, normalized(text) == normalized(label) {
          hits.append(e)
          break
        }
      }
    }
    if hits.count > 1 { return false }
    if let children = ax(e, kAXChildrenAttribute) as? [AXUIElement] {
      queue.append(contentsOf: children)
    }
  }
  guard let el = hits.first, try foreground().processIdentifier == pid else { return false }
  return AXUIElementPerformAction(el, kAXPressAction as CFString) == .success
}
struct Scene {
  let pid: pid_t
  let id: CGWindowID
  let bounds: CGRect
  let app: String
  let bundle: String
  var token: String { "\(pid):\(id):\(bounds)" }
  var summary: Obj { ["pid": Int(pid), "bundle": bundle, "app": app, "token": token] }
  init() throws {
    let active = try foreground()
    let p = active.processIdentifier
    guard
      let list = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Obj]
    else { throw Issue("无法读取窗口") }
    for win in list
    where win[kCGWindowOwnerPID as String] as? Int == Int(p)
      && win[kCGWindowLayer as String] as? Int == 0
    {
      guard let dict = win[kCGWindowBounds as String] as? NSDictionary,
        let frame = CGRect(dictionaryRepresentation: dict),
        frame.width > 60, frame.height > 45, let num = win[kCGWindowNumber as String] as? UInt32
      else { continue }
      pid = p
      id = num
      bounds = frame
      app = active.localizedName ?? ""
      bundle = active.bundleIdentifier ?? ""
      return
    }
    throw Issue("当前应用没有可操作窗口")
  }
}

// Inspect the isolated window before JPEG encoding or compositing over black.
// Both RGBA and BGRA work here: each channel is compared only with itself.
struct FrameQuality: Equatable {
  let uniform: Bool
  let opaque: Bool
  var summary: [String: Bool] { ["uniform": uniform, "opaque": opaque] }

  static func measure(_ image: CGImage) throws -> FrameQuality {
    let w = image.width, h = image.height
    // Most captures are already 8-bit premultiplied BGRA.
    if image.bitsPerComponent == 8, image.bitsPerPixel == 32,
      image.bitmapInfo.contains(.byteOrder32Little), image.alphaInfo == .premultipliedFirst,
      let data = image.dataProvider?.data, CFDataGetLength(data) >= image.bytesPerRow * h,
      let bytes = CFDataGetBytePtr(data)
    {
      return withExtendedLifetime(data) {
        measure(bytes, width: w, height: h, stride: image.bytesPerRow)
      }
    }
    guard let context = CGContext(
      data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
      space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue),
      let bytes = context.data
    else { throw Issue("无法检查窗口图像") }
    context.setBlendMode(.copy)
    context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    return withExtendedLifetime(context) {
      measure(bytes.assumingMemoryBound(to: UInt8.self), width: w, height: h, stride: w * 4)
    }
  }

  static func measure(_ bytes: UnsafePointer<UInt8>, width: Int, height: Int, stride: Int)
    -> FrameQuality
  {
    // A median background keeps a few bright or dark specks from skewing the
    // reference. Ignore RGB hidden by zero alpha and normalize translucent edges.
    var channels = [[Int]](repeating: [], count: 3)
    for row in 0..<7 {
      for col in 0..<7 {
        let p = bytes + ((2 * row + 1) * height / 14) * stride + ((2 * col + 1) * width / 14) * 4
        let alpha = Int(p[3])
        for c in 0..<3 {
          channels[c].append(alpha < 16 ? 0 : Int(p[c]) * 255 / alpha)
        }
      }
    }
    let background = channels.map { $0.sorted()[24] }
    let r = background[0], g = background[1], b = background[2]
    var opaque = false
    // Count adjacent contrasting pixels in small tiles, not the percentage of
    // the full window. Even a tiny label on an otherwise blank page matters.
    let columns = (width + 23) / 24
    var counts = [Int](repeating: 0, count: columns * ((height + 23) / 24))
    var above = [Bool](repeating: false, count: width)
    let inset = min(width, height) >= 100 ? 2 : 0
    for y in 0..<height {
      var left = false
      let row = bytes + y * stride
      for x in 0..<width {
        let p = row + x * 4
        let alpha = Int(p[3])
        if alpha > 0 { opaque = true }
        let different =
          alpha >= 16 && x >= inset && x < width - inset && y >= inset && y < height - inset
          && (abs(Int(p[0]) * 255 - r * alpha) >= 14 * 255
            || abs(Int(p[1]) * 255 - g * alpha) >= 14 * 255
            || abs(Int(p[2]) * 255 - b * alpha) >= 14 * 255)
        if different && (left || above[x]) {
          let tile = (y / 24) * columns + x / 24
          counts[tile] += 1
          if counts[tile] >= 8 { return FrameQuality(uniform: false, opaque: true) }
        }
        left = different
        above[x] = different
      }
    }
    return FrameQuality(uniform: true, opaque: opaque)
  }
}

// Check both the target patch and coarse layout. Ignore unrelated blinking carets.
func raster(_ image: CGImage, _ rect: CGRect, _ w: Int, _ h: Int) -> [UInt8] {
  guard
    let crop = image.cropping(
      to: rect.intersection(CGRect(x: 0, y: 0, width: image.width, height: image.height))),
    let ctx = CGContext(
      data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { return [] }
  ctx.interpolationQuality = .medium
  ctx.draw(crop, in: CGRect(x: 0, y: 0, width: w, height: h))
  guard let ptr = ctx.data else { return [] }
  return Array(
    UnsafeBufferPointer(start: ptr.assumingMemoryBound(to: UInt8.self), count: w * h * 4))
}
func sameLayout(_ old: CGImage, _ new: CGImage) -> Bool {
  let rect = CGRect(x: 0, y: 0, width: old.width, height: old.height)
  let a = raster(old, rect, 80, 56)
  let b = raster(new, rect, 80, 56)
  guard a.count == b.count, !a.isEmpty else { return false }
  var changes = 0
  for i in a.indices where abs(Int(a[i]) - Int(b[i])) > 14 { changes += 1 }
  return changes < 40
}
func sameTarget(_ old: CGImage, _ new: CGImage, _ x: Int, _ y: Int) -> Bool {
  guard old.width == new.width, old.height == new.height else { return false }
  let patch = CGRect(x: x - 48, y: y - 28, width: 96, height: 56)
  let target = raster(old, patch, 96, 56)
  return !target.isEmpty && target == raster(new, patch, 96, 56)
}

// For a confirmed key, layout similarity alone can hide changed recipients.
// Keep only selection metadata; do not read or retain field contents.
struct FocusState {
  let element: AXUIElement
  let windowOnly: Bool
  let selection: CFRange?
  let caret: Caret?

  init?(_ pid: pid_t) {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.04)
    var candidate: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(
      app, kAXFocusedUIElementAttribute as CFString, &candidate)
    switch result {
    case .success: windowOnly = false
    case .noValue, .notImplemented, .attributeUnsupported:
      candidate = ax(app, kAXFocusedWindowAttribute)
      windowOnly = true
    default: return nil
    }
    guard let item = candidate, CFGetTypeID(item) == AXUIElementGetTypeID() else { return nil }
    element = item as! AXUIElement
    AXUIElementSetMessagingTimeout(element, 0.04)
    var range = CFRange()
    if let value = ax(element, kAXSelectedTextRangeAttribute),
      CFGetTypeID(value) == AXValueGetTypeID(),
      AXValueGetValue(value as! AXValue, .cfRange, &range), range.location >= 0
    {
      selection = range
      caret =
        range.length == 0
        ? Caret(element: element, offset: range.location, range: value as! AXValue) : nil
    } else {
      selection = nil
      caret = nil
    }
  }

  func matches(_ other: FocusState) -> Bool {
    windowOnly == other.windowOnly && CFEqual(element, other.element)
      && selection?.location == other.selection?.location
      && selection?.length == other.selection?.length
  }
}

struct Caret {
  let element: AXUIElement
  let offset: CFIndex
  let range: AXValue

  func bounds(in scene: Scene, image: CGImage) -> CGRect? {
    var value: CFTypeRef?
    var rect = CGRect.zero
    guard
      AXUIElementCopyParameterizedAttributeValue(
        element, kAXBoundsForRangeParameterizedAttribute as CFString, range, &value
      ) == .success, let value, CFGetTypeID(value) == AXValueGetTypeID(),
      AXValueGetValue(value as! AXValue, .cgRect, &rect), rect.width <= 4, rect.height > 0
    else { return nil }
    let sx = CGFloat(image.width) / scene.bounds.width
    let sy = CGFloat(image.height) / scene.bounds.height
    return CGRect(
      x: (rect.minX - scene.bounds.minX) * sx,
      y: (rect.minY - scene.bounds.minY) * sy,
      width: rect.width * sx, height: rect.height * sy)
  }
}

func stableForKey(
  _ old: CGImage, _ new: CGImage, _ before: Caret?, _ after: Caret?,
  _ scene: Scene, _ samples: inout [[Int: Int]]
) -> Bool {
  guard old.width == new.width, old.height == new.height, sameLayout(old, new) else { return false }
  let rect = CGRect(x: 0, y: 0, width: old.width, height: old.height)
  let a = raster(old, rect, old.width, old.height)
  let b = raster(new, rect, old.width, old.height)
  guard !a.isEmpty, a.count == b.count else { return false }
  if a == b { return true }
  guard let before, let after, CFEqual(before.element, after.element),
    before.offset == after.offset, let caret = after.bounds(in: scene, image: new)
  else { return false }
  // The insertion point fades. An intermediate opacity may never recur exactly.
  // AppKit can report the zero-length range one line above the painted caret.
  // Require two distinct samples bracketing the *original* pixel values, with
  // all changes confined to one caret and its antialiased edge.
  guard (6...48).contains(caret.height) else { return false }
  var delta = [Int: Int]()
  var changed = CGRect.null
  var core = CGRect.null
  for i in stride(from: 0, to: a.count, by: 4) {
    if a[i] == b[i] && a[i + 1] == b[i + 1] && a[i + 2] == b[i + 2] && a[i + 3] == b[i + 3] {
      continue
    }
    let rect = CGRect(x: i / 4 % old.width, y: i / 4 / old.width, width: 1, height: 1)
    changed = changed.union(rect)
    if changed.width > 8 || changed.height > caret.height + 8 { return false }
    for k in i..<(i + 4) where a[k] != b[k] {
      let d = Int(b[k]) - Int(a[k])
      delta[k] = d
      if abs(d) >= 32 { core = core.union(rect) }
    }
  }
  guard core.isNull || core.width <= 4,
    [caret, caret.offsetBy(dx: 0, dy: caret.height)].contains(where: {
      $0.insetBy(dx: -4, dy: -4).contains(changed)
    })
  else { return false }
  for previous in samples {
    var reversal = CGRect.null
    var conflict = false
    for (k, d) in delta {
      let prior = previous[k, default: 0]
      // A persistent alteration, even inside the caret, cannot be a fade.
      if abs(prior) > 2 && abs(d) > 2 && (prior > 0) == (d > 0) {
        conflict = true
        break
      }
      if abs(prior - d) >= 32 && prior * d < 0 {
        reversal = reversal.union(
          CGRect(x: k / 4 % old.width, y: k / 4 / old.width, width: 1, height: 1))
      }
    }
    if !conflict && !reversal.isNull && reversal.width <= 4
      && abs(reversal.height - caret.height) <= 2
    {
      return true
    }
  }
  samples.append(delta)
  return false
}
private var snapshotID = 0
private var lastFromStream = false
private var lastFocus: FocusState?
var lastImage: CGImage? {
  didSet {
    snapshotID &+= 1
    if lastImage == nil { lastFocus = nil }
  }
}
var observed: (Scene, Int, Int)?
var cachedWindow: SCWindow?

func windowImageSize(_ bounds: CGRect, maxWidth: CGFloat = 1200, maxHeight: CGFloat = 900)
  -> (width: Int, height: Int)
{
  let scale = min(1, maxWidth / bounds.width, maxHeight / bounds.height)
  return (max(1, Int(bounds.width * scale)), max(1, Int(bounds.height * scale)))
}

// A live stream and a one-shot screenshot can otherwise choose different
// capture resolution and color conversions for the same desktop-independent
// window. Compare fresh samples using precisely the same pixel pipeline.
func windowCaptureConfiguration(_ bounds: CGRect) -> SCStreamConfiguration {
  let size = windowImageSize(bounds)
  let config = SCStreamConfiguration()
  config.width = size.width
  config.height = size.height
  config.captureResolution = .best
  config.scalesToFit = true
  config.preservesAspectRatio = true
  config.pixelFormat = kCVPixelFormatType_32BGRA
  config.colorSpaceName = CGColorSpace.sRGB
  config.showsCursor = false
  config.ignoreShadowsSingleWindow = true
  config.capturesAudio = false
  if #available(macOS 15, *) {
    config.captureMicrophone = false
    config.captureDynamicRange = .SDR
  }
  return config
}

@MainActor func snapshotJPEG(_ image: CGImage) throws -> String {
  guard let bytes = NSBitmapImageRep(cgImage: image).representation(
    using: .jpeg, properties: [.compressionFactor: 0.74])
  else { throw Issue("画面编码失败") }
  return bytes.base64EncodedString()
}

// Both entry points publish a single atomic observation. This increments
// snapshotID even for a repeated sample, invalidating any earlier approval.
@MainActor func commitObservation(
  _ image: CGImage, scene: Scene, focus: FocusState?, quality: FrameQuality,
  jpeg: String, attempts: Int, metadata: Obj
) -> Obj {
  observed = (scene, image.width, image.height)
  lastFocus = focus
  lastImage = image
  lastFromStream = metadata["seq"] != nil
  var data = metadata
  data["snapshotID"] = snapshotID
  data["attempts"] = attempts
  data["width"] = image.width
  data["height"] = image.height
  data["frameQuality"] = quality.summary
  data["image"] = jpeg
  return data
}

@MainActor func snapshot(_ request: Obj) async throws -> Obj {
  guard CGPreflightScreenCaptureAccess() else { throw Issue("需要屏幕录制权限") }
  let s = try Scene()
  if let pid = request["pid"] as? Int, pid != Int(s.pid) { throw Issue("前台应用变化，已暂停") }
  let review = request["reviewCheck"] as? Bool == true
  let originalID = snapshotID
  let original = observed?.0.token == s.token ? lastImage : nil
  let originalFocus = lastFocus
  var attempts = 0
  func rejected(_ reason: String) -> Obj {
    var result = s.summary
    result["stable"] = false
    result["reason"] = reason
    result["attempts"] = attempts
    return result
  }
  let anchored = request["originalID"] != nil
  if !review && anchored && request["originalID"] as? Int != originalID {
    return rejected("reference_replaced")
  }
  if review {
    guard let expectedToken = request["token"] as? String, s.token == expectedToken else {
      return rejected("scene_changed")
    }
    guard let expectedID = request["originalID"] as? Int, expectedID == originalID else {
      return rejected("reference_replaced")
    }
    guard original != nil else { return rejected("reference_unavailable") }
    guard originalFocus != nil else { return rejected("focus_unavailable") }
  }
  if cachedWindow?.windowID != s.id || cachedWindow?.frame != s.bounds
    || cachedWindow?.owningApplication?.processID != s.pid
  {
    let content = try await SCShareableContent.excludingDesktopWindows(
      true, onScreenWindowsOnly: true)
    cachedWindow = content.windows.first {
      $0.windowID == s.id && $0.owningApplication?.processID == s.pid
    }
  }
  guard let window = cachedWindow else { throw Issue("无法捕获前台窗口") }
  let config = windowCaptureConfiguration(s.bounds)
  let filter = SCContentFilter(desktopIndependentWindow: window)
  // An approval belongs to the exact pre-review observation. Never compare two
  // consecutive retries: a changed draft would appear stable on the second try.
  var caretSamples = [[Int: Int]]()
  let schedule = review ? [0, 160, 355, 580, 820] : [0]
  let start = ProcessInfo.processInfo.systemUptime
  for (index, deadline) in schedule.enumerated() {
    let wait = Double(deadline) / 1000 - (ProcessInfo.processInfo.systemUptime - start)
    if wait > 0 { try await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000)) }
    if snapshotID != originalID {
      if review || anchored { return rejected("reference_replaced") }
      throw Issue("画面已被替换")
    }
    if review {
      guard (try? Scene().token) == s.token else { return rejected("scene_changed") }
      guard let focus = FocusState(s.pid) else { return rejected("focus_unavailable") }
      guard originalFocus?.matches(focus) == true else { return rejected("focus_changed") }
    }
    attempts += 1
    let image: CGImage
    if lastFromStream && original != nil && (review || anchored) {
      image = try await FreshWindowSample.capture(filter,config)
    } else {
      let sample = try await SCScreenshotManager.captureSampleBuffer(
        contentFilter: filter, configuration: config)
      guard let fresh = copyWindowSample(sample, width: config.width, height: config.height) else {
        throw Issue("无法读取指定尺寸的窗口截图")
      }
      image = fresh
    }
    if snapshotID != originalID {
      if review || anchored { return rejected("reference_replaced") }
      throw Issue("画面已被替换")
    }
    guard (try? Scene().token) == s.token else {
      if review { return rejected("scene_changed") }
      throw Issue("窗口已变化")
    }
    let focus = FocusState(s.pid)
    var data = s.summary
    if review {
      guard let focus else { return rejected("focus_unavailable") }
      guard originalFocus?.matches(focus) == true else { return rejected("focus_changed") }
    }
    if let old = original {
      let x = request["x"] as? Int
      let y = request["y"] as? Int
      let targetOK: Bool
      if let x, let y {
        guard (0..<old.width).contains(x), (0..<old.height).contains(y) else {
          return rejected("invalid_target")
        }
        targetOK = sameTarget(old, image, x, y)
      } else {
        guard x == nil && y == nil else { return rejected("invalid_target") }
        targetOK = true
      }
      let matches =
        targetOK
        && (review || x == nil
          ? stableForKey(old, image, originalFocus?.caret, focus?.caret, s, &caretSamples)
          : sameLayout(old, image))
      if review && !matches && index + 1 < schedule.count
        && ProcessInfo.processInfo.systemUptime - start < 0.820
      {
        continue
      }
      data["stable"] = matches
      data["reason"] = matches ? "match" : (targetOK ? "frame_changed" : "target_changed")
    }
    return try commitObservation(
      image, scene: s, focus: focus, quality: FrameQuality.measure(image),
      jpeg: snapshotJPEG(image), attempts: attempts, metadata: data)
  }
  return rejected("sampling_exhausted")
}
func post(_ event: CGEvent?) {
  event?.setIntegerValueField(.eventSourceUserData, value: marker)
  event?.post(tap: .cghidEventTap)
}
@discardableResult
@MainActor func checkHit(_ point: CGPoint, in scene: Scene) throws -> AXUIElement? {
  try clearPanel(at: point)
  // A custom-rendered view may not expose AX hit testing. WindowServer can
  // still identify the frontmost window at that exact point, including overlays.
  guard let primary = NSScreen.screens.first else { throw Issue("无法定位显示器") }
  let cocoaPoint = CGPoint(x: point.x, y: primary.frame.maxY - point.y)
  func verifyWindow() throws {
    let number = NSWindow.windowNumber(at: cocoaPoint, belowWindowWithWindowNumber: 0)
    guard number == Int(scene.id), try Scene().token == scene.token else {
      throw Issue("目标被遮挡或窗口已切换")
    }
  }
  try verifyWindow()
  var item: AXUIElement?
  let result = AXUIElementCopyElementAtPosition(
    AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &item)
  switch result {
  case .success: break
  case .apiDisabled: throw Issue("请检查辅助功能权限")
  case .cannotComplete: throw Issue("目标应用未响应辅助功能查询")
  case .notImplemented, .noValue:
    try verifyWindow()
    return nil
  default: throw Issue("无法查询目标位置，辅助功能错误 \(result.rawValue)")
  }
  guard let element = item else { throw Issue("目标位置的辅助功能元素为空") }
  var owner: pid_t = 0
  let pidResult = AXUIElementGetPid(element, &owner)
  guard pidResult == .success else { throw Issue("无法验证目标应用，辅助功能错误 \(pidResult.rawValue)") }
  guard owner != getpid() else { throw Issue("请移开语音面板后重试") }
  guard owner == scene.pid else { throw Issue("目标位置属于其他进程，已暂停") }
  guard try Scene().token == scene.token else { throw Issue("窗口已变化，已暂停") }
  return element
}

// Only a direct, plain text field can receive a speculative single click.
// A selectable row or tab may also open a link or activate an app-specific
// command. Never try to promote a nested hit to an apparently safe parent.
private func plainSpeechField(role: String, subrole: String?, actions: [String]) -> Bool {
  role == kAXTextFieldRole && (subrole == nil || subrole == "")
    && actions.allSatisfy { $0 == kAXShowMenuAction }
}

@MainActor private func checkSpeechField(
  _ hit: AXUIElement?, at point: CGPoint, in scene: Scene
) throws {
  let deferred = Issue("speech_target_deferred")
  guard let hit, AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(),
    let primary = NSScreen.screens.first, scene.bounds.contains(point)
  else { throw deferred }
  let deadline = ProcessInfo.processInfo.systemUptime + 0.16
  let app = AXUIElementCreateApplication(scene.pid)
  func budget(_ element: AXUIElement) throws {
    let remaining = deadline - ProcessInfo.processInfo.systemUptime
    guard remaining > 0.001,
      AXUIElementSetMessagingTimeout(element, Float(min(remaining, 0.04))) == .success
    else { throw deferred }
  }
  func metadata(_ element: AXUIElement, _ key: String) throws -> CFTypeRef? {
    try budget(element)
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(element, key as CFString, &value) {
    case .success: return value
    case .noValue, .attributeUnsupported: return nil
    default: throw deferred
    }
  }
  func flag(_ key: String) throws -> Bool? {
    guard let value = try metadata(hit, key) else { return nil }
    guard CFGetTypeID(value) == CFBooleanGetTypeID(), let flag = value as? Bool else {
      throw deferred
    }
    return flag
  }
  guard let role = try metadata(hit, kAXRoleAttribute) as? String, role == kAXTextFieldRole else {
    throw deferred
  }
  let subrole = try metadata(hit, kAXSubroleAttribute)
  var names: CFArray?
  try budget(hit)
  guard subrole == nil || subrole is String,
    AXUIElementCopyActionNames(hit, &names) == .success, let actions = names as? [String],
    plainSpeechField(role: role, subrole: subrole as? String, actions: actions),
    try flag(kAXEnabledAttribute) == true, try flag("AXEditable") != false,
    try flag("AXProtectedContent") != true, try flag("AXHidden") != true,
    try flag("AXReadOnly") != true, try flag("AXMultiline") != true
  else { throw deferred }
  // Inspect writability only. Do not read the value, selection or any text.
  for key in [kAXValueAttribute, kAXFocusedAttribute] {
    var writable: DarwinBoolean = false
    try budget(hit)
    guard AXUIElementIsAttributeSettable(hit, key as CFString, &writable) == .success,
      writable.boolValue
    else { throw deferred }
  }
  guard let window = try metadata(hit, kAXWindowAttribute),
    CFGetTypeID(window) == AXUIElementGetTypeID(),
    let focused = try metadata(app, kAXFocusedWindowAttribute), CFEqual(window, focused)
  else { throw deferred }
  let owner = window as! AXUIElement
  var origin = CGPoint.zero, size = CGSize.zero
  var pid: pid_t = 0
  guard AXUIElementGetPid(owner, &pid) == .success, pid == scene.pid,
    let position = try metadata(owner, kAXPositionAttribute),
    let dimensions = try metadata(owner, kAXSizeAttribute),
    CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(dimensions) == AXValueGetTypeID(),
    AXValueGetValue(position as! AXValue, .cgPoint, &origin),
    AXValueGetValue(dimensions as! AXValue, .cgSize, &size),
    abs(origin.x - scene.bounds.minX) <= 1, abs(origin.y - scene.bounds.minY) <= 1,
    abs(size.width - scene.bounds.width) <= 1, abs(size.height - scene.bounds.height) <= 1
  else { throw deferred }
  var again: AXUIElement?
  try budget(app)
  let cocoa = CGPoint(x: point.x, y: primary.frame.maxY - point.y)
  guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &again) == .success,
    let again, CFEqual(hit, again),
    NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: 0) == Int(scene.id),
    try Scene().token == scene.token, ProcessInfo.processInfo.systemUptime <= deadline
  else { throw deferred }
}
// Speculative navigation has one permitted mutation: AXFocused = true.
// Never inspect a field's value, its selected text, or its label.
@MainActor private func focusSearch(in scene: Scene) throws -> Obj {
  let deadline = ProcessInfo.processInfo.systemUptime + 0.320
  var stepLimit = 0.025
  let limit = 320
  let app = AXUIElementCreateApplication(scene.pid)
  func budget(_ element: AXUIElement) throws {
    let remaining = deadline - ProcessInfo.processInfo.systemUptime
    guard remaining > 0.001 else { throw Issue("scan_timeout") }
    guard AXUIElementSetMessagingTimeout(element, Float(min(remaining, stepLimit))) == .success
    else { throw Issue("ax_unavailable") }
  }
  func metadata(_ e: AXUIElement, _ key: String) throws -> CFTypeRef? {
    try budget(e)
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(e, key as CFString, &value) {
    case .success: return value
    case .noValue: return nil
    case .attributeUnsupported where key != kAXFocusedUIElementAttribute: return nil
    default: throw Issue("ax_unavailable")
    }
  }
  func settable(_ e: AXUIElement, _ key: String) throws -> Bool {
    try budget(e)
    var allowed: DarwinBoolean = false
    switch AXUIElementIsAttributeSettable(e, key as CFString, &allowed) {
    case .success: return allowed.boolValue
    case .attributeUnsupported, .noValue: return false
    default: throw Issue("ax_unavailable")
    }
  }
  func isSearch(_ e: AXUIElement) throws -> Bool {
    guard let role = try metadata(e, kAXRoleAttribute) as? String else {
      throw Issue("unknown_role")
    }
    return try role == kAXSearchFieldSubrole
      || metadata(e, kAXSubroleAttribute) as? String == kAXSearchFieldSubrole
  }
  guard let root = try metadata(app, kAXFocusedWindowAttribute),
    CFGetTypeID(root) == AXUIElementGetTypeID()
  else { throw Issue("no_focused_window") }
  let window = root as! AXUIElement
  var queue = [window]
  var index = 0
  var candidate: AXUIElement?
  while index < queue.count {
    let element = queue[index]
    index += 1
    if try metadata(element, "AXHidden") as? Bool == true { continue }
    if try isSearch(element) {
      guard candidate == nil else { throw Issue("ambiguous_search") }
      candidate = element
    }
    // Limit the AX response itself. An incomplete traversal cannot prove uniqueness.
    for key in [kAXVisibleChildrenAttribute, kAXChildrenAttribute] {
      try budget(element)
      var count = 0
      let status = AXUIElementGetAttributeValueCount(element, key as CFString, &count)
      if status == .attributeUnsupported || status == .noValue { continue }
      guard status == .success, count >= 0 else { throw Issue("incomplete_tree") }
      guard count <= limit - queue.count else { throw Issue("scan_limit") }
      if count == 0 { break }
      try budget(element)
      var values: CFArray?
      guard AXUIElementCopyAttributeValues(element, key as CFString, 0, count, &values) == .success,
        let children = values as? [AXUIElement], children.count == count
      else { throw Issue("incomplete_tree") }
      queue.append(contentsOf: children)
      break
    }
  }
  guard let field = candidate else { throw Issue("no_search") }
  var owner: pid_t = 0
  guard AXUIElementGetPid(field, &owner) == .success, owner == scene.pid,
    let parent = try metadata(field, kAXWindowAttribute), CFEqual(parent, window),
    try metadata(field, kAXEnabledAttribute) as? Bool == true,
    try metadata(field, "AXEditable") as? Bool != false,
    try settable(field, kAXValueAttribute)
  else { throw Issue("search_not_editable") }
  var origin = CGPoint.zero
  var size = CGSize.zero
  guard let position = try metadata(field, kAXPositionAttribute),
    let dimensions = try metadata(field, kAXSizeAttribute),
    CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(dimensions) == AXValueGetTypeID(),
    AXValueGetValue(position as! AXValue, .cgPoint, &origin),
    AXValueGetValue(dimensions as! AXValue, .cgSize, &size),
    size.width > 0, size.height > 0, let primary = NSScreen.screens.first
  else { throw Issue("search_geometry_unknown") }
  let center = CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
  let screenPoint = CGPoint(x: center.x, y: primary.frame.maxY - center.y)
  var hit: AXUIElement?
  try budget(app)
  guard scene.bounds.contains(center),
    NSWindow.windowNumber(at: screenPoint, belowWindowWithWindowNumber: 0) == Int(scene.id),
    AXUIElementCopyElementAtPosition(app, Float(center.x), Float(center.y), &hit) == .success
  else { throw Issue("search_not_visible") }
  // A native field may expose its editor or another child at the hit point.
  for _ in 0..<3 {
    guard let child = hit, !CFEqual(child, field) else { break }
    guard let parent = try metadata(child, kAXParentAttribute),
      CFGetTypeID(parent) == AXUIElementGetTypeID()
    else { throw Issue("search_not_visible") }
    hit = (parent as! AXUIElement)
  }
  guard let hit, CFEqual(hit, field) else { throw Issue("search_not_visible") }

  // A shortcut may have focused the search field's own editor. Verify its
  // identity directly; an empty field need not expose a selection to be focused.
  func searchFocused(_ current: CFTypeRef?) throws -> Bool {
    guard let current, CFGetTypeID(current) == AXUIElementGetTypeID() else { return false }
    if CFEqual(current, field) { return true }
    let editor = current as! AXUIElement
    guard let role = try metadata(editor, kAXRoleAttribute) as? String,
      [kAXTextFieldRole, kAXTextAreaRole].contains(role),
      let parent = try metadata(editor, kAXParentAttribute), CFEqual(parent, field)
    else { return false }
    return true
  }
  func checkLeaving(_ current: CFTypeRef) throws {
    guard CFGetTypeID(current) == AXUIElementGetTypeID() else { throw Issue("unknown_focus") }
    let editor = current as! AXUIElement
    guard let role = try metadata(editor, kAXRoleAttribute) as? String else {
      throw Issue("unknown_focus")
    }
    let subrole = try metadata(editor, kAXSubroleAttribute)
    let restricted = [
      kAXSecureTextFieldSubrole, "AXPasswordField", kAXSearchFieldSubrole, kAXComboBoxRole,
    ]
    guard !restricted.contains(role), !restricted.contains(subrole as? String ?? ""),
      try metadata(editor, "AXProtectedContent") as? Bool != true
    else { throw Issue("another_editor") }
    if role == kAXTextFieldRole || role == kAXTextAreaRole {
      // Unknown subroles and missing length/range metadata are not proof of an empty draft.
      var range = CFRange()
      guard subrole == nil || subrole as? String == "",
        try metadata(editor, kAXNumberOfCharactersAttribute) as? Int == 0,
        let value = try metadata(editor, kAXSelectedTextRangeAttribute),
        CFGetTypeID(value) == AXValueGetTypeID(),
        AXValueGetValue(value as! AXValue, .cfRange, &range),
        range.location == 0, range.length == 0
      else { throw Issue("another_editor") }
    } else {
      guard try metadata(editor, "AXEditable") as? Bool != true,
        try !settable(editor, kAXSelectedTextRangeAttribute)
      else { throw Issue("another_editor") }
    }
  }
  stepLimit = 0.120
  let current = try metadata(app, kAXFocusedUIElementAttribute)
  let already = try searchFocused(current)
  if !already {
    if let length = try metadata(field, kAXNumberOfCharactersAttribute) as? Int, length != 0 {
      throw Issue("search_not_empty")
    }
    guard try settable(field, kAXFocusedAttribute), try isSearch(field),
      let focusedWindow = try metadata(app, kAXFocusedWindowAttribute),
      CFEqual(focusedWindow, window)
    else { throw Issue("focus_unavailable") }
    if let current { try checkLeaving(current) }
    switch (current, try metadata(app, kAXFocusedUIElementAttribute)) {
    case (nil, nil): break
    case (let before?, let after?) where CFEqual(before, after): break
    default: throw Issue("focus_changed")
    }
    guard try Scene().token == scene.token else { throw Issue("window_changed") }
    try budget(field)
    // A timed-out AX write may already have reached the app. Do not repeat
    // the mutation. A bounded readback must prove the resulting focus.
    let result = AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    guard result == .success || result == .cannotComplete || result == .failure else {
      throw Issue("focus_failed")
    }
  }
  guard let focused = try metadata(app, kAXFocusedUIElementAttribute), try searchFocused(focused),
    try metadata(focused as! AXUIElement, kAXFocusedAttribute) as? Bool == true,
    let focusedWindow = try metadata(app, kAXFocusedWindowAttribute), CFEqual(focusedWindow, window),
    try Scene().token == scene.token
  else { throw Issue("focus_unverified") }
  return ["focused": true, "alreadyFocused": already]
}

@MainActor func execute(_ req: Obj) throws -> Obj {
  let op = req["op"] as? String
  let speechClick = (op == "click" || op == "double") && req["duringSpeech"] as? Bool == true
  let pid: pid_t
  do {
    guard AXIsProcessTrusted() else { throw Issue("需要辅助功能权限") }
    pid = try foreground().processIdentifier
    guard Int(pid) == req["pid"] as? Int else { throw Issue("焦点已变化，已暂停") }
    if let token = req["token"] as? String {
      let scene = try Scene()
      guard scene.token == token, scene.pid == pid else { throw Issue("窗口已变化，已暂停") }
      if op == "focusSearch" { return try focusSearch(in: scene) }
    } else if op == "focusSearch" {
      throw Issue("missing_token")
    }
  } catch where speechClick {
    throw Issue("speech_target_deferred")
  } catch where op == "focusSearch" {
    return ["focused": false, "reason": (error as? Issue)?.reason ?? "ax_unavailable"]
  }
  switch op {
  case "label":
    guard let text = req["text"] as? String, !text.isEmpty else { throw Issue("缺少文字") }
    return ["pressed": try pressLabel(text, pid)]
  case "click", "double":
    guard let (s, w, h) = observed, req["token"] as? String == s.token, let x = req["x"] as? Int,
      let y = req["y"] as? Int, (0..<w).contains(x), (0..<h).contains(y)
    else { throw Issue(speechClick ? "speech_target_deferred" : "坐标失效") }
    let pt = CGPoint(
      x: s.bounds.minX + CGFloat(x) * s.bounds.width / CGFloat(w),
      y: s.bounds.minY + CGFloat(y) * s.bounds.height / CGFloat(h))
    do {
      if speechClick && op != "click" { throw Issue("speech_target_deferred") }
      let hit = try checkHit(pt, in: s)
      if speechClick { try checkSpeechField(hit, at: pt, in: s) }
    } catch where speechClick {
      throw Issue("speech_target_deferred")
    }
    post(
      CGEvent(
        mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))
    for n in 1...(op == "double" ? 2 : 1) {
      for type: CGEventType in [.leftMouseDown, .leftMouseUp] {
        let e = CGEvent(
          mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: .left)
        e?.setIntegerValueField(.mouseEventClickState, value: Int64(n))
        post(e)
      }
    }
  case "scroll":
    guard let dy = req["dy"] as? Int, (-1200...1200).contains(dy) else { throw Issue("无效滚动") }
    let scene = try Scene()
    let pt = CGPoint(x: scene.bounds.midX, y: scene.bounds.midY)
    try checkHit(pt, in: scene)
    post(
      CGEvent(
        mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))
    post(
      CGEvent(
        scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: Int32(-dy), wheel2: 0,
        wheel3: 0))
  case "type":
    guard let text = req["text"] as? String, !text.isEmpty, text.utf16.count <= 600 else {
      throw Issue("输入长度无效")
    }
    let app = AXUIElementCreateApplication(pid)
    if let edit = ax(app, kAXFocusedUIElementAttribute),
      ax(edit as! AXUIElement, kAXSubroleAttribute) as? String == "AXSecureTextField"
    {
      throw Issue("不会输入密码")
    }
    var chunk = [UInt16]()
    func flush() {
      if chunk.isEmpty { return }
      for down in [true, false] {
        let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
        e?.flags = []
        e?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        post(e)
      }
      chunk.removeAll()
    }
    for scalar in text.unicodeScalars {
      if chunk.count + scalar.utf16.count > 18 { flush() }
      chunk.append(contentsOf: scalar.utf16)
    }
    flush()
  case "key":
    let codes: [String: CGKeyCode] = [
      "enter": 36, "tab": 48, "esc": 53, "space": 49, "backspace": 51, "up": 126, "down": 125,
      "left": 123, "right": 124, "cmd+a": 0, "cmd+l": 37, "cmd+n": 45, "cmd+t": 17, "cmd+f": 3,
      "cmd+z": 6, "cmd+c": 8, "cmd+v": 9,
    ]
    guard let k = req["key"] as? String, let code = codes[k] else { throw Issue("按键未支持") }
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
      e?.flags = k.hasPrefix("cmd+") ? .maskCommand : []
      post(e)
    }
  default: throw Issue("未知动作")
  }
  return ["ok": true]
}
