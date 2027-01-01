# OpenRouter（厂商预置插件）

海外聚合：对话/生图/生视频一站式，目录元数据最全。

- 厂商 id：`openrouter`；站点：https://openrouter.ai/api/v1
- 策略：`openai-compatible`；只读探测：`GET /models`
- 能力：text, image, video；契约：openrouter-chat, openrouter-image, openrouter-video
- 预设型号（静态候选，未验证权限）：openai/gpt-4o-mini, anthropic/claude-sonnet-4, google/gemini-2.5-flash-image

/models 公开免 Key：拉到目录不等于 Key 有效，填 Key 后先测连接再生成。模型名 author/model 形，:free 等变体原样保留。

**未实测声明**：本包按公开 API 契约编写（2026-12-23），未用真实 Key 在真厂商
实测。首次使用请先测连接、拉目录核对型号名，再小额试生成；端点/字段与厂商
最新文档不一致时改 `manifest.json` 的 contracts 即可，不用改主程序。

打包：`python scripts/pack_plugin.py examples/plugins/vendor-openrouter`，随包种子
安装走 `desktop/bundled-plugins/official.vendor-openrouter.zip`。包内不含任何 Key。
