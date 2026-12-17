import Foundation

struct SettingsCommand: Decodable {
  enum Operation: String, Decodable { case load, save, remove, speech }
  let op: Operation
  let entry: ModelEntry?
  let id: UUID?
  let replacement: String?
  let activate: Bool?
  let forget: Bool?
  let cloud: Bool?

  static func perform(_ data: Data, in store: ModelSettings) throws -> Data {
    let request = try JSONDecoder().decode(Self.self, from: data)
    let library: ModelLibrary
    switch request.op {
    case .load:
      library = try store.library()
    case .save:
      guard let entry = request.entry, let activate = request.activate else {
        throw ModelProblem("模型设置不完整。")
      }
      library = try store.save(entry, replacement: request.replacement ?? "", activate: activate,
        forget: request.forget ?? false)
    case .remove:
      guard let id = request.id else { throw ModelProblem("请选择要删除的模型。") }
      library = try store.remove(id)
    case .speech:
      guard let cloud = request.cloud else { throw ModelProblem("请选择语音识别方式。") }
      library = try store.saveSpeech(cloud: cloud, replacement: request.replacement ?? "",
        forget: request.forget ?? false)
    }
    return try JSONEncoder().encode(library)
  }
}
