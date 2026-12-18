import Foundation

// No live credentials, network or desktop access. Exercise the same JSON
// serialization used for the private Swift-to-Rust control channel.
@main
enum ModelSettingsTest {
  private static func check(_ ok: @autoclosure () throws -> Bool, line: Int = #line) throws {
    if try !ok() { throw ModelProblem("ModelSettingsTest failed on line \(line)") }
  }

  static func main() throws {
    let suite = "local.terra.model-fixture." + UUID().uuidString
    let prefs = UserDefaults(suiteName: suite)!
    defer { prefs.removePersistentDomain(forName: suite) }

    var keys = [String: String]()
    var reads = [String]()
    var blocked: String?
    func settings() -> ModelSettings {
      ModelSettings(
        defaults: prefs,
        read: {
          reads.append($0)
          return keys[$0]
        },
        write: { account, value in
          if account == blocked { throw ModelProblem("模拟钥匙串操作失败") }
          keys[account] = value
        })
    }
    func wire() throws -> [String: Any] {
      let data = try JSONSerialization.data(withJSONObject: settings().profile())
      return try JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
    func checkNoSecrets() throws {
      let domain = prefs.persistentDomain(forName: suite) ?? [:]
      for value in domain.values {
        if let bytes = value as? Data {
          try check(!String(decoding: bytes, as: UTF8.self).contains("secret-"))
        } else {
          try check(!String(describing: value).contains("secret-"))
        }
      }
    }

    let store = settings()
    try check(try store.library() == ModelLibrary())
    try check((try? wire()) == nil && reads.isEmpty && keys.isEmpty)

    let first = ModelEntry(name: "工作", model: "org/vision:v3", baseURL: "https://alpha.invalid/v1")
    var second = ModelEntry(
      name: "个人", model: first.model, api: .openai, baseURL: "https://beta.invalid/prefix/v1/",
      usesOCR: true)
    try check((try? store.save(first, replacement: "", activate: true)) == nil)
    _ = try store.save(first, replacement: "secret-a", activate: true)
    _ = try store.save(second, replacement: "secret-b", activate: false)
    let initial = try settings().library()
    try check(initial.entries.count == 2 && initial.current?.id == first.id)
    try check(first.account != second.account)
    var profile = try wire()
    try check(profile["apiKey"] as? String == "secret-a")
    try check(
      profile["provider"] as? String == "chat" && profile["baseUrl"] as? String == first.baseURL)
    try check(
      profile["model"] as? String == first.model && profile["screenInput"] as? String == "image")
    try check(profile["sendEffort"] as? Bool == false && profile["effort"] == nil)
    try check(profile["volcKey"] == nil && reads == [first.account])

    // The entire list is per model. No low/default level is implicitly inserted.
    let quick = ReasoningLevel(label: "快", value: "fast-v2")
    let deep = ReasoningLevel(label: "精细", value: "custom.deep")
    second.levels = [deep, quick]
    _ = try store.save(second, replacement: "", activate: true)
    try check(try wire()["effort"] == nil)
    second.selectedLevel = quick.id
    _ = try store.save(second, replacement: "", activate: true)
    profile = try wire()
    try check(
      profile["apiKey"] as? String == "secret-b" && profile["provider"] as? String == "openai")
    try check(profile["screenInput"] as? String == "ocr" && profile["sendEffort"] as? Bool == true)
    try check(profile["effort"] as? String == quick.value)
    second.levels[1].label = "自动"
    second.levels[1].value = "auto"
    _ = try store.save(second, replacement: "", activate: true)
    let edited = try settings().library()
    try check(edited.current?.levels == second.levels && edited.entries[0].levels.isEmpty)
    profile = try wire()
    try check(profile["effort"] as? String == "auto" && profile["sendEffort"] as? Bool == true)
    second.removeLevel(quick.id)
    _ = try store.save(second, replacement: "", activate: true)
    profile = try wire()
    try check(second.selectedLevel == nil && profile["sendEffort"] as? Bool == false)
    try check(profile["effort"] == nil)
    second.levels.append(ReasoningLevel(label: "重复", value: deep.value))
    try check((try? store.save(second, replacement: "secret-no", activate: true)) == nil)
    try check(keys[second.account] == "secret-b")
    second.levels = []
    second.selectedLevel = UUID()
    try check((try? second.checked()) == nil)
    second.selectedLevel = nil

    for url in [
      "http://remote.invalid/v1", "http://localhost.example.org/v1", "https://user:pw@host.invalid",
      "https://x.invalid/v1?key=bad", "https://x.invalid/#bad", "https://x.invalid:70000",
      "file:///tmp/api", "https://", "", "https://wrong.invalid/v1/messages",
    ] {
      var bad = first
      bad.baseURL = url
      try check((try? bad.checked()) == nil)
    }

    // Even the same displayed model cannot carry a key to a new destination.
    var moved = second
    moved.baseURL = "https://gamma.invalid/v1/responses"
    try check(moved.endpoint == moved.baseURL)
    try check((try? store.save(moved, replacement: "", activate: true)) == nil)
    var changedAPI = second
    changedAPI.api = .anthropic
    try check((try? store.save(changedAPI, replacement: "", activate: true)) == nil)
    blocked = second.account
    try check((try? store.save(moved, replacement: "secret-c", activate: true)) == nil)
    try check((try? store.remove(second.id)) == nil)
    try check(keys[moved.account] == nil && keys[second.account] == "secret-b")
    try check(try settings().library().current?.baseURL == second.baseURL)
    blocked = nil
    _ = try store.save(moved, replacement: "secret-c", activate: true)
    try check(keys[second.account] == nil && keys[moved.account] == "secret-c")
    _ = try store.save(moved, replacement: "secret-d", activate: true)
    try check(try wire()["apiKey"] as? String == "secret-d")
    try checkNoSecrets()

    // Enabling cloud ASR is independent of the model. Disabling it must also
    // suppress credential reads even if the voice key remains in the keychain.
    try check((try? store.saveSpeech(cloud: true, replacement: "")) == nil)
    _ = try store.saveSpeech(cloud: true, replacement: "secret-speech")
    profile = try wire()
    try check(
      profile["volcKey"] as? String == "secret-speech" && profile["apiKey"] as? String == "secret-d"
    )
    try checkNoSecrets()
    reads.removeAll()
    let textProfile = try store.profile(textOnly: true)
    try check(textProfile["volcKey"] == nil && reads == [moved.account])
    _ = try store.saveSpeech(cloud: false, replacement: "")
    reads.removeAll()
    try check(try wire()["volcKey"] == nil && reads == [moved.account])
    _ = try store.saveSpeech(cloud: true, replacement: "")
    try check(try wire()["volcKey"] as? String == "secret-speech")
    let localSpeech = try store.saveSpeech(cloud: false, replacement: "", forget: true)
    try check(!localSpeech.hasSpeechKey && !keys.values.contains("secret-speech"))

    let afterDelete = try store.remove(second.id)
    try check(keys[moved.account] == nil && keys[first.account] == "secret-a")
    try check(afterDelete.current == nil && (try? wire()) == nil)
    _ = try store.remove(first.id)
    let local = ModelEntry(model: "local:v1", baseURL: "http://127.0.0.1:9000/v1")
    _ = try store.save(local, replacement: "", activate: true)
    reads.removeAll()
    try check(try wire()["apiKey"] as? String == "" && reads.isEmpty)
    _ = try store.save(local, replacement: "secret-local", activate: true)
    try check(try wire()["apiKey"] as? String == "secret-local")
    _ = try store.save(local, replacement: "", activate: true, forget: true)
    try check(try wire()["apiKey"] as? String == "" && keys.isEmpty)
    try check(try store.remove(local.id) == ModelLibrary())

    // Exercise the webview DTO separately from the private worker profile.
    func command(_ payload: [String: Any]) throws -> ModelLibrary {
      let message = try JSONSerialization.data(withJSONObject: payload)
      let reply = try SettingsCommand.perform(message, in: store)
      try check(!String(decoding: reply, as: UTF8.self).contains("secret-"))
      return try JSONDecoder().decode(ModelLibrary.self, from: reply)
    }
    reads.removeAll()
    let entry = try JSONSerialization.jsonObject(with: JSONEncoder().encode(first))
    let created = try command([
      "op": "save", "entry": entry, "replacement": "secret-fixture", "activate": true,
    ])
    try check(created.current?.hasKey == true)
    try check(try command(["op": "load"]) == created)
    try check(try command(["op": "save", "entry": entry, "activate": true]) == created)
    try check(keys[first.account] == "secret-fixture")
    try check((try? command(["op": "modelProfile"])) == nil && reads.isEmpty)
    try check(try command(["op": "remove", "id": first.id.uuidString]) == ModelLibrary())
    try check(keys.isEmpty)
    print("ModelSettingsTest passed")
  }
}
