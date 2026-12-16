# 本机识别与语音分段

Terra 主程序默认使用[火山引擎流式识别](../README.md#火山引擎流式识别与长会话)，此处的 Python 进程负责本机分段和备用识别。主程序使用 `--clock --fast-clock --no-preview`，每 2048 个采样点报告一次已读取的位置，让云端按 128 毫秒一包跟进，并保持与 MiniCPM 使用同一个原声时钟。单独运行下面的 Python 测试只使用本机。

在项目根目录执行 `voice/setup.sh`。安装脚本使用 uv、本地 Python 3.12 和带 SHA-256 校验的模型，虚拟环境与模型均在此目录。首次安装需要联网。运行时使用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models) 提供的中英双语 [X-ASR](https://github.com/Gilgamesh-J/X-ASR) 160 ms int8 和 [Silero VAD](https://github.com/snakers4/silero-vad)。160 ms 是模型的块大小，完整语音指令的响应还包含端点检测、推理与动作时间。

`voice/.venv/bin/python voice/asr.py` 从标准输入连续读取单声道 16 kHz PCM16LE。无需 WAV 头，静音期间请继续送入采样。ASR 进程只在内存中处理语音。标准输出是逐行 JSON。

- `ready` 表示模型就绪。
- `onset` 表示检测到语音，噪音也可能触发。
- `partial` 的 `text` 是整段临时结果，后续可以变动。
- `final` 的 `text` 是一次完整结果。未识别出文字则改发 `empty`。
- 关闭标准输入会尝试输出当前未完句。用户主动停止时，主控程序应丢弃未完结果。

运行 `voice/.venv/bin/python voice/benchmark.py` 可用系统中文合成语音进行实时回放测试。以每次 20 ms 投递，分别记录起声检测与相对合成音频结束时间的最终文本延迟。该测试无需麦克风，不测试桌面控制。真实人声、混合语言和环境噪声可能造成误听，停顿也可能将一句话切成两条指令。

## 部分转写与计时

除 `ready` 外，每条事件都带 `audioMs` 和 `flushing`。前者以本句 `onset` 为零点，按已读真实 PCM 样本计时，不含预卷、内部补零、传输及计算耗时。`flushing: true` 表示本批即将或已经给出 `final` 或 `empty`，不应再为同批的部分文本启动预取。

每条 `partial` 都带 `speculative`。主流为 `false`。为了更早得到首个短语，另一个共享模型权重的独立流只跟随每句开头最多 2560 ms。音量短暂降低时，副流独立补入静音，最多发一条 `speculative: true` 的候选。主流音频、360 ms 静音阈值和最终识别路径不变。无停顿的长句、嘈杂环境或预测与已有主流前缀冲突时可能没有候选。预测可能有误，后续主流文本也可能更短，只能用来准备可取消的工作。主流稳定的 `partial` 可触发有限的提前导航。确认、停止、键入和提交只由完整指令处理。

- `voice/.venv/bin/python voice/asr.py --no-preview` 关闭副流，保留事件计时。
- `voice/.venv/bin/python voice/partial_benchmark.py` 用同一批短句和长句合成音频各回放两次，对比首个目标前缀的实际到达时间，核验主流全部事件及音频时间完全相同。`leadMs` 为首次命中该短语相对基线提前的毫秒数。`beforeWavEndMs` 为在整句 WAV 结束前提前的时间，负值表示已说完。`finalLagMs` 为最终文本相对 WAV 结束的延迟。这些均包含本机计算，不含桌面决策或动作执行。
