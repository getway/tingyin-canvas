# fal.ai 媒体聚合（厂商预置插件）

媒体聚合：Flux / Kling / MiniMax 等一站式，境外支付。

- 厂商 id：`fal`；站点：https://queue.fal.run
- 策略：`media-async`；只读探测：`GET /`
- 能力：image, video；契约：fal-flux-dev, fal-flux-schnell, fal-kling-t2v, fal-minimax-video
- 预设型号（静态候选，未验证权限）：fal-ai/flux/dev, fal-ai/flux/schnell, fal-ai/kling-video/v1/standard/text-to-video, fal-ai/minimax/video-01

fal 无统一 /models 目录：预设型号直接勾选，手填型号写 endpoint id（如 fal-ai/flux/dev）并按文档改协议路径。鉴权头是 Authorization: Key <FAL_KEY>，不是 Bearer。

**未实测声明**：本包按公开 API 契约编写（2026-12-23），未用真实 Key 在真厂商
实测。首次使用请先测连接、拉目录核对型号名，再小额试生成；端点/字段与厂商
最新文档不一致时改 `manifest.json` 的 contracts 即可，不用改主程序。

打包：`python scripts/pack_plugin.py examples/plugins/vendor-fal`，随包种子
安装走 `desktop/bundled-plugins/official.vendor-fal.zip`。包内不含任何 Key。
