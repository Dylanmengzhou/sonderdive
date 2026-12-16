import AVFoundation
import Darwin
import Foundation

enum MicSetupError: String, Error {
  case processingUnavailable, format, start
}

/// Try the system echo canceller first on each new route. If the device
/// rejects it, retry once with a fresh, input-only engine.
enum MicProcessing: Equatable {
  case voiceProcessing
  case standard(MicSetupError)

  static func start<T>(_ open: (Bool) throws -> T) throws -> (T, Self) {
    do {
      return (try open(true), .voiceProcessing)
    } catch let reason as MicSetupError {
      return (try open(false), .standard(reason))
    }
  }

  var event: [String: Any] {
    switch self {
    case .voiceProcessing:
      return ["event": "mic_processing", "voiceProcessing": true]
    case .standard(let reason):
      return ["event": "mic_processing", "voiceProcessing": false, "fallback": reason.rawValue]
    }
  }
}

/// The supplied audio channel stays open across sessions. The command-line
/// harness inherits fd 3, while the application owns a dedicated socket.
final class Mic {
  private let output: FileHandle
  init(output: FileHandle = FileHandle(fileDescriptor: 3, closeOnDealloc: false)) {
    self.output = output
  }
  private var engine: AVAudioEngine?
  private var stream: MicStream?
  private var observer: NSObjectProtocol?
  private var generation = 0
  private var pending: ((String?) -> Void)?
  private var routeRestarts: [TimeInterval] = []

  /// Set by hosts that want to surface a later disconnect to the user.
  var onFailure: ((String) -> Void)?
  var onProcessing: ((MicProcessing) -> Void)?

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
    let mode: MicProcessing
    let device: AVAudioEngine
    do {
      ((device, stream), mode) = try MicProcessing.start { processing in
        try self.makeInput(processing: processing, id: id)
      }
    } catch MicSetupError.format {
      fail("没有可用的麦克风或音频格式不受支持")
      return
    } catch {
      fail("无法启动麦克风，请检查输入设备与系统权限")
      return
    }
    engine = device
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
    onProcessing?(mode)
    let reply = pending
    pending = nil
    reply?(nil)
  }

  private func makeInput(processing: Bool, id: Int) throws -> (AVAudioEngine, MicStream) {
    let device = AVAudioEngine()
    let input = device.inputNode
    if processing {
      // Configure both I/O nodes while stopped. The route's format can change
      // when voice processing is enabled, so only build the tap afterwards.
      do { try input.setVoiceProcessingEnabled(true) } catch {
        throw MicSetupError.processingUnavailable
      }
      guard input.isVoiceProcessingEnabled, !input.isVoiceProcessingBypassed else {
        throw MicSetupError.processingUnavailable
      }
      if #available(macOS 14, *) {
        input.voiceProcessingOtherAudioDuckingConfiguration = .init(
          enableAdvancedDucking: true, duckingLevel: .min)
      }
    }
    let hardware = input.inputFormat(forBus: 0)
    let format = input.outputFormat(forBus: 0)
    guard hardware.sampleRate > 0, hardware.channelCount > 0,
      format.sampleRate > 0, format.channelCount > 0,
      let output = MicStream(
        from: format, pipe: self.output,
        failure: { [weak self, weak device] in
          guard let self, let device, self.engine === device, self.generation == id else { return }
          self.fail("麦克风音频转换或传输失败")
        })
    else { throw MicSetupError.format }

    let frames = AVAudioFrameCount(max(1, format.sampleRate * 0.020))
    input.installTap(onBus: 0, bufferSize: frames, format: format) { buffer, _ in
      output.consume(buffer)
    }
    do {
      device.prepare()
      try device.start()
      if processing && (!input.isVoiceProcessingEnabled || input.isVoiceProcessingBypassed) {
        throw MicSetupError.processingUnavailable
      }
      return (device, output)
    } catch {
      output.cancel()
      input.removeTap(onBus: 0)
      device.stop()
      throw (error as? MicSetupError) ?? .start
    }
  }
}

/// Convert each tap buffer exactly once. Never wait on the host pipe in the audio callback.
final class MicStream {
  private let converter: AVAudioConverter
  private let format: AVAudioFormat
  private let pipe: FileHandle
  private let queue = DispatchQueue(label: "terra.mic.write", qos: .userInitiated)
  private let slots = DispatchSemaphore(value: 6)
  private let lock = NSLock()
  private var cancelled = false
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
      do { try pipe.write(contentsOf: data) } catch { failed() }
    }
  }
}
