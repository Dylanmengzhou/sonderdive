import AppKit
import SwiftUI

@MainActor
final class ModelWindow: NSWindow {
  init(settings: ModelSettings, message: String? = nil) {
    super.init(
      contentRect: NSRect(x: 0, y: 0, width: 506, height: 512),
      styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
    title = "Terra 模型设置"
    titleVisibility = .hidden
    titlebarAppearsTransparent = true
    isMovableByWindowBackground = true
    isReleasedWhenClosed = false
    standardWindowButton(.miniaturizeButton)?.isHidden = true
    standardWindowButton(.zoomButton)?.isHidden = true
    contentView = NSHostingView(
      rootView: ModelOptions(settings: settings, message: message) {
        [weak self] in self?.close()
      })
    center()
  }

  override func close() {
    super.close()
    contentView = nil
  }

  func reveal() {
    NSApp.activate(ignoringOtherApps: true)
    makeKeyAndOrderFront(nil)
  }
}

private struct ModelOptions: View {
  let settings: ModelSettings
  let close: () -> Void
  @State private var draft: ModelSelection
  @State private var custom: Bool
  @State private var typedKey = ""
  @State private var hasSonder: Bool
  @State private var problem: String?
  @State private var saving = false
  @Environment(\.colorScheme) private var appearance

  init(settings: ModelSettings, message: String?, close: @escaping () -> Void) {
    self.settings = settings
    self.close = close
    let choice = settings.selected()
    _draft = State(initialValue: choice)
    _custom = State(initialValue: choice.choice == nil)
    _hasSonder = State(initialValue: settings.hasSonder(choice.vendor))
    _problem = State(initialValue: message)
  }

  private func select(_ vendor: ModelVendor) {
    guard vendor != draft.vendor else { return }
    typedKey = ""
    draft = settings.selected(vendor)
    custom = draft.choice == nil
    hasSonder = settings.hasSonder(vendor)
    problem = nil
  }

  private var modelID: Binding<String> {
    Binding(
      get: { custom ? "" : draft.model },
      set: { name in
        problem = nil
        custom = name.isEmpty
        draft.model = name
        if custom || !draft.levels.contains(draft.effort) { draft.effort = "auto" }
      })
  }

  private func save() {
    saving = true
    problem = nil
    let settings = self.settings
    let choice = draft
    let newKey = typedKey
    Task {
      do {
        try await Task.detached(priority: .userInitiated) {
          try settings.save(choice, replacement: newKey)
        }.value
        typedKey = ""
        close()
      } catch {
        saving = false
        problem = error.localizedDescription
      }
    }
  }

  private var inputNote: String {
    if draft.vendor == .deepseek && draft.model == "deepseek-v4-pro" {
      return "屏幕由 Mac 识别，发送文字、位置和会话上下文。看图请选 Flash。"
    }
    if custom { return "需要支持图像输入与结构化输出。推理档位以模型实际支持为准。" }
    return "向 \(draft.vendor.host) 发送屏幕画面、指令与会话上下文。"
  }

  private var keyNote: String {
    if draft.source == .keychain { return "密钥仅存于这台 Mac 的钥匙串，留空沿用已保存的密钥。" }
    return hasSonder ? "已匹配 \(draft.vendor.title) 官方密钥，只读使用。" : "未匹配到唯一的官方密钥，请选择「钥匙串」并输入。"
  }

  private func effortName(_ raw: String) -> String {
    [
      "none": "关", "auto": "默认", "minimal": "极低", "low": "低", "medium": "中", "high": "高",
      "xhigh": "极高", "max": "最高",
    ][raw] ?? raw
  }

  private var effortNote: String {
    switch draft.effort {
    case "auto": return "使用模型默认的推理强度。"
    case "none": return "关闭额外推理，适合简单指令。"
    case "minimal", "low": return "优先响应速度，适合边说边操作。"
    case "medium": return "兼顾响应速度和多步操作。"
    default: return "适合复杂判断，可能增加等待时间和费用。"
    }
  }

  private func heading(_ title: String, symbol: String, value: String = "") -> some View {
    HStack(spacing: 7) {
      Image(systemName: symbol).font(.system(size: 13, weight: .medium)).frame(width: 16)
        .foregroundStyle(.secondary)
      Text(title).font(.system(size: 14, weight: .semibold))
      Spacer()
      Text(value).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
    }
  }

  private func hint(_ line: String) -> some View {
    Text(line).font(.system(size: 12)).foregroundStyle(.secondary)
      .lineLimit(2).fixedSize(horizontal: false, vertical: true)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 12) {
        Image(nsImage: NSApplication.shared.applicationIconImage)
          .resizable().frame(width: 51, height: 51)
        VStack(alignment: .leading, spacing: 4) {
          Text("模型设置").font(.system(size: 22, weight: .semibold))
          Text("选择负责理解指令和操作电脑的模型。")
            .font(.system(size: 12)).foregroundStyle(.secondary)
        }
        Spacer()
      }.padding(.bottom, 19)

      Picker("服务商", selection: Binding(get: { draft.vendor }, set: select)) {
        ForEach(ModelVendor.allCases, id: \.self) { vendor in
          Text(vendor.title).tag(vendor)
        }
      }.labelsHidden().pickerStyle(.segmented).controlSize(.large)
        .padding(.bottom, 23)

      VStack(alignment: .leading, spacing: 9) {
        HStack {
          heading("模型", symbol: "cpu")
          Picker("模型", selection: modelID) {
            ForEach(draft.vendor.choices) { item in
              Text(item.title).tag(item.id)
            }
            Divider()
            Text("自定义模型 ID…").tag("")
          }.labelsHidden().frame(width: 236, alignment: .trailing).controlSize(.large)
        }
        if custom {
          TextField("输入官方模型 ID", text: $draft.model)
            .textFieldStyle(.roundedBorder).controlSize(.large)
            .onChange(of: draft.model) {
              if !draft.levels.contains(draft.effort) { draft.effort = "auto" }
            }
        }
        hint(inputNote)
      }
      Divider().padding(.vertical, 17)
      VStack(alignment: .leading, spacing: 10) {
        heading("推理强度", symbol: "dial.medium", value: draft.effort == "auto" ? "" : draft.effort)
        Picker("推理强度", selection: $draft.effort) {
          ForEach(draft.levels, id: \.self) { level in
            Text(effortName(level)).tag(level)
          }
        }.labelsHidden().pickerStyle(.segmented).controlSize(.large)
        hint(effortNote)
      }
      Divider().padding(.vertical, 17)
      VStack(alignment: .leading, spacing: 9) {
        HStack {
          heading("API 密钥", symbol: "key")
          Picker("密钥来源", selection: $draft.source) {
            Text("Sonder").tag(ModelSelection.Source.sonder)
            Text("钥匙串").tag(ModelSelection.Source.keychain)
          }.labelsHidden().pickerStyle(.segmented).frame(width: 178, alignment: .trailing)
            .onChange(of: draft.source) {
              typedKey = ""
              problem = nil
            }
        }
        if draft.source == .keychain {
          SecureField("输入 \(draft.vendor.title) API 密钥", text: $typedKey)
            .textFieldStyle(.roundedBorder).controlSize(.large)
        }
        hint(keyNote)
      }
      Spacer(minLength: 10)
      HStack(spacing: 12) {
        if let problem {
          Text(problem).font(.system(size: 12)).foregroundStyle(.red).lineLimit(2)
        } else {
          Text("下次聆听时生效").font(.system(size: 12)).foregroundStyle(.secondary)
        }
        Spacer()
        Button("取消", action: close).keyboardShortcut(.cancelAction)
        Button("保存", action: save).buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
          .disabled(draft.model.isEmpty || (draft.source == .sonder && !hasSonder))
      }.controlSize(.large)
    }
    .disabled(saving)
    .padding(.horizontal, 30).padding(.top, 12).padding(.bottom, 24)
    .frame(width: 506, height: 475 + (custom ? 43 : 0) + (draft.source == .keychain ? 43 : 0))
    .background {
      LinearGradient(
        colors: [
          Color.blue.opacity(appearance == .dark ? 0.14 : 0.08), Color.clear,
        ], startPoint: .topLeading, endPoint: .center
      )
      .background(Color(nsColor: .windowBackgroundColor))
      .ignoresSafeArea()
    }
  }
}
