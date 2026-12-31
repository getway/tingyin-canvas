# 月之暗面 Kimi（厂商预置插件）

Kimi 长上下文对话，OpenAI 兼容。

- 厂商 id：`moonshot`；站点：https://api.moonshot.cn/v1, https://api.moonshot.ai/v1
- 策略：`openai-compatible`；只读探测：`GET /models`
- 能力：text；契约：moonshot-chat
- 预设型号（静态候选，未验证权限）：kimi-k2-0711-preview, moonshot-v1-128k

国内站 api.moonshot.cn 与国际站 api.moonshot.ai 的 Key 不互通；Kimi Code 订阅端点与按量 API 分开，配错会额外计费或 404。视觉是看图理解、不是生图，本包只声明对话。

**未实测声明**：本包按公开 API 契约编写（2026-12-23），未用真实 Key 在真厂商
实测。首次使用请先测连接、拉目录核对型号名，再小额试生成；端点/字段与厂商
最新文档不一致时改 `manifest.json` 的 contracts 即可，不用改主程序。

打包：`python scripts/pack_plugin.py examples/plugins/vendor-moonshot`，随包种子
安装走 `desktop/bundled-plugins/official.vendor-moonshot.zip`。包内不含任何 Key。
