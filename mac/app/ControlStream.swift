import Darwin
import Foundation

/// Read one available chunk, not one full buffer. On a Darwin socket
/// FileHandle.read(upToCount:) can wait for the entire requested byte count
/// or EOF, even when a complete JSON line is already waiting for a reply.
func receiveControlMessages(from channel: FileHandle, onMessage: (Data) -> Void) {
  var buffer = [UInt8](repeating: 0, count: 64 * 1024)
  var pending = Data()
  while true {
    let count = buffer.withUnsafeMutableBytes { bytes in
      Darwin.read(channel.fileDescriptor, bytes.baseAddress, bytes.count)
    }
    if count < 0 && errno == EINTR { continue }
    guard count > 0 else { return }

    // Split on the wire delimiter before decoding UTF-8. Messages may span
    // several reads and one read can contain multiple complete messages.
    var start = 0
    for end in 0..<count where buffer[end] == 0x0A {
      pending.append(contentsOf: buffer[start..<end])
      onMessage(pending)
      pending.removeAll(keepingCapacity: true)
      start = end + 1
    }
    pending.append(contentsOf: buffer[start..<count])
  }
}
