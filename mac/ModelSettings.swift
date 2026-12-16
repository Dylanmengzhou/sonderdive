import Foundation
import Security

enum ModelVendor: String, CaseIterable, Codable {
  case openai, deepseek, anthropic

  var title: String {
    switch self {
    case .openai: return "OpenAI"
    case .deepseek: return "DeepSeek"
    case .anthropic: return "Claude"
    }
  }
  var host: String {
    switch self {
    case .openai: return "api.openai.com"
    case .deepseek: return "api.deepseek.com"
    case .anthropic: return "api.anthropic.com"
    }
  }

  struct Choice: Identifiable {
    let id: String
    let title: String
    let levels: [String]
    init(_ id: String, _ title: String, _ levels: [String]) {
      self.id = id
      self.title = title
      self.levels = ["auto"] + levels
    }
  }
  var choices: [Choice] {
    let standard = ["low", "medium", "high", "xhigh"]
    let extended = standard + ["max"]
    switch self {
    case .openai:
      return [
        Choice("gpt-6.2-sol", "GPT-6.2 Sol", extended),
        Choice("gpt-6.3-astra", "GPT-6.3 Astra", extended),
        Choice("gpt-6.2-astra", "GPT-6.2 Astra", extended),
        Choice("gpt-5.5", "GPT-5.5", ["none"] + standard),
        Choice("gpt-5.4", "GPT-5.4", ["none"] + standard),
        Choice("gpt-5.4-mini", "GPT-5.4 mini", ["none"] + standard),
      ]
    case .deepseek:
      let levels = ["none", "low", "high", "max"]
      return [
        Choice("deepseek-flash", "DeepSeek Flash", levels),
        Choice("deepseek-v4-pro", "DeepSeek V4 Pro · 文字", levels),
      ]
    case .anthropic:
      return [
        Choice("claude-sonnet-5-5", "Claude Sonnet 5.5", extended),
        Choice("claude-opus-5-5", "Claude Opus 5.5", extended),
        Choice("claude-opus-4-8", "Claude Opus 4.8", extended),
        Choice("claude-sonnet-4-6", "Claude Sonnet 4.6", ["low", "medium", "high", "max"]),
      ]
    }
  }

  // Never forward a gateway key or custom headers to another host. DeepSeek's
  // own Anthropic-compatible endpoint also uses a DeepSeek API key.
  func sonderKey(_ providers: [[String: Any]]) -> String? {
    let keys = Set(
      providers.compactMap { p -> String? in
        guard let type = p["type"] as? String, let key = p["apiKey"] as? String else { return nil }
        if let url = p["baseUrl"], !(url is NSNull), !(url is String) { return nil }
        var url = p["baseUrl"] as? String ?? ""
        if url.count > 1 && url.hasSuffix("/") { url.removeLast() }
        if url.isEmpty {
          guard type == rawValue else { return nil }
        } else {
          let standard = ["https://" + host, "https://" + host + "/v1"].contains(url)
          if self == .deepseek {
            let compatible = type == "anthropic" && url == "https://api.deepseek.com/anthropic"
            guard compatible || (standard && ["openai", "deepseek"].contains(type)) else {
              return nil
            }
          } else if type != rawValue || !standard {
            return nil
          }
        }
        let cleaned = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : cleaned
      })
    return keys.count == 1 ? keys.first : nil
  }
}

struct ModelSelection: Codable, Equatable {
  enum Source: String, Codable { case sonder, keychain }
  var vendor: ModelVendor
  var model: String
  var effort: String
  var source: Source

  var choice: ModelVendor.Choice? { vendor.choices.first { $0.id == model } }
  var levels: [String] {
    if let choice { return choice.levels }
    switch vendor {
    case .deepseek: return ["auto", "none", "low", "high", "max"]
    case .openai: return ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max"]
    case .anthropic: return ["auto", "low", "medium", "high", "xhigh", "max"]
    }
  }

  func validate() throws {
    guard (1...128).contains(model.utf8.count),
      model.utf8.allSatisfy({ byte in
        (48...57).contains(byte) || (65...90).contains(byte) || (97...122).contains(byte)
          || ".-_".utf8.contains(byte)
      }),
      !model.hasPrefix("sk-")
    else { throw ModelProblem("请检查模型 ID，不能包含地址、密钥或空格。") }
    guard levels.contains(effort) else { throw ModelProblem("请重新选择推理强度。") }
  }
}

struct ModelProblem: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

struct ModelKeychain {
  private static func query(_ vendor: ModelVendor) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "local.terra.desktop.models",
      kSecAttrAccount as String: vendor.rawValue,
    ]
  }
  static func get(_ vendor: ModelVendor) throws -> String? {
    var request = query(vendor)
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
  static func set(_ key: String, _ vendor: ModelVendor) throws {
    let match = query(vendor)
    let fields = [kSecValueData as String: Data(key.utf8)]
    var status = SecItemUpdate(match as CFDictionary, fields as CFDictionary)
    if status == errSecItemNotFound {
      var attrs = match
      attrs[kSecAttrLabel as String] = "Terra · " + vendor.title
      attrs[kSecValueData as String] = Data(key.utf8)
      status = SecItemAdd(attrs as CFDictionary, nil)
    }
    guard status == errSecSuccess else { throw ModelProblem("未能写入钥匙串，设置未更改。") }
  }
}

struct ModelSettings {
  private let defaults: UserDefaults
  private let providers: () -> [[String: Any]]
  private let readKey: (ModelVendor) throws -> String?
  private let writeKey: (String, ModelVendor) throws -> Void
  private static let selected = "Terra.model.selected"
  init(
    defaults: UserDefaults = .standard,
    providers: @escaping () -> [[String: Any]] = ModelSettings.readProviders,
    readKey: @escaping (ModelVendor) throws -> String? = ModelKeychain.get,
    writeKey: @escaping (String, ModelVendor) throws -> Void = ModelKeychain.set
  ) {
    self.defaults = defaults
    self.providers = providers
    self.readKey = readKey
    self.writeKey = writeKey
  }
  static func readProviders() -> [[String: Any]] {
    let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
      ".sonder/settings.json")
    guard let data = try? Data(contentsOf: url),
      let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return [] }
    return config["providers"] as? [[String: Any]] ?? []
  }

  func hasSonder(_ vendor: ModelVendor) -> Bool { vendor.sonderKey(providers()) != nil }
  func selected(_ vendor: ModelVendor? = nil) -> ModelSelection {
    let chosen =
      vendor ?? ModelVendor(rawValue: defaults.string(forKey: Self.selected) ?? "") ?? .openai
    if let bytes = defaults.data(forKey: Self.selected + "." + chosen.rawValue),
      let saved = try? JSONDecoder().decode(ModelSelection.self, from: bytes),
      saved.vendor == chosen
    {
      return saved
    }
    return ModelSelection(
      vendor: chosen, model: chosen.choices[0].id, effort: "low",
      source: hasSonder(chosen) ? .sonder : .keychain)
  }

  private func resolve(_ choice: ModelSelection) throws -> String {
    try choice.validate()
    let key: String?
    switch choice.source {
    case .sonder: key = choice.vendor.sonderKey(providers())
    case .keychain: key = try readKey(choice.vendor)
    }
    guard let key, !key.isEmpty, key.utf8.count <= 4096,
      key.utf8.allSatisfy({ (33...126).contains($0) })
    else { throw ModelProblem("请先配置 \(choice.vendor.title) 的 API 密钥。") }
    return key
  }

  func save(_ choice: ModelSelection, replacement: String) throws {
    try choice.validate()
    let data = try JSONEncoder().encode(choice)
    let key = replacement.trimmingCharacters(in: .whitespacesAndNewlines)
    if choice.source == .keychain && !key.isEmpty {
      guard key.utf8.count <= 4096, key.utf8.allSatisfy({ (33...126).contains($0) }) else {
        throw ModelProblem("请检查 API 密钥中是否有空格或换行。")
      }
      try writeKey(key, choice.vendor)
    } else {
      _ = try resolve(choice)
    }
    defaults.set(data, forKey: Self.selected + "." + choice.vendor.rawValue)
    defaults.set(choice.vendor.rawValue, forKey: Self.selected)
  }

  // Only returned to the local worker on its private control channel. Never
  // put this object in an event, user defaults, log message or launch argument.
  func profile() throws -> [String: String] {
    let choice = selected()
    return [
      "provider": choice.vendor.rawValue, "model": choice.model, "effort": choice.effort,
      "apiKey": try resolve(choice),
    ]
  }
}
