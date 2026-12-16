import AppKit
import SwiftUI

@MainActor
final class ModelWindow: NSWindow {
  init(settings: ModelSettings, message: String? = nil) {
    let height = min(640, (NSScreen.main?.visibleFrame.height ?? 800) - 30)
    super.init(
      contentRect: NSRect(x: 0, y: 0, width: 828, height: height),
      styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
    title = "Terra 模型设置"
    titleVisibility = .hidden
    titlebarAppearsTransparent = true
    isMovableByWindowBackground = true
    isReleasedWhenClosed = false
    standardWindowButton(.miniaturizeButton)?.isHidden = true
    standardWindowButton(.zoomButton)?.isHidden = true
    let host = NSHostingView(
      rootView: ModelOptions(settings: settings, message: message) {
        [weak self] in self?.close()
      })
    host.sizingOptions = []
    contentView = host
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

private enum SettingsPage: Hashable {
  case new
  case entry(UUID)
  case speech
}

private struct ModelOptions: View {
  let settings: ModelSettings
  let close: () -> Void
  @State private var library: ModelLibrary
  @State private var page: SettingsPage
  @State private var draft: ModelEntry
  @State private var original: ModelEntry
  @State private var secret = ""
  @State private var forget = false
  @State private var cloud = false
  @State private var failure: String?
  @State private var saved = false
  @State private var busy = false
  @State private var removing = false
  @State private var next: SettingsPage?
  @Environment(\.colorScheme) private var appearance

  init(settings: ModelSettings, message: String?, close: @escaping () -> Void) {
    self.settings = settings
    self.close = close
    var list = ModelLibrary()
    var problem = message
    do { list = try settings.library() } catch { problem = error.localizedDescription }
    let choice = list.current ?? list.entries.first ?? ModelEntry()
    _library = State(initialValue: list)
    _draft = State(initialValue: choice)
    _original = State(initialValue: choice)
    _page = State(initialValue: list.entries.isEmpty ? .new : .entry(choice.id))
    _cloud = State(initialValue: list.cloudSpeech)
    _failure = State(initialValue: problem)
  }

  private var changed: Bool {
    !secret.isEmpty || forget
      || (page == .speech ? cloud != library.cloudSpeech : draft != original)
  }
  private var active: Bool { library.active == draft.id }
  private var keySaved: Bool {
    page == .speech ? library.hasSpeechKey : original.hasKey && original.account == draft.account
  }
  private var newModel: Bool { page == .new }
  private var tint: Color {
    appearance == .dark ? Color(red: 0.42, green: 0.72, blue: 1) : Color.blue
  }

  private func pick(_ target: SettingsPage) {
    guard target != page else { return }
    if changed { next = target } else { load(target) }
  }

  private func load(_ target: SettingsPage) {
    var choice = ModelEntry()
    if case .entry(let id) = target, let existing = library.entries.first(where: { $0.id == id }) {
      choice = existing
    }
    page = target
    secret = ""
    forget = false
    original = choice
    draft = choice
    cloud = library.cloudSpeech
    failure = nil
    saved = false
  }

  private func commit(activate: Bool = true, delete: Bool = false) {
    guard !busy else { return }
    busy = true
    let store = settings
    let speech = page == .speech
    let item = draft
    let credential = secret
    let erase = forget
    let enabled = cloud
    Task {
      defer { busy = false }
      do {
        let result = try await Task.detached(priority: .userInitiated) {
          if delete { return try store.remove(item.id) }
          if speech {
            return try store.saveSpeech(cloud: enabled, replacement: credential, forget: erase)
          }
          return try store.save(item, replacement: credential, activate: activate, forget: erase)
        }.value
        library = result
        if delete {
          if let selected = result.current ?? result.entries.first {
            load(.entry(selected.id))
          } else {
            load(.new)
          }
        } else {
          load(speech ? .speech : .entry(item.id))
          saved = true
        }
      } catch { failure = error.localizedDescription }
    }
  }

  private func groupLabel(_ title: String) -> some View {
    Text(title).font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
  }
  private func hint(_ text: String) -> some View {
    Text(text).font(.system(size: 12)).foregroundStyle(.secondary)
      .fixedSize(horizontal: false, vertical: true)
  }
  private func row(
    _ target: SettingsPage, icon: String, title: String, subtitle: String,
    isActive: Bool = false
  ) -> some View {
    Button {
      pick(target)
    } label: {
      HStack(spacing: 10) {
        Image(systemName: icon).font(.system(size: 15, weight: .medium)).frame(width: 22)
          .foregroundStyle(target == page ? tint : Color.secondary)
        VStack(alignment: .leading, spacing: 4) {
          Text(title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
          Text(subtitle).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
        }
        Spacer(minLength: 2)
        if isActive {
          Image(systemName: "checkmark.circle.fill").foregroundStyle(tint)
            .accessibilityLabel("已启用").help("正在使用")
        }
      }
      .padding(.horizontal, 11).frame(height: 54)
      .background(
        RoundedRectangle(cornerRadius: 11).fill(
          target == page ? Color.blue.opacity(0.15) : Color.clear)
      )
      .contentShape(Rectangle())
    }.buttonStyle(.plain)
  }

  private var sidebar: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 7) {
        Image(nsImage: NSApplication.shared.applicationIconImage).resizable().frame(
          width: 42, height: 42)
        Text("Terra").font(.system(size: 21, weight: .semibold))
      }.padding(.leading, 4).padding(.bottom, 13)
      HStack {
        groupLabel("我的模型")
        Spacer()
        Button {
          pick(.new)
        } label: {
          Image(systemName: "plus").font(.system(size: 12, weight: .semibold)).frame(
            width: 20, height: 20)
        }.buttonStyle(.borderless).help("添加模型").accessibilityLabel("添加模型")
      }.padding(.horizontal, 10)
      ScrollView {
        VStack(spacing: 4) {
          if newModel { row(.new, icon: "plus.circle", title: "添加模型", subtitle: "新配置") }
          ForEach(library.entries) { entry in
            row(
              .entry(entry.id), icon: entry.local ? "desktopcomputer" : "cpu",
              title: entry.title, subtitle: entry.effort?.label ?? entry.api.title,
              isActive: entry.id == library.active)
          }
        }
      }
      Divider().padding(.horizontal, 8)
      row(.speech, icon: "waveform", title: "语音识别", subtitle: library.cloudSpeech ? "火山引擎" : "本机识别")
    }
    .padding(.horizontal, 12).padding(.top, 43).padding(.bottom, 15).frame(width: 222)
    .background(
      LinearGradient(
        colors: [Color.blue.opacity(appearance == .dark ? 0.13 : 0.09), Color.clear],
        startPoint: .topLeading, endPoint: .bottomTrailing
      ).background(.thinMaterial))
  }

  private func field(_ title: String, _ placeholder: String, _ text: Binding<String>) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      groupLabel(title)
      TextField(placeholder, text: text).accessibilityLabel(title)
        .textFieldStyle(.roundedBorder).controlSize(.large)
    }
  }

  private var keyField: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        groupLabel(page == .speech ? "火山引擎 API 密钥" : "API 密钥")
        Spacer()
        if keySaved && secret.isEmpty {
          if forget {
            Button("撤销移除") { forget = false }.buttonStyle(.link)
          } else {
            Label("已存入钥匙串", systemImage: "lock.fill").font(.caption).foregroundStyle(.secondary)
            if page == .speech || draft.local {
              Button("移除") {
                forget = true
                if page == .speech { cloud = false }
              }.buttonStyle(.link)
            }
          }
        }
      }
      if page != .speech || cloud {
        SecureField(
          keySaved && !forget
            ? "留空保留当前密钥" : (page != .speech && draft.local ? "本机免密服务可留空" : "输入密钥，保存在本机钥匙串"),
          text: $secret
        ).accessibilityLabel("API 密钥").textFieldStyle(.roundedBorder).controlSize(.large)
      }
    }
  }

  private var modelForm: some View {
    VStack(alignment: .leading, spacing: 15) {
      HStack(spacing: 16) {
        field("显示名称", "可选", $draft.name)
        field("模型 ID", "服务商提供的模型标识", $draft.model)
      }
      HStack {
        groupLabel("接口协议")
        Spacer()
        Picker("接口协议", selection: $draft.api) {
          ForEach(ModelAPI.allCases, id: \.self) { api in Text(api.title).tag(api) }
        }.labelsHidden().controlSize(.large).fixedSize()
      }
      VStack(alignment: .leading, spacing: 6) {
        HStack {
          groupLabel("接口地址")
          Spacer()
          if draft.api != .chat && draft.baseURL != draft.api.exampleURL {
            Button("填入官方地址") { draft.baseURL = draft.api.exampleURL }.buttonStyle(.link).font(
              .caption)
          } else {
            Text("自动补全 " + draft.api.suffix).font(.system(size: 11, design: .monospaced))
              .foregroundStyle(.secondary)
          }
        }
        TextField(draft.api.exampleURL, text: $draft.baseURL).textFieldStyle(.roundedBorder)
          .controlSize(.large).accessibilityLabel("接口地址").help(draft.endpoint)
        if original.hasKey && original.account != draft.account {
          hint("接口已变化，请为新地址重新填写密钥。")
        }
      }
      keyField
      HStack {
        groupLabel("屏幕输入")
        Spacer()
        Picker("屏幕输入", selection: $draft.usesOCR) {
          Text("直接发图").tag(false)
          Text("本机识字").tag(true)
        }.pickerStyle(.segmented).labelsHidden()
      }
      hint(
        draft.usesOCR
          ? "仅发送识别出的屏幕文字和位置，以及任务上下文。适合纯文本模型。"
          : "屏幕图像和会话上下文会发送至上方接口，请确认模型支持图像。")
      Divider()
      strengths
    }
    .onChange(of: draft.api) { old, _ in
      if old != .chat && draft.baseURL == old.exampleURL { draft.baseURL = "" }
      secret = ""
      forget = false
    }
    .onChange(of: draft.baseURL) {
      secret = ""
      forget = false
    }
  }

  private var strengths: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("推理强度").font(.system(size: 15, weight: .semibold))
        Spacer()
        Button {
          let level = ReasoningLevel()
          draft.levels.append(level)
          if draft.levels.count == 1 { draft.selectedLevel = level.id }
        } label: {
          Label("添加档位", systemImage: "plus")
        }
      }
      if draft.levels.isEmpty {
        hint("未设置档位，调用时会省略推理参数。")
      } else {
        hint("点选要使用的档位。接口值将写入 " + draft.api.parameter + "。")
        ForEach($draft.levels) { $level in
          HStack(spacing: 10) {
            Button {
              draft.selectedLevel = level.id
            } label: {
              Image(
                systemName: draft.selectedLevel == level.id ? "largecircle.fill.circle" : "circle"
              )
              .font(.system(size: 16)).foregroundStyle(
                draft.selectedLevel == level.id ? tint : Color.secondary)
            }.buttonStyle(.plain).accessibilityLabel("使用档位 " + level.label)
            TextField("显示名称，如 深度", text: $level.label).accessibilityLabel("档位名称")
            TextField("接口值，如 high", text: $level.value).accessibilityLabel("档位接口值")
            Button {
              draft.removeLevel(level.id)
            } label: {
              Image(systemName: "minus.circle").foregroundStyle(.secondary)
            }.buttonStyle(.borderless).help("删除档位").accessibilityLabel("删除档位")
          }.textFieldStyle(.roundedBorder).controlSize(.large).id(level.id)
        }
        Button {
          draft.selectedLevel = nil
        } label: {
          Label(
            "不传推理参数", systemImage: draft.selectedLevel == nil ? "checkmark.circle.fill" : "circle"
          )
          .foregroundStyle(draft.selectedLevel == nil ? tint : Color.secondary)
        }.buttonStyle(.plain)
      }
    }
  }

  private var speechForm: some View {
    VStack(alignment: .leading, spacing: 18) {
      ForEach([false, true], id: \.self) { online in
        Button {
          cloud = online
          if !online { secret = "" }
          if online { forget = false }
        } label: {
          HStack(spacing: 14) {
            Image(systemName: online ? "cloud" : "waveform").font(.title2).frame(width: 32)
              .foregroundStyle(online == cloud ? tint : Color.secondary)
            VStack(alignment: .leading, spacing: 5) {
              Text(online ? "火山引擎" : "本机识别").font(.headline)
              hint(online ? "语音片段和相关上下文发送至火山引擎，断线时回退本机。" : "语音在这台 Mac 上转写，无需配置语音密钥。")
            }
            Spacer()
            Image(systemName: online == cloud ? "checkmark.circle.fill" : "circle")
              .foregroundStyle(online == cloud ? tint : Color.secondary)
          }.padding(16).frame(maxWidth: .infinity)
            .background(
              RoundedRectangle(cornerRadius: 14).fill(
                online == cloud ? Color.blue.opacity(0.10) : .secondary.opacity(0.06))
            )
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
      }
      if cloud || library.hasSpeechKey { keyField }
      if forget { hint("保存时会从钥匙串移除火山语音密钥。") }
      Divider()
      hint("语音识别与模型设置相互独立。转写文字和任务上下文会交给当前启用的模型。")
    }
  }

  private var footer: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let failure {
        Text(failure).font(.callout).foregroundStyle(.red).fixedSize(
          horizontal: false, vertical: true)
      }
      HStack(spacing: 10) {
        if page != .speech && !newModel {
          Button(role: .destructive) {
            removing = true
          } label: {
            Image(systemName: "trash")
          }
          .accessibilityLabel("删除模型").help("删除模型")
        }
        if busy {
          ProgressView().controlSize(.small)
        } else if saved && !changed {
          Label("已保存", systemImage: "checkmark.circle.fill").font(.callout).foregroundStyle(
            .secondary)
        }
        Spacer()
        Button(changed ? "取消" : "完成", action: close).keyboardShortcut(.cancelAction)
        if page != .speech && !active && library.active != nil {
          Button("仅保存") { commit(activate: false) }
        }
        Button(page == .speech || active ? "保存" : changed || newModel ? "保存并启用" : "启用模型") {
          commit()
        }
        .keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent)
        .disabled((page == .speech || active) && !changed)
      }.controlSize(.large)
    }.padding(.horizontal, 26).padding(.vertical, 15)
  }

  var body: some View {
    HStack(spacing: 0) {
      sidebar
      Divider()
      VStack(alignment: .leading, spacing: 0) {
        VStack(alignment: .leading, spacing: 6) {
          Text(page == .speech ? "语音识别" : newModel ? "添加模型" : "编辑模型")
            .font(.system(size: 23, weight: .semibold))
          hint(
            page == .speech
              ? "为所有模型选择统一的语音转写方式。"
              : newModel
                ? "配置一个模型，保存后即可用于电脑操作。" : active ? "当前使用中，保存的更改将在下次聆听时生效。" : "启用后，下次聆听将使用这个模型。")
        }.padding(.horizontal, 28).padding(.top, 40).padding(.bottom, 12)
        ScrollViewReader { scroll in
          ScrollView {
            Group {
              if page == .speech { speechForm } else { modelForm }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 28).padding(
              .vertical, 10)
          }
          .onChange(of: draft.levels.count) { old, count in
            if count > old, let level = draft.levels.last {
              withAnimation { scroll.scrollTo(level.id, anchor: .bottom) }
            }
          }
        }.id(page)
        Divider()
        footer
      }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
    .disabled(busy)
    .ignoresSafeArea()
    .alert("放弃未保存的修改？", isPresented: Binding(get: { next != nil }, set: { if !$0 { next = nil } }))
    {
      Button("放弃修改", role: .destructive) {
        if let target = next { load(target) }
        next = nil
      }
      Button("继续编辑", role: .cancel) { next = nil }
    }
    .alert("删除这个模型？", isPresented: $removing) {
      Button("删除", role: .destructive) { commit(delete: true) }
      Button("取消", role: .cancel) {}
    } message: {
      Text("同时删除该配置在钥匙串中的密钥。其他模型和日志会保留。")
    }
  }
}
