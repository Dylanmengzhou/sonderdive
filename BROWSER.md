# Terra Runtime

独立的 macOS 看屏操作实验。启动后在下方输入目标，回车提交。例如「创建一张绿色便笺，标题为周末，正文写周六骑车，然后保存」。点目标框可中断并改写，按 Esc 或点停止可取消。已执行的动作不会回滚。便笺只存在于窗口内，关闭后清空。

## 运行

本机已准备好依赖，执行以下命令可打开旧版沙箱示例。

```sh
cd /Users/dylanmengzhou/Developer/terra-runtime
npm run demo
```

- `npm run demo -- --file switches.html` 打开另一个测试界面，可以试「只开客厅和书房的灯」。也可指定自己信任的、无需联网的单文件 HTML。只允许内嵌脚本、样式和 data 图片。
- `npm test` 跑本地测试，不调用模型。`TEST_HEADED=1 npm test` 在可见窗口检查指针偏移。
- `npm run smoke -- --show` 走真实输入栏、API 和点击，独立断言已保存的内容和颜色。去掉 `--show` 切到无头模式。会消耗 API 额度。
- 在其他机器上安装需要 Node.js 22+、`npm ci` 和 `npx playwright install chromium`，以及相同格式的本机密钥配置。

## 最小运行时

1. `screen.js` 打开独立 Chromium 会话，目标界面放在 960×540 的沙箱 iframe 内。没有系统级输入权限要求。模型只能看到操作区，不能看到下方控制栏。坐标操作会校验实际指针落点。
2. `loop.js` 在任务期间每 200 ms 尝试采样，最多同时采集一帧。每轮发一张图，推理期间在本地追踪画面版本。动作批次开始前重新采样，如果版本变化则丢弃旧决策。会持续动画的页面可能耗尽轮数。批次内最多 4 步，步骤之间检查取消信号，不逐步重新推理。
3. `terra.js` 只读 ~/.sonder/settings.json 的官方 OpenAI provider 密钥，直连官方 Responses API，固定 gpt-6.1-terra，store=false。每轮发送目标、操作区截图和最近最多 8 个动作（包括所输入的文字）。请勿放入敏感信息。每个目标最多 8 次请求，单次限时 18 秒，最多 480 输出 token。取消无法退回服务端已经处理的消耗。
4. `main.js` 串行切换目标，取消旧请求和待执行动作。终端输出帧摘要、调用延迟、用量和动作，输入文字只记长度。日常任务以模型基于画面的判断为准。仅测试代码读取便笺内部保存状态。

公开 [Terra 模型接口](https://developers.openai.com/api/docs/models/gpt-6.1-terra) 的输入是文字和图片。此版本尚未接入原生音视频流、麦克风、任意网站或系统桌面。可用 macOS 自带听写在目标框输入文字。
