# 第三方 API 接入规划：生图 / 生视频 / 音频等

> 状态：**插件通道已实施，真实生成未接入**（2026-12-01）。厂商插件导入 / 启用 / 目录可见已跑通；
> 本文后面的接口事实与生成闭环仍需用户提供 Key 后实测，不代表能力已经可用。
>
> 上游资料：<https://api.seedance.nz/docs/> 与其 AI 可读版 <https://api.seedance.nz/docs/llms.txt>（2026-12-01 读取）。
> 型号清单、价格与参数会变，实施前必须按上游当前文档复核，不能把本文当实时目录。
>
> 分支：`plan/seedance-third-party-api`（已从 `dev` 的 `faa915b` 建出引用；当前工作区仍在 `dev`，
> 原因是仓库存在未完成的 `cherry-pick`，未擅自清除，见文末交接说明）。
>
> **接入方式已调整为插件优先**：新增厂商不再改主代码或内置 `vendors.json`，统一按
> [PROVIDER-PLUGIN-SPEC.md](PROVIDER-PLUGIN-SPEC.md) 做成一个厂商插件包；
> `examples/plugins/vendor-zzai/` 是已落地的第一个样板包。

---

## 1. 目标与边界

**目标**：在现有「模型接入 → 协议 v2 → 统一任务表 → 画布模型菜单 / 应用页 / 任务中心」这条链上，
把上游网关的生图、生视频、音频、视频超分等异步能力接进来；用户仍在同一条下拉里选模型，
任务仍在 `/tasks` 一本账里查，产物仍落 `assets/output`，不引入第二套生成通道。

**一期范围**：视频（`POST /v1/videos`）、图片（`POST /v1/image/generations`）、
音频（`POST /v1/audio/generations`）、视频超分（`model=zhenzhen-upscaler`）、
旧视频兼容端点（`POST /v1/video/generations`，用于 MiniMax H3 / 动效视频）。

**暂不纳入**：3D、Suno 音乐、Midjourney、语音转写、对话模型。它们有独立路径与结果形状，
等一期闭环跑通后再按同一套协议扩展，不在规划阶段把目录塞满。

**不做的事**（契约红线，见 `AGENTS.md`）：

- 不改 `static/js/h3-canvas.js` / `static/css/h3-canvas.css`（R3）。
- 不新增 Python 依赖；`httpx` 已在白名单里（R5）。
- 不把 API Key 写进仓库、响应、日志或前端；只进 `data/secrets/<ref>.key`（R14）。
- 不自动把生成产物收进资产库；仍走显式「保存到我的资产」（`README.md` 边界）。
- 不新增设置弹窗或第二套表单；接入仍走既有向导与 `settings-modal.js` iframe（R20）。
- 一期不依赖 Webhook；统一轮询，回调只作为后续可选优化。

---

## 2. 仓库现状盘点

已有可复用基础，不是从零接：

| 层 | 现状 | 缺口 |
| --- | --- | --- |
| 厂商预设 | `examples/plugins/vendor-zzai/manifest.json` 的 `vendor_preset`，`sites[0].base = https://api.seedance.nz`，`probe.path = /v1/models`，Bearer 鉴权，`policy_id = openai-video` | 内置表已移除；预设型号仍是 3 个 Seedance 视频、4 个 MiniMax H3 视频、3 个 Seedream 图片；音频/超分/多模态未登记 |
| 协议草稿 | `app/model_protocol.py` 已有 `openai-videos`、`videos-metadata`、`task-video`、`task-image` 四份，分别表达不同响应形状 | 没有 `metadata.content` 多模态、`generate_audio` / `return_last_frame` / `seed` / `enhance_prompt`、`frames` / `video_url` / `prompt_extend` / `wuxia` 等字段；没有估价与 `X-Max-Cost` 表达 |
| 参数声明 | `PRESET_PARAMS` 已把 `seconds` 声明成 `text`，避免发出数字 5 被严格校验的上游 400 | 其余字段仍靠用户手填文本，缺按型号收窄的 `select` 值域 |
| 目录与菜单 | `/api/gen/models`、`/api/gen/models/presets`、`canvas-model-menu.js` 已按产物收窄、显示渠道/计费/状态 | 新模型需按 §13.7 声明 `uses / kinds / outputs / capabilities.ops / inputs`，否则不会出现或会出现在错误节点 |
| 任务与审计 | `data/tasks/*.json`、`/api/task-center/tasks`、脱敏审计报文、`usage` 记录已通 | 新协议字段要进任务入参快照，重跑要生成新任务而不是改老记录 |
| 测试 | `tests/test_core.py` 已从插件包断言 `zzai` 预设、base、`videos-metadata` 与 `/v1/files/upload` 上传路径 | 新增协议字段与型号目录要有对应用例，不能只靠手工试 |

**结论**：一期改为「按 [PROVIDER-PLUGIN-SPEC.md](PROVIDER-PLUGIN-SPEC.md) 做一个厂商插件包」——
站点、鉴权、协议契约、目录型号、参数声明都进包；主代码只做一次性的剖面校验与通用词汇扩展，
不再为这一家改预设文件、协议库或页面。

---

## 3. 上游契约事实清单

以下为文档原文口径，字段名与路径保持原样。

### 3.1 通用约定

- Base URL：`https://api.seedance.nz`。**不要追加 `/v1`**，否则会拼出 `/v1/v1/videos`。
- 鉴权：`Authorization: Bearer <API Key>`。Key 在控制台创建，等同余额凭证。
- 必须设置明确 `User-Agent`（如 `tingyin-canvas/1.0`）；Python `urllib` 默认 UA 可能被入口拦截，
  返回 HTTP 403 / 非 JSON 的 `error code: 1010`，请求不达网关、不扣费。
- 异步任务统一流程：提交 → 取 `id` / `task_id` → 每 3–5 秒轮询 → 终态取结果 URL → **立即下载转存**。
- 成功结果多为带签名的临时直链，不能长期引用；任务失败全额退款，终态 `usage.amount` 为 0。

### 3.2 接口矩阵

| 能力 | 提交 | 查询 | 成功状态 | 结果字段 | 备注 |
| --- | --- | --- | --- | --- | --- |
| 普通视频 | `POST /v1/videos` | `GET /v1/videos/{id}` | `completed` | `metadata.url` | 另有 `GET /v1/videos/{id}/content` 下载、`DELETE /v1/videos/{id}` 删除 |
| 旧视频 / MiniMax H3 / 动效 | `POST /v1/video/generations` | `GET /v1/video/generations/{id}` | `SUCCESS` | `data.result_url` | 兼容端点，新普通视频不要走它 |
| 视频超分 | `POST /v1/videos`，`model=zhenzhen-upscaler` | `GET /v1/videos/{id}` | `completed` | `metadata.url` | 按输入时长 × 目标分辨率计费 |
| 图片 | `POST /v1/image/generations` | `GET /v1/image/generations/{id}` | `SUCCESS` | `data.result_url` / `data.data.content.image_url` / `image_urls` | **不兼容** OpenAI `POST /v1/images/generations` |
| 音频 | `POST /v1/audio/generations` | `GET /v1/audio/generations/{id}` | `SUCCESS` | `data.result_url` / `data.data.content.audio_url(s)` | 不是同步 TTS `/v1/audio/speech` |
| 3D（后续） | `POST /v1/3d/generations` | `GET /v1/3d/generations/{id}` | `SUCCESS` | `data.result_url` / `data.data.content.file_url(s)` | 链接约 24 小时过期 |
| Suno（后续） | `POST /v1/music/generations[/:action]` | `GET /v1/music/tasks/{id}` | 按任务透传 | `music[]` | `usage` 在 `data.usage` |
| Midjourney（后续） | `POST /v1/midjourney/generations[/:action]` | `GET /v1/midjourney/tasks/{id}` | 按任务透传 | MJ 风格结果 | `usage` 在顶层 `usage` |

状态值：

- `/v1/videos`：`queued` / `in_progress` / `completed` / `failed`，失败见 `error.code` / `error.message`。
- 通用任务族：`NOT_START` / `SUBMITTED` / `IN_PROGRESS` / `SUCCESS` / `FAILURE`，失败见 `data.fail_reason`。
- MiniMax-H3 V2（`POST /v2/video_generation`）另有 `queued/running/succeeded/failed/cancelled`，
  结果在 `task.content.url`；一期不接这条 V2 路径，避免多一套协议。

### 3.3 关键请求字段

| 上游字段 | 适用 | 说明 |
| --- | --- | --- |
| `model` | 全部 | 模型 ID；视频 ID 后缀 `-t2v` / `-i2v` / `-multi` 决定任务类型 |
| `prompt` | 多数 | 视频 `-t2v` / `-multi` 必填、`-i2v` 可选；图片按型号 5–2000 / 5–5000 字符不等 |
| `images` / `image` | `-i2v`、图片编辑 | URL 数组或单 URL；视频 1 张为首帧、2 张第 2 张为尾帧 |
| `seconds` | 视频 | **字符串**，如 `"5"`；`"4"`–`"15"` 或 `"-1"`，默认 `"5"` |
| `metadata.resolution` / `metadata.ratio` / `metadata.seed` | 视频 | 分辨率默认 `720p`；比例默认 `adaptive`；`seed` 最大 `2147483647` |
| `metadata.generate_audio` / `metadata.return_last_frame` | 视频 | 布尔，默认 `true` / `false` |
| `metadata.content` | `-multi` | 数组元素形如 `{"type":"image_url","image_url":{"url":"..."}}`，也支持 `video_url` / `audio_url`；**传了会覆盖顶层 `images`** |
| `enhance_prompt` | 图片 / 视频 / MJ | 优化另按 Token 计费，**不包含在生成预估里**；默认 `false` |
| 图片 `metadata` | 图片 | `resolution` / `width` / `height` / `ratio` / `output_format` / `background` / `watermark` / `max_images` / `text_recognition` |
| 旧视频 `metadata` | 旧视频 | `audio_urls` / `video_url` / `frames` / `seed` / `prompt_extend` / `wuxia`；提示词用 `<Picture n>` / `<Audio n>` 指代素材 |

素材硬约束（会直接导致提交失败或生成失败，失败退款）：

- 参考地址必须是 `http(s)://` 公网直链，直接得到文件本身；不支持 base64、本地路径、登录链接、网盘分享页。
- 图片 JPG/JPEG/PNG/WEBP；音频 MP3/WAV；视频 MP4。视频 `-multi` 单图 ≤30MB、视频/音频 ≤50MB；
  旧 MiniMax H3 系常见单图 ≤10MB / 合计 ≤50MB，按型号复核。
- 链接必须在任务执行期间可访问；带签名的临时链接要保证有效期。
- `POST /v1/files/upload`：`multipart/form-data`，字段 `file`，单文件 ≤50MB，返回 URL **仅 24 小时有效**；
  每令牌每分钟 30 次、每天 10000 次，超限 429。

### 3.4 估价、扣费与成本护栏

- 预估接口 = 提交路径 `+ /estimate`，请求体相同，不创建任务、不预扣、不收费；每账户每分钟最多 120 次。
- 预估响应：`object=price_estimate`、`model`、`estimate_available`、`amount`、`currency`、`approximate`、
  `range.low/high`、`confidence`、`basis`；`estimate_available=false` 表示只能完成后定价。
- 提交时可带 `X-Max-Cost: <金额>`；超过预估则预扣前拒绝、不建任务：
  `estimate_exceeds_max_cost` / `estimate_unavailable` / `invalid_max_cost`（均 HTTP 400）。
  **`X-Max-Cost` 只检查提交前预估，不是最终扣费上限**。
- 终态 `usage` 读取位置：通用图片/视频/音频/3D 与音乐在 `data.usage`，`/v1/videos/{id}` 在 `usage`，
  MiniMax V2 在 `task.usage`，MJ 在顶层 `usage`；字段为 `amount` + `currency`。

### 3.5 回调

上游 MiniMax-H3 段落描述了回调：先 `POST {"challenge":"..."}`，3 秒内以 HTTP 200 回相同 challenge；
终态通知用查询响应格式，收到任意 2xx 即视为送达，最多 5 次，失败后等 1/2/4/8 分钟；中间状态不保证。
通用异步任务是否统一提供 Webhook，当前文档未明确。**一期不接回调**，避免为不确定的契约增加本地监听面。

---

## 4. 接入设计

### 4.1 分层与文件落点

| 层 | 文件 / 接口 | 一期动作 |
| --- | --- | --- |
| 厂商预设 | 厂商插件包内 `vendor_preset`（规范见 `PROVIDER-PLUGIN-SPEC.md`） | 站点 / 鉴权 / 候选型号 / `probe.path=/v1/models` 全在包里；不再改内置 `vendors.json`；**不写 Key** |
| 协议 | 插件包内 `contracts`；复用内置 `videos-metadata` / `task-image` / `task-video` 等通用草稿 | 需要新字段时在包内声明参数，只有形状表达不了才由主代码一次性扩通用词汇（见 4.3） |
| 策略 | `app/provider_policies.py` | 保持只读探测；估价 / `X-Max-Cost` 作为连接级配置，绝不把探测改成付费接口 |
| 目录 | 插件包内 `models[]` → `provider_store` + `app/gen_catalog.py` → `/api/gen/models` | 按 §13.7 声明 `uses:["generate"]`、`kinds`、`outputs`、`capabilities.ops`、`inputs[*].slots`、`params`；画布 / AI 应用自动继承 |
| 任务 | `tasks_provider` / `tasks_external` + `data/tasks/*.json` | 复用现有一本账；入参、预估、终态 `usage`、脱敏报文都进任务详情 |
| 产物 | 协议的 `download` 段 + `files` 通道 | 带鉴权头下载、流式落 `assets/output`；不自动入库 |
| 前端 | 既有向导 / `canvas-model-menu.js` / `/tasks` | 不新建页面；若改 `static/`，按 `AGENTS.md` §7.4 走 UI 验收 |

### 4.2 任务生命周期

1. **提交前**：按模型能力组装请求；若连接开启估价，`POST <submit>/estimate`，把预估写入任务入参并在 UI 显示；
   `X-Max-Cost` 取连接配置，不让用户随手填。估价不可用时只提示，不静默放行；用户明确确认后才提交。
2. **提交**：一次提交只发一次。超时 / 5xx / 无效 JSON **不代表未创建**，不许无条件重发付费任务；
   响应若带 `X-Task-Id` 就保存并改走查询。HTTP 401/402/403/429 且明确未受理时才允许切换备用凭据一次。
3. **轮询**：图片 4 秒、视频 5 秒起步，指数退避；终态映射见 3.2。运行中任务每 3 秒刷任务中心。
4. **收尾**：成功 → 取结果 URL → `download` 带鉴权头流式落盘 → 记 `usage`；失败 → 记 `fail_reason` / `error` 与 `usage.amount=0`。
5. **重跑 / 取消**：重跑生成一条新任务，老记录原样保留；运行中的任务可取消。服务重启后残留 `running` 收成 `interrupted`。

外部 API 不走本地 ComfyUI 的显存闸门；并发受上游限流约束，上传严格 ≤30 次/分钟。

### 4.3 协议扩展原则

契约里同一家可以有几种形状，取用顺序固定：型号行 `protocol` → 连接 `protocols[<能力>]` →
`protocols["*"]` → 策略默认（见 `AGENTS.md` §13.4）。**先复用，再新增**：

- `/v1/videos` 继续用 `videos-metadata`；补可选字段 `seed`、`generate_audio`、`return_last_frame`、
  `enhance_prompt`、`metadata.content` 相关素材。
- `/v1/image/generations` 继续用 `task-image`；补 `width`、`height`、`ratio`、`background`、`watermark`、
  `max_images`、`text_recognition`、`enhance_prompt`，以及 `data.data.content.image_urls` 多结果读取。
- `/v1/video/generations` 继续用 `task-video`；补 `video_url`、`frames`、`seed`、`prompt_extend`、`wuxia`、`enhance_prompt`。
- 在插件包的 `contracts` 里新增 `task-audio`：`POST /v1/audio/generations` + `GET /v1/audio/generations/{id}`，
  形状同 `task-image`，结果字段换成 `audio_url(s)`。
- 超分不单独建协议：作为一个 `model=zhenzhen-upscaler` 的视频型号，复用 `videos-metadata`，
  参数按输入时长与 720p/1080p/2k/4k 档位收窄。

所有新增字段必须走 `{{params.*}}` / `{{refs.*}}` 占位，取不到值时**整段省略**，不许留下 `"..."`、`null` 或
字符串化的 JSON 数组。`seconds` 必须继续声明为 `text`。`metadata.content` 是「对象数组」，现有扁平 refs
模板能否表达需在 P0 用 `model_protocol.build()` 验证；若不能，在插件包内加一份专用契约，
不要在主代码里按厂商名写 `if`。

### 4.4 参数与素材映射

| 仓库侧 | 上游侧 | 约束 |
| --- | --- | --- |
| 顶层 `prompt` | `prompt` | 主提示词只有这一条通道，不放回 `params` |
| 模型目录的 `model` | `model` | 由模型 id 尾部提供，不让用户改 |
| `params.resolution` | `metadata.resolution` | 按型号填 `select` 选项；留空用上游默认 |
| `params.ratio` | `metadata.ratio` | 同上；`adaptive` 等字面上游值要原样可传 |
| `params.seconds`（`text`） | `seconds` | 字符串；`"5"` / `"-1"`；固定时长型号不给这个旋钮 |
| `params.seed` / `generate_audio` / `return_last_frame` | 同名 `metadata.*` | 布尔与整数字段按上游原义 |
| `params.enhance_prompt` | `enhance_prompt` | 默认 `false`，UI 明示「另按 Token 计费」，且不计入生成预估 |
| `refs.images` | `images` / `image` | 本地 `/assets/...` 先经 `upload` 段换成公网链接 |
| `refs.audios` | `metadata.audio_urls` / `content.audio_url` | 按模型声明的槽位接入 |
| `refs.videos` | `metadata.video_url` / `content.video_url` | 角色替换要求恰好 1 段 MP4 |
| 图片 `params.width/height/background/watermark/max_images` | 同名 `metadata.*` | 仅声明给支持它的图片型号 |
| 旧视频 `params.frames/prompt_extend/wuxia` | 同名 `metadata.*` | `frames` 与 `seconds` 互斥，前端二选一 |

### 4.5 凭据与安全

- Key 只写 `data/secrets/<ref>.key`（0600）或用环境变量覆盖；连接记录只存 `key_ref` 与末四位；
  `/api/model-providers` 等接口只回 `has_key` / `key_hint`。
- `upload` / `download` 段受同源与禁密钥占位约束：Key 不得发往配置外的域名；跨域跳转时 Authorization 会被 httpx 摘掉，
  符合「临时下载地址不再带凭据」。
- 用户可见文案只写功能名；模型 ID、厂商地址、端点只作数据，不写进按钮文案或文件头当卖点（§4.3）。
- 代理只打配置里的上游，不代理任意 URL（防 SSRF）。

---

## 5. 分阶段实施

| 阶段 | 内容 | 完成判据 |
| --- | --- | --- |
| P0 契约复核 | 用当前文档复核型号 / 价格 / 参数；用 `model_protocol.build()` 验证 `metadata.content` 与多结果字段能否表达；确认 `probe_path=/v1/models` 返回 JSON 而非首页 | 一份「可用型号 × 协议 × 参数」对照表；不确定的型号不进预设 |
| P1 插件样板 | 复用已落地的 `examples/plugins/vendor-zzai/`；导入 → 启用 → 建连接 → 测连接 → 目录拉取 | 厂商下拉出现；测连接不扣费；模型按 `uses/kinds` 出现在正确页签；缺 Key 显示「不可用 · 密钥未配」 |
| P2 图片闭环 | 复用 `task-image`，补字段与多结果；`seedream-v5.5-t2i/i2i` 等做代表 | 真 Key 跑通提交→轮询→下载→任务详情；`usage` 与预估入参可见；产物不自动入库 |
| P3 视频闭环 | 复用 `videos-metadata`，补可选字段；`seedance-2.0-*-t2v/i2v/multi` 做代表；上传与 `download` 段实测 | 首帧/尾帧/多模态分别跑通；任务重启后可查；超时不重复建任务 |
| P4 音频与旧视频 | 加 `task-audio`；`task-video` 补 `video_url/frames`；超分作为视频型号登记 | 音频与超分各跑通一条；旧视频不误用新端点 |
| P5 可选增强 | 估价与 `X-Max-Cost` 接入 UI；回调评估；插件导出预设；3D/Suno/MJ 另开规划 | 每项是独立可回滚变更，不混进 P1–P4 |

每个阶段都单独提交；`master` 合并需用户显式授权（`AGENTS.md` §5）。

---

## 6. 验收标准

**规划阶段未运行任何测试或联网生成。** 实施后至少跑：

```bat
python tests\test_provider_platform.py
python tests\test_core.py
python tests\test_e2e.py
python scripts\open_source_check.py
python scripts\cache_bust_check.py
python scripts\hardcode_audit.py --check
python -c "import compileall; print(compileall.compile_dir('app', quiet=1))"
```

改过 `static/` 时再按 `AGENTS.md` §7.4 跑 UI 检查，并对改动的 JS 跑 `node --check`。

真实链路验收（需要用户提供 Key，不在仓库里留痕）：

1. 向导「测连接」不产生生成任务、不扣费；响应中无明文 Key。
2. 图片：文生图 + 图生图各一条，任务详情能看到预估、终态 `usage`、脱敏报文与产物。
3. 视频：文生视频 + 首帧/尾帧各一条；多模态一条（若 P3 支持）；产物落 `assets/output`。
4. 超时 / 400 / 429 各模拟一次：不重复扣费，错误文案指向具体字段或状态码。
5. 服务重启后任务仍可查，运行中残留被标 `interrupted`；重跑生成新任务 ID。
6. `git status` 只出现本阶段计划内的路径；没有 `data/`、`assets/`、`.env`、密钥文件混入提交。

---

## 7. 风险与待用户确认

**风险**：

- 型号 / 价格 / 参数随上游变更；预设只能标 `static_unverified`，目录拉取成功才标 `remote`（§13.6）。
- 上传链接 24 小时过期；任务排队过久可能需重传素材。
- 提交超时不等于未创建，无条件重发会重复扣费。
- `metadata.content` 一旦传入会覆盖顶层 `images`，素材映射要严格按型号能力走。
- 部分 H.265 10-bit 成片播放器不兼容；必要时提示转码，不在生成链里偷偷插步。
- `enhance_prompt` 与生成分开计费且不在预估内，必须显式提示。

**待用户确认**：

1. 提供一个仅用于测试的 API Key（不要贴进聊天或仓库；由用户在「模型接入」里自行填写）。
2. 一期开放哪些型号：建议先 `seedream-v5.5-t2i/i2i` + `seedance-2.0-mini-t2v` + `seedance-2.0-standard-i2v`。
3. 是否设置单任务成本上限（`X-Max-Cost`），以及是否默认关闭 `enhance_prompt`。
4. 参考素材是走公网基址 `SIMPLE_PUBLIC_BASE_URL`，还是统一经 `/v1/files/upload` 上传。
5. 是否需要 Webhook；一期默认不需要。

---

## 8. 交接说明

- 分支引用 `plan/seedance-third-party-api` 已从 `dev`（`faa915b`）创建；当前工作区仍在 `dev`。
- 仓库存在未完成的 `cherry-pick`，本次未执行 `--quit` / `--abort` / `--skip`，也未改动它的暂存状态。
  用户处理完 cherry-pick 后执行：

  ```bash
  git switch plan/seedance-third-party-api
  ```

  未提交的改动会随工作区一起带到新分支；确认无误后再提交本文与导航改动。

- 当前 `dev` 上另有 `app/doubao/`、`app/tasks_doubao.py`、`static/doubao.html` 等未跟踪文件与多处未提交修改，
  本规划未触碰它们；下一位实现者继续避开这些路径。
- 下一位实现者从 P0 开始，先给「型号 × 协议 × 参数」对照表和 `model_protocol.build()` 的验证结果，
  再动 `vendors.json`；接口契约需要变更时先更新 `AGENTS.md` / 本文，不要静默改协议。
