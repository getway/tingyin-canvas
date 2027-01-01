# 可灵 Kling 官方视频（厂商预置插件）

快手可灵官方 API：文生视频 / 图生视频（首尾帧），提交 + 轮询的异步任务。

- 厂商 id：`kling`；站点：国内 `https://api-beijing.klingai.com`、全球 `https://api-singapore.klingai.com`（建连接时按账号选，AK/SK 与站点要对应）
- 策略：`media-async`；只读探测：`GET /v1/videos/text2video`（任务列表，不生成、不扣费，能通说明 AK/SK 与站点对上了）
- 能力：video；契约：`kling-t2v` / `kling-i2v`（手填型号用）+ 每个预设型号文生/图生各一份（`kling-v2-1-t2v`、`kling-v2-1-i2v`、`kling-v2-master-*`、`kling-v1-6-*`、`kling-v1-5-*`）
- 预设型号（静态候选，未验证权限）：`kling-v2-1`、`kling-v2-master`、`kling-v1-6`、`kling-v1-5`，每个都有文生条目和带 `-i2v` 后缀的图生条目

## Key 怎么填（AK:SK）

可灵没有单个 API Key：在可灵开放平台创建 **Access Key（AK）+ Secret Key（SK）**
后，Key 框填成一串 **`AK:SK`**（冒号分隔），例如 `ak-example:sk-example`。
运行时按官方口径自动签 HS256 JWT（`iss=AK`，有效期 30 分钟）再发
`Authorization: Bearer <JWT>`，不用自己算。只填 AK 或只填 SK 会在生成/测连接时
报人话错误。填环境变量名时，变量值同样是 `AK:SK` 一串。包内不含任何凭据。

## 文生 / 图生为什么是两个条目

可灵文生（`POST /v1/videos/text2video`）与图生（`POST /v1/videos/image2video`）
提交路径不同，轮询也各查各的（`GET 同路径/{task_id}`），所以每个型号拆成两个
条目、两份契约：文生条目就是型号名（`kling-v2-1`），图生条目带后缀
（`kling-v2-1-i2v`）。后缀只是本地条目名，真正发给上游的 `model_name` 写在契约里
（仍是 `kling-v2-1`），不用担心发错型号。选错条目的表现：文生条目挂了参考图
也不会用（没有图字段）；图生条目不挂图会被上游拒。

图生首尾帧：第 1 张参考图是首帧（`image`），第 2 张是尾帧（`image_tail`，
可选，只挂一张就只发首帧）。可灵没有素材上传端点，本地图会内联成 base64
data URL 发出，公网链接原样发；画幅由首帧决定，图生契约没有比例参数。

参数：`duration` 是字符串、只填 `5` 或 `10`；`mode` 选 `std`/`pro`（pro 更贵）；
`aspect_ratio`（仅文生）只认 `16:9`/`9:16`/`1:1`；`negative_prompt`、
`cfg_scale`（0–1）留空不发、用型号默认。`camera_control`（镜头控制）暂未接：
参数系统没有对象型参数，需要时在「模型协议」里照官方文档手加到请求体。

新型号：可灵无统一模型目录，预设直接勾选；官方出了新 `model_name` 时在向导里
手填型号名即可，默认套文生契约 `kling-t2v`，图生把该型号的协议改成
`kling-i2v`（或等插件更新预设）。

## 未实测声明

**本包按公开 API 契约编写（2026-12-23），未用真实 AK/SK 在真厂商实测。**
已用本地 mock 厂商跑通全链（向导添加渠道 → 选模型 → 连接测试 → 提交 → 轮询 →
回填成片地址，含 JWT 验签），但以下几点只有真机能确认：

1. 探测端点 `GET /v1/videos/text2video`（任务列表）与各型号权限是否与文档一致；
2. 本地首尾帧内联的 data URL 形态（`data:image/...;base64,...`）可灵是否接受
   ——若被拒，改用公网图片链接，或把图生契约 `refsMode` 改 `url` 后只挂公网图；
3. 各型号对 `mode=pro` / `duration=10` / 首尾帧的实际支持范围与计费。

首次使用请先测连接，再小额试一条 5 秒 `std` 文生、一条图生；端点/字段与厂商
最新文档不一致时改 `manifest.json` 的 contracts 即可，不用改主程序。

打包：`python scripts/pack_plugin.py examples/plugins/vendor-kling --out desktop/bundled-plugins/official.vendor-kling.zip`，
随包种子安装走 `desktop/bundled-plugins/official.vendor-kling.zip`。
