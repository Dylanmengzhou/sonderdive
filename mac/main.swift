import AppKit

// The standalone regression bridge has no Tauri menu.
if !quiet {
  let menu = NSMenu()
  let edit = NSMenu(title: "编辑")
  menu.addItem(withTitle: "Terra", action: nil, keyEquivalent: "").submenu = NSMenu()
  menu.addItem(withTitle: "编辑", action: nil, keyEquivalent: "").submenu = edit
  edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
  edit.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
  edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
  edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
  app.mainMenu = menu
}
do { try MainActor.assumeIsolated { try startRuntime() } } catch {
  FileHandle.standardError.write(Data("无法启动 Terra，请先退出旧实例。\n".utf8))
  exit(1)
}
app.run()
