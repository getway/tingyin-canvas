# 阿里云百炼 DashScope（厂商预置插件）

千问对话 + 万相生图/生视频，国内站人民币计费。

- 厂商 id：`dashscope`；站点：https://dashscope.aliyuncs.com, https://dashscope-intl.aliyuncs.com
- 策略：`openai-compatible`；只读探测：`GET /compatible-mode/v1/models`
- 能力：text, image, video；契约：dashscope-chat, dashscope-image, dashscope-video
- 预设型号（静态候选，未验证权限）：qwen-max, qwen-plus, wanx2.1-t2i-turbo, wan2.2-t2v-plus

连接地址只填域名根：对话走 /compatible-mode/v1、图视频走原生异步 /api/v1，契约自带路径，别再补 /compatible-mode。Key 按地域绑定（北京/新加坡不互通），业务空间专属域名同理换域名根。

**未实测声明**：本包按公开 API 契约编写（2026-12-23），未用真实 Key 在真厂商
实测。首次使用请先测连接、拉目录核对型号名，再小额试生成；端点/字段与厂商
最新文档不一致时改 `manifest.json` 的 contracts 即可，不用改主程序。

打包：`python scripts/pack_plugin.py examples/plugins/vendor-dashscope`，随包种子
安装走 `desktop/bundled-plugins/official.vendor-dashscope.zip`。包内不含任何 Key。
