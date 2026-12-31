# Vidu 生视频（厂商预置插件）

生数科技 Vidu 视频生成：文生 / 图生 / 首尾帧 / 参考生，异步任务提交 + 轮询。

- 厂商 id：`vidu`；站点：https://api.vidu.com
- 策略：`media-async`；只读探测：`GET /`（Vidu 无统一 `/models` 目录端点，
  探测只能验地址可达与鉴权头形状，验不了型号权限）
- 鉴权：`Authorization: Token <api_key>`（**不是** Bearer）
- 能力：video；契约：vidu-text2video, vidu-img2video, vidu-start-end2video,
  vidu-reference2video
- 预设型号（静态候选，未验证权限）：viduq3-pro, viduq3-turbo, viduq2, viduq1,
  vidu2.0 —— 每型号按模式拆 4 条条目（无后缀=文生、`-i2v`=图生、
  `-flf2v`=首尾帧、`-r2v`=参考生），共 20 条。发给上游的 `model` 名在参数
  「上游型号」（`upstream_model`）里已按条目带对默认值。

## 契约要点（公开文档 platform.vidu.com）

| 模式 | 提交 | 参考图 |
|---|---|---|
| 文生视频 | `POST /ent/v2/text2video` | — |
| 图生视频 | `POST /ent/v2/img2video` | `images` 首帧 1 张 |
| 首尾帧 | `POST /ent/v2/start-end2video` | `images` 首尾 2 张 |
| 参考生视频 | `POST /ent/v2/reference2video` | `images` 参考图 |

- 轮询：`GET /ent/v2/tasks/{id}/creations`；响应 `id` /
  `state`（created/queueing/processing/success/failed）/ `creations[].url` /
  `err_code`。
- `images` 收 base64 data URI 或公网 URL：契约声明 `refsMode: base64`，
  本地参考图自动内联，公网链接原样发。
- 参数：`model` / `prompt` / `duration` / `resolution`（540p/720p/1080p）/
  `aspect_ratio`（文生/参考生）/ `movement_amplitude`（auto/small/medium/large）/
  `bgm` / `audio` / `seed`（0=随机）。`bgm` 与 `audio` 默认都不发，
  按型号文档二选一开启，别两个都开。

**未实测声明**：本包按公开 API 契约编写（2026-12-23），**未用真实 Key 在真
厂商实测**（未真机实测）。首次使用请先测连接，再小额试生成一条核对：型号名、
各型号的 duration/resolution 上限、`movement_amplitude` 取值、`bgm`/`audio`
到底哪个字段生效、`seed=0` 是否随机。端点/字段与厂商最新文档不一致时改
`manifest.json` 的 contracts 即可，不用改主程序。

打包：`python scripts/pack_plugin.py examples/plugins/vendor-vidu
--out desktop/bundled-plugins/official.vendor-vidu.zip`，随包种子安装走该 zip。
包内不含任何 Key。
