import AVFoundation
import Darwin
import Foundation

// Hardware-free: exercise the tap's converter and asynchronous writer only.
@main
enum MicStreamTest {
  private static let blocks = 10
  private static let samplesPerBlock = 320  // 20 ms at 16 kHz

  private static func signal(_ format: AVAudioFormat, offset: Int, count: Int) -> AVAudioPCMBuffer {
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count))!
    buffer.frameLength = AVAudioFrameCount(count)
    for i in 0..<count {
      let phase = 2 * Double.pi * Double(offset + i) / format.sampleRate
      let sample = Float(0.5 * sin(437.5 * phase) + 0.15 * sin(975 * phase))
      for channel in 0..<Int(format.channelCount) {
        buffer.floatChannelData![channel][i] = sample
      }
    }
    return buffer
  }

  @MainActor
  private static func capture(_ rate: Int, channels: AVAudioChannelCount, split: Bool, muted: Bool = false) async throws
    -> [Int16]
  {
    let source = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: channels)!
    let pipe = Pipe()
    var failed = false
    var stream = MicStream(from: source, pipe: pipe.fileHandleForWriting) { failed = true }
    precondition(stream != nil)
    var readings = [SIMD3<Double>]()
    stream?.onLevel = { readings.append($0) }
    stream?.setMuted(muted)
    let frames = rate / 50
    let sizes = split ? [1, 17, 127, frames - 145] : [frames]
    var offset = 0
    var bytes = Data()
    var reader = pollfd(
      fd: pipe.fileHandleForReading.fileDescriptor, events: Int16(POLLIN), revents: 0)
    for block in 1...blocks {
      for count in sizes {
        stream!.consume(signal(source, offset: offset, count: count))
        offset += count
      }
      // Pace each group by actual writer progress, not a sleep or a hot loop
      // that could exhaust the tap's bounded queue on a busy test runner.
      let expected = block * samplesPerBlock * 2
      while bytes.count < expected {
        let ready = poll(&reader, 1, 1500)
        precondition(
          ready == 1 && reader.revents & Int16(POLLIN) != 0,
          "Missing PCM from \(rate) Hz block \(block)")
        bytes.append(pipe.fileHandleForReading.availableData)
      }
      precondition(bytes.count == expected && !failed)
    }
    stream!.cancel()
    stream!.consume(signal(source, offset: offset, count: frames))
    // A queued write holds the stream until it finishes. Wait for those
    // references to disappear before checking for unexpected trailing PCM.
    let released = { [weak stream] in stream == nil }
    stream = nil
    for _ in 0..<200 where !released() { try await Task.sleep(for: .milliseconds(5)) }
    await Task.yield()
    precondition(released() && !failed)
    precondition(muted ? readings.isEmpty : readings.contains { $0.max() > 0.1 })
    try pipe.fileHandleForWriting.close()
    let trailing = try pipe.fileHandleForReading.readToEnd()
    precondition(trailing?.isEmpty != false, "Got PCM after cancelling the stream")
    let pcm = bytes.withUnsafeBytes { data in
      stride(from: 0, to: bytes.count, by: 2).map {
        Int16(littleEndian: data.loadUnaligned(fromByteOffset: $0, as: Int16.self))
      }
    }
    return pcm
  }

  private static func amplitude(_ pcm: [Int16], _ hz: Double) -> Double {
    // Avoid the startup transient. The 160 ms middle section spans exactly
    // 70 and 156 cycles of the two tones, independently of converter delay.
    let samples = pcm.dropFirst(samplesPerBlock).prefix(samplesPerBlock * 8)
    var sine = 0.0
    var cosine = 0.0
    for (i, sample) in samples.enumerated() {
      let phase = 2 * Double.pi * hz * Double(i) / 16000
      sine += sin(phase) * Double(sample)
      cosine += cos(phase) * Double(sample)
    }
    return 2 * hypot(sine, cosine) / (Double(samples.count) * 32768)
  }

  @MainActor static func main() async throws {
    for (band, hz) in [100.0, 800.0, 4100.0].enumerated() {
      var meter = VoiceBands()
      let sine = (0..<1600).map { Int16(600 * sin(2 * .pi * hz * Double($0) / 16000)) }
      let levels = meter.measure(sine.withUnsafeBytes { Data($0) })
      precondition(levels[band] == levels.max() && levels[band] > 0.01, "Unexpected response: \(levels)")
    }
    for (rate, channels) in [(48000, 1), (48000, 2), (44100, 1), (44100, 2), (16000, 1)] {
      let regular = try await capture(rate, channels: AVAudioChannelCount(channels), split: false)
      let short = try await capture(rate, channels: AVAudioChannelCount(channels), split: true)
      precondition(regular.count == blocks * samplesPerBlock && short.count == regular.count)
      precondition(
        zip(regular, short).allSatisfy { abs(Int($0) - Int($1)) <= 2 },
        "Chunking changed the audio at \(rate) Hz")
      precondition(abs(amplitude(regular, 437.5) - 0.5) < 0.01)
      precondition(abs(amplitude(regular, 975) - 0.15) < 0.01)
    }
    let silence = try await capture(48000, channels: 2, split: true, muted: true)
    precondition(silence.count == blocks * samplesPerBlock && silence.allSatisfy { $0 == 0 })
    print("MicStreamTest passed")
  }
}
