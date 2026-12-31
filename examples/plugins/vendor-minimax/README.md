# MiniMax 海螺视频（厂商预置插件）

海螺 Hailuo / MiniMax H3 生视频。厂商 id：`hailuo`（视频专用连接，与内置
MiniMax 对话连接分开，见下）；策略：`media-async`；鉴权
`Authorization: Bearer <API Key>`；能力：video。

## 站点（双站 Key 不互通）

| 站点 | 接口地址（只填域名根） | 用哪把 Key |
| --- | --- | --- |
| 国内站 | `https://api.minimaxi.com` | 国内账号（platform.minimaxi.com）的 Key |
| 全球站 | `https://api.minimax.io` | 全球账号（platform.minimax.io）的 Key |

两站的 Key、余额都不互通，选错站会鉴权失败。地址不要加 `/v1`，契约自带路径。

这条连接只管视频。内置的 MiniMax 对话预设走 `api.minimax.cn/v1`，是另一条
连接；本插件用独立厂商 id `hailuo`，装上不会覆盖对话预设，已建的对话连接
也不挡视频连接新建。

## 型号与契约

| 型号 | 契约 | 提交 | 轮询 | 成片 |
| --- | --- | --- | --- | --- |
| `MiniMax-Hailuo-2.3`、`MiniMax-Hailuo-02` | `minimax-hailuo-v1` | `POST /v1/video_generation` | `GET /v1/query/video_generation?task_id=…` | 轮询成功只给 `file_id`，再 `GET /v1/files/retrieve?file_id=…` 取 `file.download_url` |
| `MiniMax-H3` | `minimax-h3-v2` | `POST /v2/video_generation` | `GET /v2/query/video_generation/{task_id}` | 轮询响应 `content.url` |

- v1 参数：`duration` 只支持 6 / 10 秒；`resolution` 为 `768P` / `1080P`；
  `prompt_optimizer` 提示词优化开关。素材顺序即语义：第 1 张图是首帧
  （`first_frame_image`）、第 2 张是尾帧（`last_frame_image`），只挂 1 张
  就是图生视频，一张不挂是文生视频。
- v2 参数：`duration` 4–15 秒；`resolution` 为 `768P` / `2K`；`ratio`
  画幅。提示词与首帧走 `content` 数组（`text` + `image_url` /
  `role: first_frame`），只认首帧 1 张，多挂的图不会发出去。
- 参考图：本地图片会内联成 data URL 随请求体发出，公网链接原样发
  （这个端点没有素材上传接口）。
- v1 的 `download_url` 约 1 小时过期；引擎拿到后立即下载落本地资产库，
  不把临时链接交给前端。

「测试连接」打只读 `GET /v1/models`，只验 Key 与站点对不对得上；那份目录
不是视频型号表，里面的对话型号不要当视频采纳。预设 3 个型号是静态候选、
未验证账号权限，直接勾选保存即可。

**未实测声明**：本包按公开 API 契约编写（2026-12-23），未用真实 Key 在
真厂商实测（未真机实测）。首次使用请先测连接，再小额试生成一条 6 秒
768P；端点 / 字段与厂商最新文档不一致时改 `manifest.json` 的 contracts
即可，不用改主程序。失败时上游的 `base_resp.status_msg` 会原样带回任务
错误里，先看它再改配置。

打包：`python scripts/pack_plugin.py examples/plugins/vendor-minimax`，随包
种子安装走 `desktop/bundled-plugins/official.vendor-minimax.zip`。包内不含
任何 Key。
