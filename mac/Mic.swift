import AVFoundation
import Darwin
import Foundation

/// The supplied audio channel stays open across sessions. The command-line
/// harness inherits fd 3, while the application owns a dedicated socket.
final class Mic {
  private let output: FileHandle
  init(output: FileHandle = FileHandle(fileDescriptor: 3, closeOnDealloc: false)) {
    self.output = output
  }
  private var muted = false
  var onLevel: ((SIMD3<Double>) -> Void)?
  func setMuted(_ value: Bool) {
    dispatchPrecondition(condition: .onQueue(.main))
    muted = value
    stream?.setMuted(value)
  }

  private var engine: AVAudioEngine?
  private var stream: MicStream?
  private var observer: NSObjectProtocol?
  private var generation = 0
  private var pending: ((String?) -> Void)?
  private var routeRestarts: [TimeInterval] = []

  /// Set by hosts that want to surface a later disconnect to the user.
  var onFailure: ((String) -> Void)?

  func start(_ completion: @escaping (String?) -> Void) {
    dispatchPrecondition(condition: .onQueue(.main))
    if engine?.isRunning == true {
      completion(nil)
      return
    }
    stop()
    let id = generation
    pending = completion
    routeRestarts.removeAll()
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      open(id)
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .audio) { [weak self] authorized in
        DispatchQueue.main.async {
          guard let self, self.generation == id else { return }
          if authorized { self.open(id) } else { self.fail("请在系统设置的隐私与安全性中允许麦克风访问") }
        }
      }
    default:
      fail("请在系统设置的隐私与安全性中允许麦克风访问")
    }
  }

  func stop() {
    dispatchPrecondition(condition: .onQueue(.main))
    generation &+= 1
    closeEngine()
    let reply = pending
    pending = nil
    reply?("已取消麦克风启动")
  }

  private func fail(_ message: String) {
    let reply = pending ?? onFailure
    pending = nil
    stop()
    reply?(message)
  }

  private func closeEngine() {
    if let observer { NotificationCenter.default.removeObserver(observer) }
    observer = nil
    stream?.cancel()
    stream = nil
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
  }

  deinit { closeEngine() }

  private func open(_ id: Int) {
    guard id == generation else { return }
    guard fcntl(output.fileDescriptor, F_GETFL) >= 0 else {
      fail("麦克风输出通道不可用")
      return
    }
    _ = fcntl(output.fileDescriptor, F_SETNOSIGPIPE, 1)
    let device = AVAudioEngine()
    let input = device.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0,
      let output = MicStream(
        from: format, pipe: self.output,
        failure: { [weak self] in
          guard let self, self.generation == id else { return }
          self.fail("麦克风音频转换或传输失败")
        })
    else {
      fail("没有可用的麦克风或音频格式不受支持")
      return
    }
    output.setMuted(muted)
    output.onLevel = { [weak self] level in
      guard let self, self.generation == id, !self.muted else { return }
      self.onLevel?(level)
    }
    stream = output
    engine = device
    let frames = AVAudioFrameCount(max(1, format.sampleRate * 0.020))
    input.installTap(onBus: 0, bufferSize: frames, format: format) { buffer, _ in
      output.consume(buffer)
    }
    do {
      device.prepare()
      try device.start()
    } catch {
      fail("无法启动麦克风，请检查输入设备与系统权限")
      return
    }
    observer = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: device, queue: .main
    ) { [weak self] _ in
      guard let self, self.generation == id else { return }
      // Limit a route-change loop, not the number of headset switches in a long call.
      let now = ProcessInfo.processInfo.systemUptime
      self.routeRestarts.removeAll { now - $0 > 5 }
      self.routeRestarts.append(now)
      guard self.routeRestarts.count <= 3 else {
        self.fail("输入设备反复变化，请重新启动麦克风")
        return
      }
      self.generation &+= 1
      let next = self.generation
      self.closeEngine()
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
        self?.open(next)
      }
    }
    let reply = pending
    pending = nil
    reply?(nil)
  }
}

/// Convert each tap buffer exactly once. Never wait on the host pipe in the audio callback.
final class MicStream {
  private let converter: AVAudioConverter
  private let format: AVAudioFormat
  private let pipe: FileHandle
  private let queue = DispatchQueue(label: "terra.mic.write", qos: .userInitiated)
  private let slots = DispatchSemaphore(value: 6)
  // Filter the converted 16 kHz mono stream on the writer queue, never on the audio tap.
  private var meter = VoiceBands()
  private let lock = NSLock()
  private var cancelled = false
  private var muted = false
  private var muteRevision = 0
  var onLevel: ((SIMD3<Double>) -> Void)?

  func setMuted(_ value: Bool) {
    lock.lock()
    if muted != value { muteRevision &+= 1 }
    muted = value
    lock.unlock()
  }

  private var gate: (muted: Bool, revision: Int) {
    lock.lock()
    defer { lock.unlock() }
    return (muted, muteRevision)
  }
  private let failure: () -> Void

  init?(from input: AVAudioFormat, pipe: FileHandle, failure: @escaping () -> Void) {
    guard
      let mono = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: 16000,
        channels: 1, interleaved: true),
      let converter = AVAudioConverter(from: input, to: mono)
    else { return nil }
    converter.sampleRateConverterQuality = AVAudioQuality.medium.rawValue
    converter.primeMethod = .none
    self.pipe = pipe
    self.converter = converter
    self.format = mono
    self.failure = failure
  }

  func cancel() {
    lock.lock()
    cancelled = true
    lock.unlock()
  }

  private var active: Bool {
    lock.lock()
    defer { lock.unlock() }
    return !cancelled
  }

  private func failed() {
    guard active else { return }
    cancel()
    DispatchQueue.main.async(execute: failure)
  }

  func consume(_ input: AVAudioPCMBuffer) {
    guard active, input.frameLength > 0 else { return }
    let initial = gate
    // Keep the PCM clock running. Do not feed muted samples into the resampler.
    if initial.muted {
      for channel in UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList) {
        if let bytes = channel.mData { memset(bytes, 0, Int(channel.mDataByteSize)) }
      }
    }
    let count = ceil(Double(input.frameLength) * 16000 / input.format.sampleRate)
    guard
      let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count) + 32)
    else {
      failed()
      return
    }
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: pcm, error: &error) { _, state in
      if supplied {
        state.pointee = .noDataNow
        return nil
      }
      supplied = true
      state.pointee = .haveData
      return input
    }
    guard status != .error, error == nil else {
      failed()
      return
    }
    guard pcm.frameLength > 0, let samples = pcm.int16ChannelData?[0] else { return }
    guard slots.wait(timeout: .now()) == .success else {
      failed()
      return
    }
    // macOS runs on little-endian processors. This copies only valid samples, no WAV header.
    let data = Data(bytes: samples, count: Int(pcm.frameLength) * 2)
    queue.async { [self] in
      defer { slots.signal() }
      guard active else { return }
      let current = gate
      if initial.muted || current.muted || initial.revision != current.revision {
        meter = VoiceBands()
        do { try pipe.write(contentsOf: Data(count: data.count)) } catch { failed() }
        return
      }
      if let onLevel {
        let bands = meter.measure(data)
        DispatchQueue.main.async { onLevel(bands) }
      }
      do { try pipe.write(contentsOf: data) } catch { failed() }
    }
  }
}

// Three overlapping voice bands. Keep filter history across variable-length PCM packets.
struct VoiceBands {
  private struct LowPass {
    let b, a1, a2: Double
    var z1 = 0.0, z2 = 0.0
    init(_ hz: Double) {
      let k = tan(.pi * hz / 16000)
      let norm = 1 / (1 + sqrt(2.0) * k + k*k)
      b = k*k * norm
      a1 = 2 * (k*k - 1) * norm
      a2 = (1 - sqrt(2.0) * k + k*k) * norm
    }
    mutating func sample(_ x: Double) -> Double {
      let y = b*x + z1
      z1 = 2*b*x + z2 - a1*y
      z2 = b*x - a2*y
      return y
    }
  }
  private var low = LowPass(340), mid = LowPass(1800)
  private var previous = 0.0, dcFree = 0.0
  mutating func measure(_ data: Data) -> SIMD3<Double> {
    data.withUnsafeBytes { bytes in
      let samples = bytes.bindMemory(to: Int16.self)
      guard !samples.isEmpty else { return .zero }
      var power = SIMD3<Double>.zero
      for value in samples {
        let x = Double(value) / 32768
        dcFree = x - previous + 0.975 * dcFree
        previous = x
        let bass = low.sample(dcFree)
        let body = mid.sample(dcFree - bass)
        let bands = SIMD3(bass, body, dcFree - bass - body)
        power += bands * bands
      }
      return (power / Double(samples.count)).squareRoot()
    }
  }
}
