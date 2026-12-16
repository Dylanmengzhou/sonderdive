import Foundation

@main
enum ModelSettingsTest {
  static func main() throws {
    let suite = "local.terra.model-fixture." + UUID().uuidString
    let prefs = UserDefaults(suiteName: suite)!
    defer { prefs.removePersistentDomain(forName: suite) }
    let rows: [[String: Any]] = [
      ["type": "openai", "baseUrl": "https://other.invalid/v1", "apiKey": "gateway"],
      ["type": "openai", "baseUrl": "https://api.openai.com.attacker.test", "apiKey": "untrusted"],
      ["type": "anthropic", "baseUrl": "https://other.invalid", "apiKey": "wrong"],
      [
        "type": "anthropic", "baseUrl": "https://api.deepseek.com/anthropic",
        "apiKey": "fixture-ds",
      ],
      ["type": "openai", "apiKey": "fixture-oa"],
    ]
    var keys: [ModelVendor: String] = [:]
    let store = ModelSettings(
      defaults: prefs, providers: { rows },
      readKey: { keys[$0] }, writeKey: { keys[$1] = $0 })
    let first = try store.profile()
    precondition(first["model"] == "gpt-6.2-sol" && first["effort"] == "low")
    precondition(first["apiKey"] == "fixture-oa" && !store.hasSonder(.anthropic))
    precondition(
      ModelVendor.openai.sonderKey(rows + [["type": "openai", "apiKey": "different"]]) == nil)
    precondition(
      ModelVendor.openai.sonderKey([["type": "openai", "baseUrl": "/", "apiKey": "bad"]]) == nil)
    var ds = store.selected(.deepseek)
    ds.effort = "max"
    try store.save(ds, replacement: "")
    let second = try store.profile()
    precondition(second["model"] == "deepseek-flash" && second["apiKey"] == "fixture-ds")
    precondition(second["effort"] == "max" && second["provider"] == "deepseek")
    ds.effort = "medium"
    precondition((try? store.save(ds, replacement: "")) == nil)
    var claude = store.selected(.anthropic)
    precondition((try? store.save(claude, replacement: "")) == nil)
    precondition(store.selected().vendor == .deepseek)
    claude.model = "claude-sonnet-4-6"
    claude.effort = "xhigh"
    precondition((try? claude.validate()) == nil)
    claude.effort = "high"
    try store.save(claude, replacement: "fixture-claude")
    let third = try store.profile()
    precondition(third["apiKey"] == "fixture-claude" && third["provider"] == "anthropic")
    precondition(store.selected(.deepseek).effort == "max")
    for v in prefs.persistentDomain(forName: suite)!.values {
      if let bytes = v as? Data {
        precondition(!String(decoding: bytes, as: UTF8.self).contains("fixture-"))
      }
    }
    var other = store.selected(.openai)
    other.model = "custom.vision-model"
    other.effort = "auto"
    try store.save(other, replacement: "")
    precondition(store.selected() == other)
    other.model = "https://other.invalid"
    precondition((try? other.validate()) == nil)
    let broken = ModelSettings(
      defaults: prefs, providers: { [] }, readKey: { _ in nil },
      writeKey: { _, _ in throw ModelProblem("模拟存储失败") })
    precondition((try? broken.save(claude, replacement: "replacement")) == nil)
    precondition((try? broken.profile()) == nil)
    precondition(store.selected().model == "custom.vision-model")
    print("ModelSettingsTest passed")
  }
}
