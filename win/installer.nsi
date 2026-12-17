Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!define PRODUCT "Terra"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Terra"
!define WVKEY "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
Name "Terra"
OutFile "${TARGET}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\Terra"
SetCompressor /SOLID lzma
SetCompressorDictSize 16
BrandingText "Terra ${VERSION}   ·   Windows x64"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "FileDescription" "Terra 在线安装程序"
VIAddVersionKey "ProductName" "Terra"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Terra"
!define MUI_ICON "${ICONPATH}"
!define MUI_UNICON "${ICONPATH}"
Var WelcomeMessage
Var FinishMessage
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 Terra"
!define MUI_WELCOMEPAGE_TEXT "$WelcomeMessage"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Terra.exe"
!define MUI_FINISHPAGE_RUN_TEXT "启动 Terra"
!define MUI_FINISHPAGE_TEXT "$FinishMessage"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${IsNativeAMD64}
    MessageBox MB_ICONSTOP|MB_OK "此版本适用于 Intel 或 AMD 的 Windows x64 电脑。" /SD IDOK
    Abort
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP|MB_OK "请使用 Windows 11 x64。" /SD IDOK
    Abort
  ${EndIf}
  ; The running app holds this file open for writing. An old, closed file
  ; is fine. Never delete the lock, model cache, settings or recordings.
  check_running:
  IfFileExists "$LOCALAPPDATA\Terra\instance.lock" 0 check_upgrade
  System::Call 'kernel32::CreateFileW(w "$LOCALAPPDATA\Terra\instance.lock", i 0x80000000, i 0, p 0, i 3, i 0, p 0) p.r0'
  ${If} $0 == -1
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请先右键系统托盘中的 Terra，选择「退出 Terra」，再点击「重试」。" /SD IDCANCEL IDRETRY check_running
    Abort
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p r0)'
  check_upgrade:
  StrCpy $WelcomeMessage "将为当前用户安装 Terra 和语音运行环境。首次启动时，点击「开始下载」从 GitHub 和 Hugging Face 获取约 6.92 GB 的本机模型。请预留 8 GB 磁盘空间。$\r$\n$\r$\n适用于 Windows 11 x64，建议使用支持 AVX2 的处理器。若电脑缺少 WebView2，安装程序将联网安装微软运行库。$\r$\n$\r$\n安装前请退出之前运行的 Terra。"
  StrCpy $FinishMessage "首次使用请完成模型下载，允许所需权限，并填写自己的模型接口和密钥。$\r$\n$\r$\n点击小花开始聆听。聆听时将录音、录屏并按指令操作电脑，按 Esc 暂停。右键小花可打开模型设置或退出。"
  IfFileExists "$LOCALAPPDATA\Terra\models\v1\.ready" 0 done
  StrCpy $WelcomeMessage "将为当前用户更新 Terra。$\r$\n$\r$\n保留已下载的模型、接口配置、密钥和回放。完整的模型无需重新下载。$\r$\n$\r$\n本次更新改进了聆听状态显示，支持回复翻页、回看和软件更新检查。"
  StrCpy $FinishMessage "更新完成。已保留本机模型和设置。$\r$\n$\r$\n点击小花开始聆听，按 Esc 可暂停。"
  done:
FunctionEnd

Section "Terra" SecCore
  SetShellVarContext current
  SetRegView 32
  ReadRegStr $0 HKLM "${WVKEY}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "${WVKEY}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File "/oname=MicrosoftEdgeWebview2Setup.exe" "${WEBVIEW}"
    DetailPrint "正在安装 Microsoft Edge WebView2…"
    ClearErrors
    ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install' $1
    ${If} ${Errors}
    ${OrIf} $1 != 0
      MessageBox MB_OK|MB_ICONSTOP "WebView2 安装失败，请检查网络并安装 Microsoft Edge WebView2 运行库后重试。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  SetRegView 64
  SetOutPath "$INSTDIR"
  SetOverwrite on
  File /r "${STAGE}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\Terra.lnk" "$INSTDIR\Terra.exe"
  CreateShortCut "$DESKTOP\Terra.lnk" "$INSTDIR\Terra.exe"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "Terra"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\Terra.exe"
  WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
  ClearErrors
  Delete "$INSTDIR\Terra.exe"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "请先从系统托盘退出 Terra。" /SD IDOK
    Abort
  ${EndIf}
  Delete "$INSTDIR\terra-omni.exe"
  Delete "$INSTDIR\terra-omni-avx2.exe"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\NOTICE.txt"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\licenses"
  Delete "$DESKTOP\Terra.lnk"
  Delete "$SMPROGRAMS\Terra.lnk"
  DeleteRegKey HKCU "${UNKEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
