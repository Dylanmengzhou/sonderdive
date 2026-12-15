# MiniCPM-o 4.5 本机试用

双击「启动 MiniCPM.command」，打开 [本机页面](http://127.0.0.1:19745/)。必要时在浏览器与 macOS 中允许麦克风或屏幕录制。页面关闭后服务仍在，最后一次请求结束 5 分钟后自动释放模型，下一次使用会重新加载。双击「停止 MiniCPM.command」可退出服务。

- 点「运行示例」可用模拟窗口和合成语音测试。A 与 B 只换画面，A 与 C 只换语音。可点击音频控件听原问题。问题文字显示在页面上，模型只收到音频和画面。
- 点「选择窗口」，选要看的应用，必要时在预览里拖动框选文字区域。点「开始说话」，说完再点一次。也可按住说话后松开。麦克风首次授权时建议点按。只问语音问题可跳过选窗口。
- 说话期间每秒送入一段音频和一张画面，完全相同的连续 JPEG 只编码一次。画面缩放至 640 × 480 以内，录音最长 12 秒。停止后才开始生成文字，计时表示录音结束到显示首段文字和完整回答的时间。示例为整段提交，计时从提交开始。
- 每轮独立。不合成声音，不操作电脑，不发送消息。小字、相似名字和画面切换可能导致误读。请核对原画面。窗口高速变化时，视觉处理可能落后于录音。

## 数据与运行方式

本目录和原有 Terra、Sonder 的启动入口与配置分开。模型为 [OpenBMB GGUF](https://huggingface.co/openbmb/MiniCPM-o-4_5-gguf) 的 Q4_K_M 主模型和 F16 视觉、音频编码器，权重约 6.32 GiB。使用 [llama.cpp-omni](https://github.com/OpenBMB/llama.cpp-omni) 和 Metal。本机运行不需要 API 密钥。

服务仅监听 127.0.0.1:19745。模型通过标准输入输出连接，不另外开启 HTTP 端口。窗口与声音由用户授权，停止录音时关闭共享和麦克风。原生编码器需要文件路径，因此每次请求在系统临时目录写入私有 WAV/JPEG，编码完成后删除。若强制终止进程或系统崩溃，可能留下临时文件。页面保留上次输入用于回放，刷新可清除。服务日志只用于排查启动故障，不保存用户录音或截屏。

## 在本目录复现

现有安装可直接运行。重新构建需要 Apple Silicon、Xcode 命令行工具、CMake、Ninja、Node.js 22.16+、Python 3.11+、上级目录的 ws 与 Playwright 依赖、Chromium 和 macOS Tingting 语音。下载和编译阶段需要联网。

```sh
python3 fetch.py
bash build.sh
node sample.js
"./启动 MiniCPM.command" --background
node verify.js --paced
node browser-check.js
node desktop-check.js --fixture
node browser-check.js --crop
```

verify.js 按实际时长送入合成语音，记录停下前已处理的段数、首段文字等待和回答完成时间。browser-check.js 在隔离的 Chromium 页面里模拟音频与窗口源，实际调用本地推理。desktop-check.js 不加参数时测两个不同尺寸的模拟聊天窗口。它使用严格的文字匹配，整窗缩小时可能报错，保留失败结果便于评估小字识别。
