# 硅基流动 SiliconFlow（厂商预置插件）

国内聚合：开源对话模型 + FLUX/Kolors 生图，人民币计费。

- 厂商 id：`siliconflow`；站点：https://api.siliconflow.cn/v1, https://api.siliconflow.com/v1
- 策略：`openai-compatible`；只读探测：`GET /models`
- 能力：text, image；契约：siliconflow-chat, siliconflow-image
- 预设型号（静态候选，未验证权限）：Qwen/Qwen3-32B, deepseek-ai/DeepSeek-V3, black-forest-labs/FLUX.1-schnell, Kwai-Kolors/Kolors

国内站 api.siliconflow.cn 与国际站 api.siliconflow.com 的 Key 不互通，别串站。地址带 /v1，契约路径相对它拼。语音/TTS 是二进制返回端点，本包未声明音频契约。

**未实测声明**：本包按公开 API 契约编写（2026-12-23），未用真实 Key 在真厂商
实测。首次使用请先测连接、拉目录核对型号名，再小额试生成；端点/字段与厂商
最新文档不一致时改 `manifest.json` 的 contracts 即可，不用改主程序。

打包：`python scripts/pack_plugin.py examples/plugins/vendor-siliconflow`，随包种子
安装走 `desktop/bundled-plugins/official.vendor-siliconflow.zip`。包内不含任何 Key。
