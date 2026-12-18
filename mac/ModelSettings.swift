import CryptoKit
import Foundation
import Security

// Protocols describe the wire format. The user supplies the model, address,
// capabilities and effort codes independently, including for local servers.
enum ModelAPI: String, Codable, CaseIterable {
  case chat, openai, anthropic, deepseek

  var title: String {
    switch self {
    case .chat: return "Chat Completions · 兼容接口"
    case .openai: return "OpenAI Responses"
    case .anthropic: return "Anthropic Messages"
    case .deepseek: return "DeepSeek Chat"
    }
  }
  var exampleURL: String {
    switch self {
    case .chat: return "http://localhost:11434/v1"
    case .openai: return "https://api.openai.com/v1"
    case .anthropic: return "https://api.anthropic.com/v1"
    case .deepseek: return "https://api.deepseek.com"
    }
  }
  var suffix: String {
    switch self {
    case .chat, .deepseek: return "/chat/completions"
    case .openai: return "/responses"
    case .anthropic: return "/messages"
    }
  }
  var parameter: String {
    switch self {
    case .chat, .deepseek: return "reasoning_effort"
    case .openai: return "reasoning.effort"
    case .anthropic: return "output_config.effort"
    }
  }
}

struct ModelProblem: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

extension String {
  fileprivate var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

struct ReasoningLevel: Identifiable, Codable, Equatable {
  var id = UUID()
  var label = ""
  var value = ""
}

struct ModelEntry: Identifiable, Codable, Equatable {
  var id = UUID()
  var name = ""
  var model = ""
  var api = ModelAPI.chat
  var baseURL = ""
  var usesOCR = false
  var levels: [ReasoningLevel] = []
  var selectedLevel: UUID?
  fileprivate(set) var hasKey = false

  var title: String { name.trimmed.isEmpty ? model.trimmed : name.trimmed }
  var effort: ReasoningLevel? { levels.first { $0.id == selectedLevel } }
  var local: Bool {
    let host = URLComponents(string: baseURL.trimmed)?.host?.lowercased() ?? ""
    return ["127.0.0.1", "localhost", "[::1]", "::1"].contains(host)
  }
  var endpoint: String {
    var url = baseURL.trimmed
    while url.hasSuffix("/") { url.removeLast() }
    guard !url.isEmpty else { return "" }
    return url.hasSuffix(api.suffix) ? url : url + api.suffix
  }
  // A stored key can never follow a pasted URL or a protocol change. Do not
  // use the model name as a key identifier: model names need not be unique.
  var account: String {
    let digest = SHA256.hash(data: Data((api.rawValue + "\n" + endpoint).utf8))
    return id.uuidString + "." + digest.map { String(format: "%02x", $0) }.joined()
  }
  mutating func removeLevel(_ id: UUID) {
    levels.removeAll { $0.id == id }
    if selectedLevel == id { selectedLevel = nil }
  }
  func checked() throws -> Self {
    var copy = self
    copy.name = name.trimmed
    copy.model = model.trimmed
    copy.baseURL = baseURL.trimmed
    guard (1...256).contains(copy.model.utf8.count),
      !copy.model.hasPrefix("sk-"), !copy.model.contains("://"),
      copy.model.unicodeScalars.allSatisfy({
        CharacterSet.alphanumerics.contains($0) || ".-_/+:@".unicodeScalars.contains($0)
      })
    else { throw ModelProblem("请填写服务端使用的模型 ID。") }
    guard copy.name.count <= 80, !copy.name.hasPrefix("sk-"), !copy.name.contains("\n")
    else { throw ModelProblem("请检查显示名称。") }
    let url = copy.baseURL
    guard url.utf8.count <= 2048, !url.contains("\\"), !url.contains(where: { $0.isWhitespace }),
      let parts = URLComponents(string: url), let host = parts.host, !host.isEmpty,
      parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
      parts.url != nil, parts.port.map({ (1...65535).contains($0) }) ?? true,
      parts.scheme?.lowercased() == "https" || (copy.local && parts.scheme?.lowercased() == "http")
    else { throw ModelProblem("请输入 HTTPS 接口地址，不含账号和查询参数。本机服务可用 HTTP。") }
    var path = parts.path
    while path.hasSuffix("/") { path.removeLast() }
    if !path.hasSuffix(api.suffix)
      && ModelAPI.allCases.contains(where: { path.hasSuffix($0.suffix) })
    {
      throw ModelProblem("接口路径与协议不匹配，请检查接口地址。")
    }
    var values = Set<String>()
    for i in copy.levels.indices {
      let value = copy.levels[i].value.trimmed
      let label = copy.levels[i].label.trimmed
      guard (1...64).contains(value.utf8.count), !value.hasPrefix("sk-"),
        value.unicodeScalars.allSatisfy({
          $0.isASCII
            && (CharacterSet.alphanumerics.contains($0) || ".-_".unicodeScalars.contains($0))
        })
      else { throw ModelProblem("请给每个档位填写接口值，例如 high。") }
      guard values.insert(value).inserted else { throw ModelProblem("同一模型的推理档位值不能重复。") }
      guard label.count <= 32, !label.hasPrefix("sk-") else { throw ModelProblem("请检查推理档位的名称。") }
      copy.levels[i].value = value
      copy.levels[i].label = label.isEmpty ? value : label
    }
    guard selectedLevel == nil || copy.effort != nil else { throw ModelProblem("请选择有效的推理档位。") }
    return copy
  }
}

struct ModelLibrary: Codable, Equatable {
  var entries: [ModelEntry] = []
  var active: UUID?
  var cloudSpeech = false
  var hasSpeechKey = false
  var current: ModelEntry? { entries.first { $0.id == active } }
}

enum ModelKeychain {
  private static func query(_ account: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "local.terra.desktop.models",
      kSecAttrAccount as String: account,
    ]
  }
  static func get(_ account: String) throws -> String? {
    var request = query(account)
    request[kSecReturnData as String] = true
    request[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(request as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data,
      let key = String(data: data, encoding: .utf8)
    else { throw ModelProblem("无法读取钥匙串，请允许 Terra 访问该密钥。") }
    return key
  }
  static func put(_ account: String, _ key: String?) throws {
    let query = query(account)
    guard let key else {
      let status = SecItemDelete(query as CFDictionary)
      guard status == errSecSuccess || status == errSecItemNotFound else {
        throw ModelProblem("无法从钥匙串移除密钥。")
      }
      return
    }
    let fields = [kSecValueData as String: Data(key.utf8)]
    var status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
    if status == errSecItemNotFound {
      var attrs = query
      attrs[kSecAttrLabel as String] =
        account == "speech.volcengine" ? "Terra · 火山语音" : "Terra · 模型密钥"
      attrs[kSecValueData as String] = Data(key.utf8)
      status = SecItemAdd(attrs as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw ModelProblem("未能写入钥匙串，设置未更改。") }
  }
}

struct ModelSettings {
  private let defaults: UserDefaults
  private let read: (String) throws -> String?
  private let write: (String, String?) throws -> Void
  private let libraryKey = "Terra.modelLibrary.v2"
  private let speechAccount = "speech.volcengine"

  init(
    defaults: UserDefaults = .standard,
    read: @escaping (String) throws -> String? = ModelKeychain.get,
    write: @escaping (String, String?) throws -> Void = ModelKeychain.put
  ) {
    self.defaults = defaults
    self.read = read
    self.write = write
  }

  func library() throws -> ModelLibrary {
    guard let data = defaults.data(forKey: libraryKey) else { return ModelLibrary() }
    guard let library = try? JSONDecoder().decode(ModelLibrary.self, from: data)
    else { throw ModelProblem("无法读取本机模型列表，原数据已保留。") }
    return library
  }

  private func commit(_ data: ModelLibrary) throws -> ModelLibrary {
    defaults.set(try JSONEncoder().encode(data), forKey: libraryKey)
    return data
  }

  private func validateKey(_ key: String) throws {
    guard key.utf8.count <= 4096, key.utf8.allSatisfy({ (33...126).contains($0) })
    else { throw ModelProblem("请检查密钥中是否有空格或换行。") }
  }

  func save(_ entry: ModelEntry, replacement: String, activate: Bool, forget: Bool = false) throws
    -> ModelLibrary
  {
    var item = try entry.checked()
    var list = try library()
    let index = list.entries.firstIndex { $0.id == item.id }
    let original = index.map { list.entries[$0] }
    let key = replacement.trimmed
    try validateKey(key)
    let keep = original?.hasKey == true && original?.account == item.account && !forget
    item.hasKey = !key.isEmpty || keep
    guard item.local || item.hasKey else { throw ModelProblem("请为这个接口填写 API 密钥。") }
    if !key.isEmpty { try write(item.account, key) }
    if let old = original, old.hasKey, old.account != item.account || !item.hasKey {
      do { try write(old.account, nil) } catch {
        if old.account != item.account && !key.isEmpty { try? write(item.account, nil) }
        throw error
      }
    }
    if let index { list.entries[index] = item } else { list.entries.append(item) }
    if activate || list.active == nil { list.active = item.id }
    return try commit(list)
  }

  func remove(_ id: UUID) throws -> ModelLibrary {
    var list = try library()
    if let item = list.entries.first(where: { $0.id == id }), item.hasKey {
      try write(item.account, nil)
    }
    list.entries.removeAll { $0.id == id }
    if list.active == id { list.active = nil }
    return try commit(list)
  }

  func saveSpeech(cloud: Bool, replacement: String, forget: Bool = false) throws -> ModelLibrary {
    var list = try library()
    let key = replacement.trimmed
    try validateKey(key)
    if cloud && key.isEmpty && (!list.hasSpeechKey || forget) {
      throw ModelProblem("请输入火山引擎语音识别的 API 密钥。")
    }
    if cloud && !key.isEmpty {
      try write(speechAccount, key)
      list.hasSpeechKey = true
    } else if forget {
      try write(speechAccount, nil)
      list.hasSpeechKey = false
    }
    list.cloudSpeech = cloud
    return try commit(list)
  }

  // Private socket reply only. Credentials are not in preferences, user
  // events, command-line arguments or app resources.
  func profile(textOnly: Bool = false) throws -> [String: Any] {
    let list = try library()
    guard let item = try list.current?.checked() else { throw ModelProblem("请先添加并启用一个模型。") }
    let key = item.hasKey ? try read(item.account) ?? "" : ""
    guard (!item.hasKey && item.local) || !key.isEmpty else { throw ModelProblem("模型密钥不可用，请重新填写。") }
    var result: [String: Any] = [
      "provider": item.api.rawValue, "baseUrl": item.baseURL, "model": item.model,
      "screenInput": item.usesOCR ? "ocr" : "image", "apiKey": key,
      "sendEffort": item.effort != nil,
    ]
    if let effort = item.effort { result["effort"] = effort.value }
    if !textOnly && list.cloudSpeech {
      guard let speechKey = try read(speechAccount), !speechKey.isEmpty else {
        throw ModelProblem("火山语音密钥不可用，请重新配置语音识别。")
      }
      result["volcKey"] = speechKey
    }
    return result
  }
}
