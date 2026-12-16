import Darwin
import Foundation

@main
struct ControlStreamTest {
  static func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("ControlStreamTest \(message)\n".utf8))
    exit(1)
  }

  static func main() throws {
    var fds: [Int32] = [-1, -1]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0 else { fail("socketpair failed") }
    let reader = FileHandle(fileDescriptor: fds[0], closeOnDealloc: true)
    let writer = FileHandle(fileDescriptor: fds[1], closeOnDealloc: true)
    let short = Data(#"{"op":"permissions","id":1}"#.utf8)
    let batch = Data(#"{"op":"status"}"#.utf8)
    let another = Data(#"{"op":"mute"}"#.utf8)
    let text = Data(#"{"text":"正在聆听"}"#.utf8)
    let large = Data(("{\"text\":\"" + String(repeating: "x", count: 70000) + "\"}").utf8)
    let expected = [short, batch, another, text, large]
    let received = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      var index = 0
      receiveControlMessages(from: reader) { data in
        guard index < expected.count, data == expected[index] else {
          fail("unexpected frame \(index)")
        }
        index += 1
        received.signal()
      }
      guard index == expected.count else { fail("missing frames at EOF") }
      finished.signal()
    }

    // Bound even a blocked write if the reader stalls with a full socket.
    DispatchQueue.global().asyncAfter(deadline: .now() + 10) { fail("timed out") }
    let newline = Data([10])
    try writer.write(contentsOf: short + newline)
    guard received.wait(timeout: .now() + 2) == .success else {
      fail("short request stalled on an open connection")
    }
    // Split the first Chinese character after its first UTF-8 byte.
    let split = #"{"text":""#.utf8.count + 1
    try writer.write(contentsOf: batch + newline + another + newline + text.prefix(split))
    received.wait()
    received.wait()
    try writer.write(contentsOf: text.dropFirst(split) + newline)
    try writer.write(contentsOf: large + newline)
    received.wait()
    received.wait()
    try writer.write(contentsOf: Data("{\"unfinished\":".utf8))
    try writer.close()
    finished.wait()
    print("ControlStreamTest passed")
  }
}
