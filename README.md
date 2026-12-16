# Terra Voice

在「应用程序」双击 **Terra**，或者按 `⌘空格` 搜索 Terra。启动后屏幕上方只显示花朵和状态条。点击蓝色花朵或状态条开始聆听，看到「正在聆听」即可说话。再点一次会暂停。`⌃⌥空格` 切换监听，`Esc` 停止当前动作并暂停录音录屏。点 × 收到菜单栏，点程序坞图标可再次展开。右键花朵可切换模型、打开日志文件夹、查看回放、清空记忆或退出。

`/Applications/Terra.app` 内置 Swift 面板、Rust + Tokio 后端、本地 Python 语音识别和 C++ MiniCPM。Swift 管理应用生命周期、录音录屏、屏幕帧和系统输入，启动内置 Rust 后端，通过两条独立的 Unix 套接字交换控制消息和音频。Rust 负责语音流、会话、云端通信、视觉比对、调度与回放。日常启动无需终端、源码或 Node.js。

旧的两个「启动 Terra」快捷脚本优先打开已安装的应用。开发时请先退出应用，运行 `./mac/run.sh` 从源码启动。开发版由 Rust 启动 Swift，通过标准输入输出传递命令和事件，文件描述符 3 传递音频。`npm start` 和 `npm run draw` 也是开发入口。

**开启语音后，Terra 会直接操作当前 Mac，不再逐步请求确认。** 包括键入、按回车和点击界面上的按钮。语音识别、模型和落点都可能出错，已经完成的操作不一定能撤回。手动按键、点击或滚动可以接管，监听会保留。需要彻底暂停请按 Esc。macOS 仍需开放麦克风、辅助功能、屏幕录制权限。

## 权限设置

启动时，Terra 会核对麦克风、录屏与系统录音、辅助功能三项权限。缺少任意一项时，花朵置灰并提示「待授权」，暂不加载内置后端。点灰色花朵或锁图标会显示权限窗口。点对应的「去设置」可以进入系统设置的具体页面。第一次点麦克风时，macOS 会先询问是否允许使用。

点「稍后设置」、红色关闭按钮或按 Esc 可暂时收起权限窗口。点灰色浮窗或程序坞图标即可回来。Terra 每两秒自动检查，也可以点右上角刷新。如果系统要求重启，请按系统提示操作。升级后若开关已开启却无法使用，点「授权遇到问题？」查看重新添加应用的方法。Terra 不会自动删除旧授权。

运行中撤销任一权限会暂停操作、尝试保存当前回放并显示权限窗口。三项都可用后窗口自动收起，回到待机，点花朵才能开始或继续。

## 更换模型

右键花朵或程序坞的 Terra 图标，选择「模型设置…」。缺权限时也能设置。打开设置会先暂停语音、保存本机回放。选择服务商、模型和推理强度，点「保存」，下次开始聆听时生效，无需重启。两条并行规划通道共用本次选择。切换后保留当前会话，若不想把旧上下文发给新服务商，可在再次聆听前先点「清空记忆」。

- 默认沿用 GPT-6.2 Sol 和低档推理。OpenAI 走 Responses，DeepSeek 走 Chat Completions，Claude 走 Anthropic Messages。三家使用各自的官方 HTTPS 接口和密钥。无可用凭据时打开设置，不会改用其他服务商。
- 可选预设模型或自定义官方模型 ID。自定义模型需要支持图像输入、流式输出以及对应的 JSON 输出方式。「默认」让服务商选择推理强度。低档适合快速操作，高档可能更慢、消耗更多。各服务商的可选档位见 [OpenAI](https://developers.openai.com/api/docs/guides/reasoning)、[DeepSeek](https://api-docs.deepseek.com/guides/thinking_mode/) 和 [Claude](https://platform.claude.com/docs/en/build-with-claude/effort)。
- [DeepSeek Flash 支持图像，V4 Pro 只支持文字](https://api-docs.deepseek.com/quick_start/pricing/)。V4 Pro 使用 Mac 的 Vision 从同一帧中识别文字和位置，再连同任务上下文发送。涉及颜色、插图和无文字图标时，优先使用支持图像的模型。所有模式的本机录屏、录音和回放保持不变。
- 密钥可选择从 Sonder 读取，或在密码框中输入并保存到本机钥匙串。只匹配当前服务商的唯一官方凭据，包括 DeepSeek 官方的 Anthropic 兼容入口。第三方网关密钥不会发给官方接口。偏好设置中只保存服务商、模型、档位和密钥来源。

## 边听边操作

- 本机保留麦克风原声和连续屏幕视频。火山引擎和本地 X-ASR 同步识别，本机临时文字可启动推理。语音按 64 ms 分包，主识别器返回支持这段内容的中间结果后就能执行，不要求用户先说完。缺少火山凭据、断线或最终转写超时会回退本机识别。
- ScreenCaptureKit 持续采集活动显示器，最高 12 fps。每轮规划从流中取清晰画面，长边最多 1440 像素，附指针坐标。选择屏幕时即使拿不到常规应用窗口，也能使用鼠标所在显示器。Terra 接收按需提取的图像，连续视频保存在本机。
- 本地 MiniCPM-o 4.5 在说话时编码 16 kHz 音频与对齐的屏幕帧，画面缩至 640 × 480 以内。语句结束后生成的摘要可补充后续规划。摘要延迟或不可用时，Terra 仍可以用识别文字和最新画面操作。面板启动时预热本机模型，此时不开麦、不录屏。
- 桌面版由所选模型决定下一步。桌面入口只给它一套鼠标键盘操作，包括移动、点击、双击、右击、滚动、沿路径拖动、组合键和 Unicode 输入。没有按网站、应用或绘图需求分流。模型可以等待画面、回忆、询问缺失信息或报告结果。
- 语音、画面和推理同时推进。说话期间允许两个前后相接的转写片段并行规划，只有一个计划能控制鼠标键盘。更完整的识别结果可以抢先接手，旧计划的迟到动作会被丢弃。多个中间结果会产生额外的 API 请求和费用。完整的动作一到就按顺序交给系统，不等整批返回。改口时可取消过期计划，下一轮会看到已发出的操作并重看屏幕。越短的指令越可能在说完之后才看到动作，具体取决于识别和模型延迟。
- 连续拖动会经过每个指定拐点，并给系统留出接收鼠标事件的时间。完成后，对比交互区域的像素和拖动轨迹附近的变化。覆盖偏低会适当降低后续拖动速度。部分交互只改变终点，覆盖率只作为反馈。
- 本轮任务保留近期画面和视觉模型选出的较好版本。模型同时参考当前全屏、变化区域和先前版本，选择继续、恢复、换方法或结束。发现操作反复回到同一画面时会提示换方法，多次无效的相同输入会被拦下重新规划。只有真实系统操作可以恢复结果，无法直接把记住的画面写回应用。
- 如果最终转写修正了已执行操作的前文，视觉模型会在同一窗口对照本次指令开始时的画面和已发出的动作，优先修正误操作。可能有无法撤回的操作。
- 规划可跨多批持续进行，没有固定笔数或总轮次上限。目标进程已变、数据无效或返回中断时会重新观察。连续报错最多重试两次，输入结果不明时停止重发。最终转写后持续约 35 秒未观察到进展（高、极高和最高档为 125 秒）会停下。系统受保护界面、网站验证、网络和模型本身都可能影响完成率。

## 屏幕上的回复

- 花朵下方的状态条显示转写和操作状态。正式回答、追问、执行结果显示在独立浮卡里，长文可以滚动。左上角的 × 只关闭回复。下一次开口、开始执行、暂停或收起面板时，旧回复会让开。
- 如果问题指向屏幕里的具体对象，模型可在同一次回答里附上当前画面的目标矩形 `focus`。本机优先在它旁边找空地。泛问、坐标越界或活动窗口已经改变时，忽略这个矩形。
- 浮卡复用屏幕视频流里的最新画面，按局部对比度估算整张卡片覆盖的文字和图像密度，避让问题目标、控制面板和鼠标。画面过满时尽量减少覆盖。没有可用画面时按可见屏幕和已知障碍物选位。定位不会增加采集请求或云端调用。
- `reply_placed` 记录显示器、卡片在 AppKit 全局坐标里的位置和大小，以及是否分析了画面、是否使用目标区域。回放仍保留用户实际看到的画面。送进模型的桌面视频流按进程排除 Terra 的窗口。

## 会话与数据

本项目独立运行，只读本机 `~/.sonder/settings.json` 的官方模型提供方配置和 `speech.apiKey`。云服务会消耗对应账号额度。

- 语音活动检测选出的语音段、部分前文和热词会发往火山引擎，可能包含环境声。每句本地分段约 30 秒，可连续说多句。识别上下文会从整个会话选取最近和相关内容，按[火山接口的上下文要求](https://docs.volcengine.com/docs/doubao-voice/hot-words-and-context?lang=zh)控制单次请求大小。详见 `asr_context` 与 `asr_fallback` 事件。
- 转写、任务上下文、动作记录、可用的本机摘要和活动显示器画面（V4 Pro 为本地识别的文字及位置）会发给当前选择的模型服务商。画面可能包含其他窗口、通知、聊天、账号等敏感信息。请在合适的桌面和环境下开启。
- 暂停和手动接管保留本次会话，包含指令、追问、操作与反馈。Terra 每轮收到近期上下文和早期索引，可以按编号回看。退出或清空记忆后不会从回放自动恢复，磁盘上的调试文件仍会保留。

## 调试和回放

应用版的数据目录是 `~/Library/Application Support/Terra/`，右键花朵或程序坞图标选「打开日志文件夹」即可查看。每次开始到暂停都会在 `recordings/` 生成一份本机记录，原始事件保存在同级的 `voice.jsonl`。开发版和之前的记录保留在项目 `.debug/`，下面的终端命令以开发版为例。请将整个目录视为敏感信息。暂停后在右键菜单点「回放日志」，或用「查看日志.command」浏览历史记录。

- `replay.html` 可按时间查看语音、规划、操作、屏幕画面和错误，需和媒体文件放在同一目录。
- `display-*.mp4` 记录各显示器和光标，H.264 最高 24 fps。`mic.wav` 为 16 kHz 单声道麦克风原声，不含独立的系统音轨。
- `events.jsonl` 的 `starting.planner`、`live_plan` 和 `model_input` 记录所选服务商、模型、推理档位和屏幕输入方式。文件还保存中间转写、最终转写、规划与动作回执。`frame-*.jpg` 保存模型看到的画面。`live_plan` 是说话中开始规划，`dispatch` 是发出输入，`native_return` 代表系统已接收，实际效果需核对随后的画面。`visual_assessment` 记录每次比较和保留的版本，`observation` 包含区域变化和轨迹覆盖，`reconcile` 标明需要核对的旧识别结果。`speech_final.leadMs` 相对最终转写，`speechLeadMs` 相对本机语音检测估计的尾音，正数代表提前，负数代表滞后。尾音时间会受设备缓冲和语音检测误差影响。判断是否真的早于话音结束，请对照原声。
- `tail -f .debug/voice.jsonl` 实时查看原始事件。可选 Node.js 工具 `npm run logs -- --follow` 提供格式化显示，`npm run logs -- --request 3 --json` 查最新进程的第 3 条请求。快捷索引 `.debug/voice.jsonl` 达 4 MiB 轮换并保留上一份。各段录制不自动清理，磁盘可用空间低于 1 GiB 时停止。清理请先退出，再按需处理整个 `.debug` 目录。

## 构建与验证

使用 Apple Silicon Mac、macOS 15+、Xcode 命令行工具、近期稳定版 Rust 和 uv。在项目目录运行 `bash voice/setup.sh`、`bash mac/build.sh` 和 `cargo build --release --locked --manifest-path backend/Cargo.toml`。`./mac/run.sh` 在缺少编译产物或源码有更新时自动构建。本机音视频模型约 6.3 GiB，按 [MiniCPM 说明](minicpm/README.md) 在其目录下载与编译。桌面入口无需打开 MiniCPM 网页。

安装应用前，准备好上面的语音和 MiniCPM 环境，退出 Terra，再运行 `bash mac/package-app.sh`。也可以指定已存在的父目录，例如 `bash mac/package-app.sh "$HOME/Applications"`。脚本会在目标磁盘构建、进行本机签名并验证，再整体替换旧版应用。当前内置的 Python 运行库要求 macOS 26.0 及以上。应用包含约 6.6 GiB 的运行文件和模型，不包含个人数据或密钥。此构建用于本机，未作 Developer ID 签名和公证。

- 打包时自动检查权限状态变化、模型选择和凭据隔离、中英文屏幕文字识别、长连接通信和浮卡位置。用模拟权限检查真实窗口和浮窗可运行 `swiftc -swift-version 5 -parse-as-library mac/{PanelOrb,ReplyPlacement,ReplyCard,Permissions,PermissionWindow,Panel,app/tests/PermissionWindowTest}.swift -o mac/bin/test-permissions && mac/bin/test-permissions`。要在 Mac 上验证实际窗口的显示、滚动和关闭，在项目目录运行 `swiftc -swift-version 5 -parse-as-library mac/ReplyPlacement.swift mac/ReplyCard.swift mac/app/tests/ReplyCardTest.swift -o mac/bin/test-reply && mac/bin/test-reply`，需先用 `bash mac/build.sh` 创建目录。
- `cargo test --locked --manifest-path backend/Cargo.toml --test reply -- --ignored --nocapture` 使用合成色块和文字问题验证 Sol 的目标定位，消耗云端额度。不会访问桌面或麦克风。
- `cargo test --locked --manifest-path backend/Cargo.toml` 运行 Rust 离线测试和 Swift 无界面通信测试，需先构建原生程序。
- `cargo test --locked --manifest-path backend/Cargo.toml --lib desktop::fixture::synthetic_session -- --ignored --nocapture` 使用系统合成中文和测试图片，调用真实火山识别、Sol 和本地 MiniCPM，消耗云端额度。测试进程只连接模拟桌面，不访问实际麦克风、屏幕和鼠标。
- JavaScript 旧版对照测试、浏览器实验和日志命令仍可选用，需要 Node.js 22.16+ 和 `npm ci`。以下 npm 测试不覆盖 Rust 桌面主流程。
- `npm test`、`npm run test:computer-input`、`npm run test:frames` 检查离线逻辑和输入事件。
- `npm run test:computer-native` 在空闲的 Mac 上打开独立窗口，实测真实拖动、打字、按键和录屏。需要 FFprobe。加 `-- --precision` 可测 12 × 12 点闭环。临时录屏在测试后删除，不开麦、不调用云端。
- `npm run test:computer` 将合成中文按原速送入识别器和 MiniCPM，让真实 Sol 操作无头浏览器里的隔离白板。可用 `npm run test:computer -- '语音内容'` 更换指令，或加 `-- --form` 验证在表单中途改口后实际勾选的项目。需 Chromium、FFmpeg、本机中文语音和云端额度。测试验证落笔时机、有效像素及音视频输入，图形是否符合指令需看成图。`TERRA_TEST_CAPTURE=1` 会保存 `.debug/computer-check.png`。
- `npm run test:volc` 单独验证云端识别。旧版浏览器实验见 [BROWSER.md](BROWSER.md)，历史测试中的专用工具和确认流程不参与桌面入口。
