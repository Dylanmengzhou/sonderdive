# Terra Voice

Windows 用户请看 [Windows 11 x64 测试版](#windows-11-x64-测试版)。以下快捷键和系统授权步骤适用于 macOS。

在「应用程序」双击 **Terra**，或者按 `⌘空格` 搜索 Terra。在线版首次启动请先选择「开始下载」。模型就绪后，屏幕上方显示花朵和状态条。点击蓝色花朵或状态条开始聆听，看到「正在聆听」即可说话。再点一次会暂停。`⌃⌥空格` 切换监听，`Esc` 停止当前动作并暂停录音录屏。点 × 收到菜单栏，点程序坞图标可再次展开。右键花朵可切换模型、打开日志文件夹、查看回放、清空记忆或退出。

桌面入口已迁移到 **Tauri 2**。`/Applications/Terra.app` 包含本地设置页、macOS 原生浮窗、Rust 后端、本地 Python 语音识别和 C++ MiniCPM。日常启动无需终端、源码或 Node.js。两个「启动 Terra」快捷脚本优先打开已安装的应用。

在应用里按 `⌘,` 可打开模型设置。输入框支持系统「编辑」菜单、`⌘A` 全选、`⌘V` 粘贴和 `⌘Z` 撤销。`⌘S` 执行当前的主保存操作。右键花朵或状态条时，菜单会在当前显示器的可用区域内展开。

**开启语音后，Terra 会直接操作当前 Mac，不再逐步请求确认。** 包括键入、按回车和点击界面上的按钮。语音识别、模型和落点都可能出错，已经完成的操作不一定能撤回。手动按键、点击或滚动可以接管，监听会保留。需要彻底暂停请按 Esc。macOS 仍需开放麦克风、辅助功能、屏幕录制权限。

## 权限设置

启动时，Terra 会核对麦克风、录屏与系统录音、辅助功能三项权限。缺少任意一项时，花朵置灰并提示「待授权」，暂不加载内置后端。点灰色花朵或锁图标会显示权限窗口。点对应的「去设置」可以进入系统设置的具体页面。第一次点麦克风时，macOS 会先询问是否允许使用。

点「稍后设置」、红色关闭按钮或按 Esc 可暂时收起权限窗口。点灰色浮窗或程序坞图标即可回来。Terra 每两秒自动检查，也可以点右上角刷新。如果系统要求重启，请按系统提示操作。升级后若开关已开启却无法使用，点「授权遇到问题？」查看重新添加应用的方法。Terra 不会自动删除旧授权。

运行中撤销任一权限会暂停操作、尝试保存当前回放并显示权限窗口。三项都可用后窗口自动收起，回到待机，点花朵才能开始或继续。

## 首次配置模型

Terra 独立管理自己的模型与语音识别设置。首次安装模型列表为空，旧版借用其他应用的配置不会自动导入。没有启用模型时，点击开始聆听会在录音录屏前提示配置。右键花朵或程序坞图标，打开「模型设置…」。缺少系统权限时也能添加模型。聆听中打开设置会先暂停并保存当前回放。

1. 点左栏「添加模型」，填写显示名称（选填）和准确的模型 ID。保存后点标题旁的铅笔可修改显示名称。允许相同模型 ID 连接不同的服务。
2. 选择接口协议，填写 API 根地址或完整路径。新建时选择 OpenAI Responses 会自动填入 `https://api.openai.com/v1`。远程服务使用 HTTPS。本机回环地址可用 HTTP，例如 `http://127.0.0.1:11434/v1`。接口地址不要带用户名、密码或查询参数。
3. 填写 API 密钥，本机免密服务可留空。密钥分开保存在 macOS 钥匙串。输入框中的圆点表示已保存，留空保留原密钥。换地址或协议需要重新填写，删除配置会删除该配置的密钥。普通偏好设置只存模型参数与密钥是否存在。
4. 视觉模型选「直接发图」。纯文字模型选「本机识字」，Terra 会用 Vision 提取当前帧的文字和位置。此模式不能可靠判断图形或颜色。本地回放仍会录制屏幕。
5. 在「推理强度」下拉框中选择已有档位或「添加档位…」。点「管理档位」可修改档位名称和服务端接受的接口值。删除已选档位或选「不指定」都会省略推理字段。
6. 点「保存并启用」。已有活动模型时可以只保存新条目，之后从左栏选中并点「启用模型」。勾号表示当前启用的条目。下次聆听时两条规划通道同时使用该配置，无需重启。

| 接口协议 | 自动补全的路径 | 推理参数 |
| --- | --- | --- |
| 兼容 Chat Completions | `/chat/completions` | `reasoning_effort` |
| [OpenAI Responses](https://developers.openai.com/api/docs/guides/reasoning) | `/responses` | `reasoning.effort` |
| [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/effort) | `/messages` | `output_config.effort`，选档时同时请求自适应思考 |
| [DeepSeek Chat](https://api-docs.deepseek.com/guides/thinking_mode/) | `/chat/completions` | `reasoning_effort`，`none` 会关闭思考 |

完整路径不会重复补全。服务需要兼容所选协议、流式响应及 JSON 动作格式。保存设置不会发送测试请求，也不会验证指定模型是否支持某个档位。更换服务后会继续使用当前会话的上下文。如需隔离，在再次聆听前点「清空记忆」。

## 语音识别

在「模型设置」左下角选择「语音识别」。默认在本机转写，不依赖云端语音账户。可切换到火山引擎并填写独立的语音密钥，保存后下次聆听生效。切回本机模式会停止向语音服务发送音频，可以单独移除语音密钥。转写结果仍会交给已启用的规划模型。

## 边听边操作

- 启动和暂停后，Terra 会提前加载一份全新的本机识别器，不打开麦克风、不连接语音云服务。空闲约 5 分钟后释放。点击聆听并通过权限、模型和录制检查后，麦克风与识别器并行启动。浮窗显示「已开麦」就可以开始说话。识别器就绪前会暂存开头的声音，手动接管会取消之前的待处理指令，暂停会清空待处理音频。如果识别器超过约 25 秒仍未就绪，会暂停并提示重试。
- Terra 直接采集系统默认麦克风的声音，转为 16 kHz 单声道后送入识别器。扬声器外放和周围人声可能被麦克风拾取。
- 本机保留用于识别的麦克风音频和连续屏幕视频。启用火山引擎后会和本地 X-ASR 同步识别，本机临时文字可启动推理。语音按 64 ms 分包，主识别器返回支持这段内容的中间结果后就能执行，不要求用户先说完。缺少火山凭据、断线或最终转写超时会回退本机识别。
- Mac 上的 ScreenCaptureKit 按最高 60 fps 采集活动显示器，只保留最新画面。实际帧率取决于显示器刷新率、画面变化与系统负载。每轮规划从流中取清晰画面，长边最多 1440 像素，附指针坐标。选择屏幕时即使拿不到常规应用窗口，也能使用鼠标所在显示器。Terra 接收按需提取的图像，连续视频保存在本机。
- 本地 MiniCPM-o 4.5 在说话时编码 16 kHz 音频与对齐的屏幕帧。Mac 送入长边最多 1440 像素的 JPEG，模型内部继续使用单张概览。前 6 秒在模型跟得上时每 0.5 秒取一帧，之后每秒取一帧。首尾单独取样，重复画面会跳过。Windows 保留 640 × 480 以内的预览。语句结束后生成的摘要可补充后续规划。摘要延迟或不可用时，Terra 仍可以用识别文字和最新画面操作。面板启动时预热本机模型，此时不开麦、不录屏。
- 桌面版由所选模型决定下一步。桌面入口只给它一套鼠标键盘操作，包括移动、点击、双击、右击、滚动、沿路径拖动、组合键和 Unicode 输入。没有按网站、应用或绘图需求分流。模型可以等待画面、回忆、询问缺失信息或报告结果。
- Mac 使用官方 Sol 接口时，听到“打开”“打开一个”等不完整的开头会先等目标出现，避免提前占满两路请求。最终转写不受这项筛选影响。空闲时优先复用已建立的连接。
- 语音、画面和推理同时推进。说话期间允许两个前后相接的转写片段并行规划，只有一个计划能控制鼠标键盘。更完整的识别结果可以抢先接手，旧计划的迟到动作会被丢弃。多个中间结果会产生额外的 API 请求和费用。完整的动作一到就按顺序交给系统，不等整批返回。改口时可取消过期计划，下一轮会看到已发出的操作并重看屏幕。越短的指令越可能在说完之后才看到动作，具体取决于识别和模型延迟。
- 连续拖动会经过每个指定拐点，并给系统留出接收鼠标事件的时间。完成后，对比交互区域的像素和拖动轨迹附近的变化。覆盖偏低会适当降低后续拖动速度。部分交互只改变终点，覆盖率只作为反馈。
- 本轮任务保留近期画面和视觉模型选出的较好版本。模型同时参考当前全屏、变化区域和先前版本，选择继续、恢复、换方法或结束。发现操作反复回到同一画面时会提示换方法，多次无效的相同输入会被拦下重新规划。只有真实系统操作可以恢复结果，无法直接把记住的画面写回应用。
- 如果最终转写修正了已执行操作的前文，视觉模型会在同一窗口对照本次指令开始时的画面和已发出的动作，优先修正误操作。可能有无法撤回的操作。
- 规划可跨多批持续进行，没有固定笔数或总轮次上限。目标进程已变、数据无效或返回中断时会重新观察。连续报错最多重试两次，输入结果不明时停止重发。最终转写后持续约 35 秒未观察到进展（高、极高和最高档为 125 秒）会停下。系统受保护界面、网站验证、网络和模型本身都可能影响完成率。

## 屏幕上的回复

花朵下方的状态条显示转写和操作状态。长文按完整行分页，点下方的左右箭头翻页。右键小花，选择「查看回复」可以找回已关闭的内容。回复历史最多保留 20 条，退出或清空记忆后清除，已有日志和回放不受影响。

### macOS 2.0.4 测试版

- 闲聊、道谢和暂停聆听时，报告保留在当前页，简短回应另起一条气泡。说「收起报告」可隐藏回复。发出新任务时，Terra 会在执行操作前收起旧报告，新的问答结果会替换旧内容。也可以说「保留这份报告，再帮我……」。
- 每行文字独立成一条气泡。收到完整结果后，Mac 让圆点沿文字展开、拉出再分离。开启系统「减少动态效果」时直接显示全文。移入气泡上方的操作区，可以切换历史、复制整条回复、折叠或关闭。展开后回到原页。
- 模型在同一次回复中选择位置、底色、正文色、标题色、字体和字号。可用字体包括系统字体、圆体、衬线体和等宽字体，字号为 14–24 磅。Mac 会校验文字对比度，在颜色过近时自动调整。
- 视觉模型用当前全屏图像的左上角像素坐标指定气泡起点 `origin`，用 `focus` 标记需要避开的内容。Mac 按实际换行后的尺寸调整位置，尽量避开正文、鼠标、控制面板和正在阅读的报告。使用本机识字、坐标失效或窗口变化时，Mac 根据可用画面和屏幕边界选位。
- 选位复用已有视频帧，不增加采集请求或云端调用。`reply_placed` 记录显示器、窗口在 AppKit 全局坐标里的位置和大小，以及是否分析画面、是否使用目标区域。发给模型的桌面视频流排除 Terra 的窗口，本机回放保留实际显示的画面。

Windows 2.0.3 沿用原有浮卡。继续说话、开始操作和暂停都会保留回复，回看历史或翻页时新回复不会打断阅读。

## 会话与数据

模型和语音识别分别使用用户在 Terra 中配置的服务，云服务会消耗对应账号额度。

- 仅在启用火山引擎时，语音活动检测选出的语音段、部分前文和热词会发往火山引擎，可能包含环境声。每句本地分段约 30 秒，可连续说多句。识别上下文会从整个会话选取最近和相关内容，按[火山接口的上下文要求](https://docs.volcengine.com/docs/doubao-voice/hot-words-and-context?lang=zh)控制单次请求大小。详见 `asr_context` 与 `asr_fallback` 事件。
- 转写、任务上下文、动作记录、可用的本机摘要和活动显示器画面（本机识字模式为屏幕文字及位置）会发给当前选择的模型服务商。画面可能包含其他窗口、通知、聊天、账号等敏感信息。请在合适的桌面和环境下开启。
- 暂停和手动接管保留本次会话，包含指令、追问、操作与反馈。Terra 每轮收到近期上下文和早期索引，可以按编号回看。退出或清空记忆后不会从回放自动恢复，磁盘上的调试文件仍会保留。

## 调试和回放

应用版的数据目录是 `~/Library/Application Support/Terra/`，右键花朵或程序坞图标选「打开日志文件夹」即可查看。每次开始到暂停都会在 `recordings/` 生成一份本机记录，原始事件保存在同级的 `voice.jsonl`。开发版和之前的记录保留在项目 `.debug/`，下面的终端命令以开发版为例。请将整个目录视为敏感信息。暂停后在右键菜单点「回放日志」，或用「查看日志.command」浏览历史记录。

- `replay.html` 可按时间查看语音、规划、操作、屏幕画面和错误，需和媒体文件放在同一目录。
- `display-*.mp4` 记录各显示器和光标，H.264 最高 24 fps。`mic.wav` 为送入识别器的 16 kHz 单声道麦克风音频，不含独立的系统音轨。`mic_open` 记录麦克风启动回执，`ready` 中的 `prewarmed` 和 `bufferedMs` 用于排查识别器预热和启动等待。
- `events.jsonl` 的 `starting.planner`、`live_plan` 和 `model_input` 记录所选服务商、模型、推理档位和屏幕输入方式。文件还保存中间转写、最终转写、规划与动作回执。`frame-*.jpg` 保存本地取样的画面。`live_plan` 是说话中开始规划，`dispatch` 是发出输入，`native_return` 代表系统已接收，实际效果需核对随后的画面。`visual_assessment` 记录每次比较和保留的版本，`observation` 包含区域变化和轨迹覆盖，`reconcile` 标明需要核对的旧识别结果。`speech_final.leadMs` 相对最终转写，`speechLeadMs` 相对本机语音检测估计的尾音，正数代表提前，负数代表滞后。尾音时间会受设备缓冲和语音检测误差影响。判断是否真的早于话音结束，请对照录音。
- 要查首次响应，在同一条请求、同一轮规划中查看 `stream_end.firstTextMs`（开始请求到第一个非空文本片段，非流式时可能为空）和 `decision.firstDecisionMs`（开始规划到首个通过校验的决策，可能是等待）。要测说完到开始操作的延迟，用同一请求的第一次 `dispatch.ms` 减去 `speech_final.voiceEndMs`。这些值都以毫秒为单位。
- `tail -f .debug/voice.jsonl` 实时查看原始事件。可选 Node.js 工具 `npm run logs -- --follow` 提供格式化显示，`npm run logs -- --request 3 --json` 查最新进程的第 3 条请求。快捷索引 `.debug/voice.jsonl` 达 4 MiB 轮换并保留上一份。各段录制不自动清理，磁盘可用空间低于 1 GiB 时停止。清理请先退出，再按需处理整个 `.debug` 目录。

## 桌面结构与 Windows 适配

- `src-tauri/` 负责应用生命周期、菜单、快捷键和窗口。`desktop/` 是直接嵌入程序的本地 HTML、CSS 和 JavaScript。网页只处理公开配置和权限状态，输入新密钥后通过设置命令提交，无法读取已保存的密钥、原始屏幕帧或音频。
- `src-tauri/src/platform/mod.rs` 定义 `DesktopPlatform`。macOS 通过 `mac/app/TauriHost.swift` 接入进程内的 `libTerraPlatform.dylib`，原生浮窗保持非激活行为。录音录屏、屏幕识字、系统输入和钥匙串由原生层负责。`mac/Runtime.swift` 在显示设置前等待后端暂停和停止录制。应用和 Rust 后端分别通过控制和音频两个私有套接字通信。
- `src-tauri/src/platform/windows.rs` 负责 Windows 系统托盘、浮窗和进程管理。Windows 与 macOS 复用设置页、下载页、模型清单及 Rust 会话与规划逻辑。Windows 的 `win/native.py` 通过子进程管道接入麦克风、录屏、系统 OCR、键鼠和本机配置。MiniCPM 使用 CPU，自动选择通用或 AVX2/FMA 版本。

## 软件更新

右键小花或 Windows 托盘图标，选择「软件更新…」。默认启动时检查一次，之后每 6 小时检查一次。可以关闭自动检查，也可以随时手动检查。检查只访问 [GitHub Releases](https://github.com/Dylanmengzhou/sonderdive/releases) 的公开版本列表。发现新版时菜单会提示，点「下载新版」用默认浏览器下载对应的安装包。先退出旧版，再用原账户覆盖安装，已有完整的在线版模型可继续使用。

发布时在公开仓库创建正式 Release，标签用 `v主版本.次版本.修订号`（也接受不带 v 的数字版本）。上传对应平台的安装包，保留构建脚本生成的文件名，并建议附上同名 `.sha256`。例如发布 2.0.3 时使用 `v2.0.3` 和以下文件。

- `Terra-2.0.3-online-macOS-arm64.dmg`
- `Terra-2.0.3-online-Windows-x64-Setup.exe`

客户端从最近 30 条发布中选出包含本平台完整安装包的最高稳定版本。草稿、预发布、仅有源代码的发布和版本号不匹配的文件都会跳过。没有公开版本或检查失败时会显示原因。仓库公开本身不会发布安装包。

## 安装包

### Windows 11 x64 测试版

1. 只需分发 `dist/Terra-2.0.3-online-Windows-x64-Setup.exe`。适用于 Intel / AMD x64，建议 16 GB 以上内存，首次安装前至少预留 8 GB 磁盘空间，并为录制留出额外空间。此测试包未做 Windows 代码签名。可用 PowerShell 的 `Get-FileHash` 与同目录的 SHA-256 文件核对。
2. 退出正在运行的旧版，双击 EXE，按向导为当前账户安装。缺少 WebView2 时安装器会调用[微软安装程序](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution)联网补齐。完成后可从桌面或开始菜单打开 Terra。
3. 从 2.0.1 或 2.0.2 升级时，请在同一 Windows 账户下直接覆盖安装。已有完整模型会自动复用，保留接口、密钥、权限选择和回放。首次使用时点击「开始下载」。约 6.92 GB 的语音和 MiniCPM 模型来自 GitHub 和 Hugging Face，可暂停、续传和重试。程序会校验大小和 SHA-256。
4. 在 Terra 内分别允许麦克风、屏幕录制和键鼠控制，按提示配置自己的模型接口与密钥。麦克风无法打开时检查 Windows 的麦克风隐私设置与默认输入设备。选择「本机识别」时需要相应的 Windows OCR 语言包。
5. 在空白记事本中试用。点击小花或按 `Ctrl+Alt+空格` 开始和暂停，按 `Esc` 停止操作和录制。右键小花或托盘图标可打开模型、权限、日志和回放。浮窗可拖动，单击托盘图标可将它找回。

**聆听时会录音、录屏并直接操作前台窗口。** 截图或识别出的屏幕文字及对话上下文会发给选定的接口。请先关闭敏感页面，使用普通权限的测试窗口。Windows 版使用系统托盘和 WebView 浮窗，系统菜单、权限处理和回复展示与 Mac 原生面板有差异。测试时应在 Windows 真机上确认麦克风、多屏和缩放、OCR、手动接管及暂停，检查重启后无需再次下载。

程序安装在 `%LOCALAPPDATA%\Programs\Terra`。通过 Windows「已安装的应用」卸载会保留 `%LOCALAPPDATA%\Terra` 中的模型缓存（`models\v1`）、当前账户加密的配置（`library.dpapi`）、授权选择、日志及录制文件。日志与录制可能含有敏感内容，请勿直接转发。

从 2.0.2 起使用 Windows Graphics Capture 录制各显示器，单屏初始化失败时可尝试 DXGI 桌面复制。聆听时，Terra 会区分自动输入与手动接管，接管事件只记录按键、点击或滚动类别。使用辅助输入设备时请先确认能接管，必要时按 Esc 或点击小花暂停。

### macOS

打开 DMG，将 Terra 拖到「应用程序」，推出镜像后从「应用程序」打开 Terra。更新时先退出旧版，拖入后选择「替换」。首次使用时按提示授予麦克风、录屏与系统录音、辅助功能权限，并自行添加模型服务和密钥。调用在线接口仍需网络。

- **在线版** `Terra-2.0.5-online-macOS-arm64.dmg` 约 36 MB，含运行环境。第一次打开 Terra 时，点击「开始下载」从 GitHub 和 Hugging Face 下载约 6.92 GB 的语音与 MiniCPM 模型。建议预留 8 GB。可以暂停或退出，重新打开后点「继续下载」。连接失败时会自动重试，仍失败可检查网络后再点「重试」。
- **离线版** `Terra-2.0.5-macOS-arm64.dmg` 直接包含模型，首次启动无需下载模型。

在线版把每个用户的模型保存在 `~/Library/Application Support/Terra/models/v1/`。程序按 `src-tauri/src/models.json` 校验文件的大小和 SHA-256，全部通过后启动本机服务。更新和覆盖安装只替换应用，须保留上述缓存路径。每次启动先检查本地模型。即使校验标记丢失或版本变动，也会先在本机校验，文件完整就直接启动，不弹下载窗口。

在线版运行时每 0.5 秒检查文件信息。模型被删或检测到损坏时，Terra 会暂停聆听、录制和电脑操作，显示需要修复的模型。点「修复模型」会先复查已有文件，仅下载缺失或损坏的资源。语音识别的四个文件共用一个压缩包，需要一起修复。修复后手动恢复聆听。

离线版使用应用包内的模型。离线版换成在线版且没有独立缓存时需要重新下载。

这个版本要求 Apple 芯片和 macOS 26 或更高版本。当前构建用于本机测试，应用为本机临时签名，安装包和镜像没有 Developer ID 签名或 Apple 公证。向其他设备分发前需为应用及其嵌套代码、安装包和磁盘镜像完成发布签名和公证，并在目标机器上验证。

## 构建与验证

### 从 macOS 构建 Windows 在线安装包

准备 Node.js 22+、近期稳定版 Rust、Xcode 命令行工具及 Homebrew，在项目根目录运行以下命令。

```sh
brew install python@3.12 mingw-w64 makensis sevenzip
rustup target add x86_64-pc-windows-gnu
npm run package:win
cd dist && shasum -a 256 -c *Windows-x64-Setup.exe.sha256
```

`win/package.sh` 在 `src-tauri/target/windows-build` 下单独准备 CMake、Ninja、嵌入式 Python 和 Windows 运行库。可用 `TERRA_WINDOWS_BUILD` 指定其他构建缓存目录。打包会校验 `win/runtime.json` 中的依赖和 WebView2 引导程序，编译两种 CPU 工作进程，最后生成 NSIS 安装程序并检查压缩数据。微软更新引导程序时，需要核对新版来源和摘要后更新 `win/stage.py` 中的校验值。

安装后可从 Windows 项目根目录的 PowerShell 验证随包运行库。以下测试使用临时配置和合成画面，不读取个人密钥、不采集桌面或麦克风。

```powershell
& "$env:LOCALAPPDATA\Programs\Terra\runtime\python.exe" -I -X utf8 -B win\verify.py
```

### macOS 构建与通用测试

构建桌面应用需要 Apple Silicon Mac、macOS 26+、Xcode 命令行工具、近期稳定版 Rust 和 uv。在项目目录运行 `bash voice/setup.sh` 准备语音环境，并按 [MiniCPM 说明](minicpm/README.md) 编译本机音视频服务。在线打包只需运行环境和已编译的服务，离线打包还需要完整的语音和音视频模型。桌面入口无需打开 MiniCPM 网页。

Mac 帧率测试用 `npm run test:fps`。需先编译当前版本的 MiniCPM 服务、准备本地模型和 macOS 的 Tingting 中文语音，并为终端开启录屏权限。采集测试只包含自建动画窗口。模型测试用合成画面和样本音频，先分四轮测 120 帧的编码吞吐，再用实时音频时钟测抽帧和摘要延迟。无需麦克风或云端接口。

- 退出已运行的 Terra 后，执行 `./mac/run.sh`、`npm start` 或 `npm run draw` 从源码启动。三者均构建并启动 Tauri 主进程，使用项目内的 Rust 后端和模型。开发版的日志和回放在项目的 `.debug/` 下。
- `npm run build:desktop` 单独编译 Tauri 主程序及当前平台适配层。`npm run build:mac` 同时编译后端和旧版测试工具。`mac/build.sh` 保留的独立 Swift 桥供回归测试使用，不参与桌面应用打包。
- `npm ci` 和 `npx playwright install chromium` 后运行 `npm run test:desktop`，检查下载窗口、断点续传、校验失败、Tauri 命令访问范围、模型和语音设置、密钥隔离及权限页。测试使用临时数据。`npm run test:panel` 用模拟状态检查 Mac 浮窗、菜单位置和按钮操作。
- 如需测试真实下载源，可指定独立的测试缓存目录并执行 `TERRA_TEST_CACHE="$PWD/.debug/download-test" cargo test --locked --release --manifest-path src-tauri/Cargo.toml real_downloads -- --ignored --nocapture`。空目录首次运行会下载约 6.92 GB，已存在的部分文件可以续传。

安装应用前，准备好上面的语音和 MiniCPM 环境，退出 Terra，再运行 `bash mac/package-app.sh` 或 `npm run package:mac`。也可以指定已存在的父目录，例如 `bash mac/package-app.sh "$HOME/Applications"`。脚本会在目标磁盘构建、进行本机签名并验证，再整体替换旧版应用。当前内置的 Python 运行库要求 macOS 26.0 及以上。应用包含约 6.6 GiB 的运行文件和模型，不包含个人数据或密钥。此构建用于本机，未作 Developer ID 签名和公证。

运行 `npm run package:dmg` 或 `npm run package:online` 生成在线版拖拽安装镜像。需要随包提供模型时运行 `npm run package:offline`。打包时用 pip 将生成 Finder 布局所需的依赖装入临时目录。脚本会挂载并验证镜像、应用签名和语音运行库，在 `dist/` 输出 DMG 和校验文件。验证在线版校验和可运行

```sh
(cd dist && shasum -a 256 -c Terra-2.0.5-online-macOS-arm64.dmg.sha256)
```

- 打包时自动检查权限状态变化、模型选择和凭据隔离、中英文屏幕文字识别、长连接通信和浮卡位置。用模拟权限检查旧版独立桥的原生窗口和浮窗可运行 `swiftc -swift-version 5 -parse-as-library mac/{PanelOrb,ReplyPlacement,ReplyBubbles,ReplyCard,Permissions,PermissionWindow,Panel,app/tests/PermissionWindowTest}.swift -o mac/bin/test-permissions && mac/bin/test-permissions`。
- `npm run test:reply` 用模拟画面检查 Mac 原生气泡、闲聊保留、分页和历史。加上 `-- --preview` 可放慢演示。以下命令用本机 HTTP 服务模拟四轮模型回复，并将 Rust 后端的结果送进原生窗口，全程无需 API 密钥、麦克风或录屏权限。

```bash
events="$(mktemp)"
cargo test --locked --manifest-path backend/Cargo.toml --lib mac_bubbles_from_loopback_responses -- --nocapture | sed -n 's/^TERRA_REPLY //p' > "$events"
npm run test:reply -- --replay "$events" --preview
```

- 需要云服务的开发测试和旧版命令行实验使用显式环境变量 `TERRA_OPENAI_API_KEY` 和 `TERRA_VOLC_API_KEY`，分别用于 OpenAI 和火山语音。正式应用不会从环境变量读取密钥。请勿将密钥写入源码或提交到仓库。
- `cargo test --locked --manifest-path backend/Cargo.toml --test reply -- --ignored --nocapture` 使用合成色块和文字问题验证 Sol 的目标定位，消耗云端额度。不会访问桌面或麦克风。
- `cargo test --locked --manifest-path backend/Cargo.toml` 运行 Rust 离线测试和 Swift 无界面通信测试，需先构建原生程序。
- `cargo test --locked --manifest-path backend/Cargo.toml --lib desktop::fixture::synthetic_session -- --ignored --nocapture` 使用系统合成中文和测试图片，调用真实火山识别、Sol 和本地 MiniCPM，消耗云端额度。测试进程只连接模拟桌面，不访问实际麦克风、屏幕和鼠标。
- JavaScript 旧版对照测试、浏览器实验和日志命令仍可选用，需要 Node.js 22.16+ 和 `npm ci`。以下 npm 测试不覆盖 Rust 桌面主流程。
- `npm test`、`npm run test:computer-input`、`npm run test:frames` 检查离线逻辑和输入事件。
- `npm run test:computer-native` 在空闲的 Mac 上打开独立窗口，实测真实拖动、打字、按键和录屏。需要 FFprobe。加 `-- --precision` 可测 12 × 12 点闭环。临时录屏在测试后删除，不开麦、不调用云端。
- `npm run test:computer` 将合成中文按原速送入识别器和 MiniCPM，让真实 Sol 操作无头浏览器里的隔离白板。可用 `npm run test:computer -- '语音内容'` 更换指令，或加 `-- --form` 验证在表单中途改口后实际勾选的项目。需 Chromium、FFmpeg、本机中文语音和云端额度。测试验证落笔时机、有效像素及音视频输入，图形是否符合指令需看成图。`TERRA_TEST_CAPTURE=1` 会保存 `.debug/computer-check.png`。
- `npm run test:volc` 单独验证云端识别。旧版浏览器实验见 [BROWSER.md](BROWSER.md)，历史测试中的专用工具和确认流程不参与桌面入口。
