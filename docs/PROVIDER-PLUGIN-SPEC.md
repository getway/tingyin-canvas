# 厂商插件包规范（vendor 剖面 v1）

> **一句话**：新增一家第三方 API，只做一个 zip 包，不改主代码、不发版本。
>
> 两个可跑的样板：
> [最小包](../examples/plugins/vendor-demo/README.md)（5 个文件、约 7 KB，照着改就能接自己的站）·
> [真实包](../examples/plugins/vendor-zzai/README.md)（22 条型号、3 份契约）。
>
> 装、启、填 Key 的用户视角见 [CHANNELS.md](CHANNELS.md)；本文只讲包怎么写。
> 字段的**唯一真源是代码**：`app/plugin_spec.py`、`app/plugin_v2.py`、
> `app/model_protocol.py`、`app/vendor_catalog.py`。本文与代码冲突时以代码为准，并回来改本文。

---

## 1. 插件能做什么、不能做什么

插件是**数据**，不是后端代码。下面这张表是硬边界，越界的需求要走「主代码扩一次通用词汇」，不为一家开后门。

| 能完全在包内声明 | 必须由主代码提供 |
| --- | --- |
| 站点地址、鉴权头 / 前缀、只读探测路径 | 在包内跑 Python、起进程、连数据库 |
| 提交 / 轮询 / 同步返回、任务号路径、状态枚举、产物地址路径 | 自定义签名算法、非 HTTP 协议、常驻 worker |
| 请求体模板与占位符、参数类型与档位、素材槽位与上限 | 任意域名发送凭据（同源校验不放开） |
| 型号分类（用途 / 模态 / 动作）、计费徽标、成本规则 | 改写内置节点语义、占用 `builtin.*` id |
| 纯前端配置界面（沙箱 iframe + postMessage 桥） | 绕过权限白名单读写主站数据 |

---

## 2. 包结构

v2 包的最小形态就是 5 个文件：

```text
manifest.json                 必需。全部声明都在这里
README.md                     建议。给人看的安装与自测说明
config/defaults.json          必需。v2 要求 config/ 下至少一份 JSON，且不含 Key
ui/index.html                 必需。v2 要求 entry = ui/<名字>.html
ui/app.js  ui/app.css         可选。沙箱界面的脚本与样式
```

`config/` 下**只有两个子目录有约定**，其余按需自建：

| 目录 | 代码读不读 | 用途 |
| --- | --- | --- |
| `config/workflows/*.json` | **读** | 工作流型 AI 应用；`apps[].workflow` 必须以这个前缀开头 |
| `config/models/*.json` | 不读 | 目录条目的可读副本（方便人看），校验与消费的只有 `manifest.models` |

**契约没有「拆开写」这回事**：`contracts` 必须整份写在 `manifest.json` 里。单份契约 ≤24 条、
manifest ≤256 KB，一个正常厂商的契约放得下；把契约拆成 `config/contracts/a.json` 再指望代码去合并，
只会得到「装了包但协议库里没有它」。

**硬限制**（超了直接在导入时被拒，不会落盘）：

| 项 | 上限 | 出处 |
| --- | --- | --- |
| zip 文件本身 | 8 MB（`SIMPLE_PLUGIN_MAX_ZIP_MB` 可调） | `config.PLUGIN_MAX_ZIP_MB` |
| 解压后总大小 | 16 MB | `plugin_spec.MAX_UNCOMPRESSED` |
| 条目数 | 64 | `MAX_ENTRIES` |
| `manifest.json` | 256 KB | `MAX_MANIFEST` |
| 单条目压缩比 | 200（防 zip 炸弹） | `MAX_RATIO` |

允许的文件类型：`.json .md .txt .svg .png .css .html .js`。
`.html` / `.js` 只对 `version: 2` 开放，且**只能放在 `ui/` 下**。
符号链接、绝对路径、`..` 越级一律拒绝。

---

## 3. manifest 顶层字段

| 字段 | 必填 | 约束 |
| --- | --- | --- |
| `format` | ✅ | 固定 `storyboard-channel-plugin` |
| `version` | ✅ | `2`（vendor 剖面只认 v2） |
| `id` | ✅ | 小写字母数字 `._-`，≤64 字符；`builtin.*` 是保留前缀 |
| `appid` | ✅ | 同上；全局唯一，冲突时需显式「覆盖同名 appid」 |
| `name` | | 显示名，≤60 字符；缺省用 `id` |
| `vendor` | | **包作者来源**（`official` / `community`），不是厂商名 |
| `description` | | ≤500 字符 |
| `profile` | ✅ | `vendor`（这是本文档说的「厂商剖面」开关） |
| `profile_version` | ✅ | `1` |
| `protocol` | ✅ | `rest`（厂商插件必须是 rest；`comfyui` 留给执行端插件） |
| `capabilities` | | `image` / `video` / `audio` / `text` 的子集 |
| `entry` | ✅ | 必须是 `ui/<小写名字>.html` |
| `permissions` | | 见 §3.1，≤16 项；没有 UI 就给 `[]` |
| `registration` | | 只能写 `key_env`（大写环境变量名）；**不许写密钥值** |
| `paths` | | `{"data": "...", "config": "..."}`，只能是单层目录名 |
| `settings` | | ≤20 项，见 §3.2 |
| `checks` | | ≤8 项，`{"name", "protocol": "rest", "endpoint": "/站内路径"}` |
| `defaults` | | 出厂配置；`base` 必须是 http(s)、不带账号密码；`token_env` 必须是大写变量名 |
| `inject` | | `{"models": bool, "workflows": bool, "group": "外部 API"}` |
| `vendor_preset` | ✅ | 1–8 条厂商预设，见 §4 |
| `contracts` | | 1–24 份命名契约，见 §5 |
| `models` | | 0–40 条目录条目，见 §6 |
| `apps` | | 0–24 条 AI 应用（`type: contract` / `workflow`），见 §6.5 |
| `nodes` | | 0–40 条画布节点类型，id 命名空间锁在 `appid` 下 |
| `execution` | | 自带执行契约（多地址 / 并发 / 超时），只作初值，用户改过不覆盖 |

**禁止出现的键**：`script` / `python` / `backend` / `entrypoint` —— 出现即报错（v2 不许有后端入口）。

### 3.1 `permissions` 白名单

桥方法名与权限名是同一个字符串（`app/plugin_bridge.py::check_permission` 逐次校验）：

| 权限 | 能做什么 |
| --- | --- |
| `config.read` / `config.write` | 读写自己的配置目录（`paths.config`） |
| `data.read` / `data.write` | 读写自己的数据目录（`paths.data`） |
| `gen.models.read` | 读主项目的模型目录 |
| `gen.tasks.submit` / `gen.tasks.read` | 提交 / 读任务（当前白名单只认 `custom/plugin-<appid>-*` 应用） |
| `apps.list` / `apps.import` / `apps.revoke` | 列出 / 引入 / 撤下包内工作流型应用 |

按最小集申请。只读界面只要 `config.read`。

### 3.2 `settings` 的五种控件

```jsonc
{"key":"base","label":"接口地址","type":"url","required":true,"default":"https://api.example.com","hint":"…"}
```

`type` 只能取 `url` / `text` / `number` / `select` / `bool`；`key` 必须是小写下划线名且不重复。
`select` 要带 `options` 数组。这些值出现在「插件管理 → 设置」里，用户改过的存在 `settings.json`，
**升级包不会覆盖**。

---

## 4. `vendor_preset`：厂商下拉里出现的那一条

```jsonc
{
  "id": "example",                                  // 厂商 id
  "label": "示例聚合站",
  "abbr": "EX",                                     // 徽标字母，≤4
  "tone": "info",
  "desc": "一句话说明这家能干什么",                    // ≤120
  "policy_id": "media-async",                       // 必须是已有的策略，见下表
  "probe": {"path": "/v1/models"},                  // 「测连接」打的只读端点
  "domains": ["image", "video"],
  "auth": {"mode": "header", "header": "Authorization", "prefix": "Bearer "},
  "console": "https://...", "docs": "https://...",   // 可选，显示为控制台 / 文档链接
  "order": -1,                                      // 可选，越小越靠前（常用 / 低价渠道置顶）
  "badges": [{"label": "低价渠道", "tone": "deal"}], // 可选，≤3 条；tone: deal/hot/info/warn
  "note": "给用户的注意事项，≤400",
  "sites": [{"id": "main", "label": "主站", "base": "https://api.example.com"}],
  "models": [{"name": "上游认的型号名", "label": "显示名", "capability": "image", "protocol": "契约名"}],
  "protocols": {"image": "demo-image", "video": "demo-video", "*": "demo-image"}
}
```

**`sites[].base` 只写域名**，`/v1` 这类前缀由契约的 `path` 自带。写成 `https://api.x.com/v1` 再加
`/v1/videos` 就是 `/v1/v1/videos`，404。

**`order` 与 `badges` 只影响展示**：`order` 同时用于「模型接入」的厂商网格与「插件管理」的列表排序
（同值时按安装先后，稳定排序）；`badges` 在厂商卡、连接卡与插件详情里画成角标。主程序不认任何厂商名，
声明什么画什么。邀请码后缀（`?ref=` / `?aff=` / `?s=`）一旦声明，`console` / `signup` / `docs`
三处必须带同一个值，用例 `test_invite_suffix_covers_every_brand_link` 扫全仓。

**`policy_id` 只能取这六个**（`app/provider_policies.py`）：

| id | 含义 |
| --- | --- |
| `media-async` | 通用 REST 媒体：提交拿任务号 → 轮询（第三方聚合站最常用） |
| `media-sync` | 通用 REST：一次请求直接返回产物 |
| `openai-video` | OpenAI 视频（`/v1/videos` 异步任务） |
| `openai-compatible` | OpenAI 兼容（`/chat/completions` 等） |
| `local-openai` | 本地 OpenAI 兼容服务 |
| `generic-rest` | 未分类外部 REST |

**`protocols` 是接线偏好**：按能力指定这份能力默认套哪份契约，`"*"` 是兜底。型号自己还能在
`models[]` 里用 `protocol` 再声明一层 —— 同一家既有 `/v1/videos` 又有 `/v1/video/generations` 时，
光按能力分不开，型号自带最准。

`vendor_preset.models[]` 是**向导候选**（标 `static_unverified`，用户拉目录成功才升 `remote`），
与 §6 的 `manifest.models[]` 是两件事：后者是作者确认可用的目录条目。

---

## 5. `contracts`：请求怎么发、结果从哪读

一份契约 = `protocol`（协议五段）+ `params`（参数声明）。校验器是
`model_protocol.validate()`，同源与禁明文密钥这两条红线不放宽。

### 5.1 协议形状

```jsonc
{
  "label": "示例图像生成（提交 + 轮询）",
  "capability": "image",
  "protocol": {
    "version": 2,
    "submit": {
      "method": "POST",
      "path": "/v1/images/generations",
      "pathMode": "append",           // append = 拼在 base 后；origin = 用绝对地址（须同源）
      "headers": {},
      "body": {"model": "{{params.model}}", "prompt": "{{prompt}}", "images": "{{refs.images}}"},
      "bodyMode": "json"              // json / form
    },
    "response": {
      "mode": "async",                // sync / async / text
      "taskId": "id",                 // 异步必填：任务号在响应里的路径
      "urls": "data.urls",            // 产物地址路径（可以是数组）
      "error": "error.message",
      "usage": "data.usage",          // 可选：终态用量
      "status": {"path": "status", "success": ["succeeded"], "pending": ["queued"], "failed": ["failed"]}
    },
    "poll": {
      "method": "GET",
      "path": "/v1/tasks/{{task_id}}", // 必须含 {{task_id}}
      "pathMode": "append",
      "interval": 3.0, "backoff": 1.5, "maxInterval": 15.0,
      "maxWait": 600.0, "maxRetries": 4,
      "retryStatuses": [429, 500, 502, 503, 504]
    }
  }
}
```

三种返回模式的要求：

| `mode` | 必须声明 | 说明 |
| --- | --- | --- |
| `sync` | `response.urls` | 一次请求直接拿到产物地址 |
| `async` | `response.taskId` + `poll.path`（含 `{{task_id}}`） | 提交 → 轮询 → 取产物 |
| `text` | 无（缺省 `data.choices[0].message.content`） | 对话 / 改写类，产物是正文 |

### 5.1.1 带素材时换一套提交（`whenRefs`）与素材内联（`refsMode`）

同一家的文生图与改图常常是**两个端点、两套字段**（如 `/images/generations` 与
`/images/edits`）。做成两个型号会让用户「选错型号就白花钱」——更常见的是他选了带
参考图那个，图却被静默丢掉，出来的是一张全新的图。所以提交段支持按「这次带没带素材」
切换：

```jsonc
"submit": {
  "path": "/images/generations?mode=async",
  "body": {"model": "M", "prompt": "{{prompt}}", "size": "{{params.resolution}}"},
  "whenRefs": {                        // 带了任意素材就走这一套，没带用上面那套
    "path": "/images/edits?mode=async",
    "body": {"model": "M", "prompt": "{{prompt}}", "images": "{{refs.images}}"},
    "refsMode": "base64"               // url（默认，先经 upload 段换链接）/ base64
  }
}
```

- `whenRefs` 可覆盖 `path` / `body` / `bodyMode` / `refsMode` / `headers` / `method`，
  没写的沿用主提交；`path` 同样必须同源，密钥占位同样拒绝。
- `refsMode: "base64"`：本地文件先压到长边 2048，再内联成 `data:image/jpeg;base64,…`
  放进请求体。给「没有素材上传端点、但改图接口收 base64」的站点用。已经是 `http(s)`
  的链接原样保留；视频 / 音频没法内联，本地路径会明确报错而不是发出去。
- 型号侧要同时声明两种动作，否则界面上它仍是「只做文生图」：
  `capabilities.ops: ["image.t2i", "image.edit"]` + `inputs.images: {"max": 6}`。

可选块：`price`（先问一次价，不建任务不预占）、`upload`（先把素材上传到对方站）、
`download`（产物要二次请求才给地址）。

`upload` 有两种写法：单端点站点写扁平规则，三类素材共用；素材按类型分库的站点
（图 / 视频 / 音频各有各的上传地址）写成按种类声明，没声明的那一类原样发出：

```jsonc
"protocol": {
  "upload": {                                  // 扁平：一个端点收全部素材
    "method": "POST", "path": "/v1/files/upload",
    "field": "file", "url": "data.url"         // url = 上传后链接在响应里的路径
  }
}
```

```jsonc
"protocol": {
  "upload": {                                  // 分种类：各走各的端点
    "images": {"method": "POST", "path": "/v1/uploads/images",
               "field": "file", "url": "data.url"},
    "videos": {"method": "POST", "path": "/v1/uploads/videos",
               "field": "file", "url": "data.url"},
    "audios": {"method": "POST", "path": "/v1/uploads/audios",
               "field": "file", "url": "data.url"}
  }
}
```

漏写 `url` 装不进来（拿到响应也不知道链接在哪）；已经是 `http(s)` 的素材不会重传。
只收公网链接的站点**必须**声明这一段，否则本机 `/assets/...` 路径会原样发出去，
生成接口回一个只指向字段本身的 400（看不出是素材地址的问题）。

### 5.2 占位符

| 占位符 | 替换成 |
| --- | --- |
| `{{prompt}}` | 用户写的提示词 |
| `{{params.<名字>}}` | 参数值。`{{params.model}}` 特殊：换成**上游认的型号名**，不是本地 id |
| `{{refs.images}}` / `{{refs.videos}}` / `{{refs.audios}}` | 素材地址数组 |
| `{{task_id}}` | 轮询时的任务号 |

素材为空时整段 `$each` 省略（空数组会被多数上游拒收）。

### 5.3 `params`：参数声明

```jsonc
"params": {
  "aspect_ratio": {"default": "1:1",
                   "options": [{"value": "1:1"}, {"value": "16:9"}, {"value": "9:16"}]},
  "tier": {"options": [{"value": "1K"}, {"value": "2K"}]},
  "duration": {"type": "text", "default": "5"},
  "watermark": {"label": "AI 水印", "type": "bool", "default": false}
}
```

**名字必须是标准名，装包时逐个校验**（写错就是 400，不是警告）：

| 标准名 | 中文名 | 界面控件 | 说明 |
| --- | --- | --- | --- |
| `aspect_ratio` | 画面比例 | 比例格子 | 画布能摆成格子而不是普通下拉 |
| `tier` | 清晰度 / 分辨率 | 档位 | 生图 `1K/2K/4K`，生视频 `480p/720p/1080p` |
| `duration` | 时长（秒） | 数字/文本 | 上游要字符串就写 `"type": "text"`，别写 `seconds` |
| `count` | 张数 / 条数 | 数字 | 生图的张数、生视频的条数 |
| `seed` | 随机种子 | 数字 | |
| `negative_prompt` | 反向提示词 | 文本 | 只在生图场景进通用参数 |

会被**拒**的上游字段名：`ratio`、`seconds`、`duration_seconds`、`n`、`batch_size`
（报错里会给出对应的标准名）。中文名、控件类型、标准档位由
`workflows/_spec/param_standard.json` 提供，**插件只写差异**：

- `select` 的 `options` 只能从标准档位里挑（可以少几档），档名与文案跟标准走；
- 私有开关（`watermark` / `generate_audio` / `output_format` 这类厂商独有的）必须自带
  中文 `label`，否则装包就红 —— 裸英文键就是「没标准化」的来源；
- `size`（比例 × 档位算出来的派生值）与 `prompt`（走提示词框）**不许**声明成参数；
- 上游只认档位词（`1k/2k/4k`）而面板要显示像素时，用「虚拟尺寸 + `"send": "tier"`」：
  option 写 `value: "1024x1024"` 并带 `tier: "1K"`，提交时自动折成档位词。样板见
  [vendor-zzai 的 `resolution`](../examples/plugins/vendor-zzai/manifest.json)。

装进来之后，同一颗旋钮在**应用页 / 画布节点卡 / 接入页**的排序、中文名、以及
「通用参数 / 自定义参数」分段由目录出口的 `param_panel` 统一算，插件不用（也不能）
自己写一份面板。声明对不对，跑 `python scripts/param_audit.py` 一次就能看出来。

> **改名要成对。** 参数名和请求体里的引用是一对：`params.ratio` 配 `{{params.ratio}}`。
> 只改控件键，渲染时那个字段会因为「取不到值」整段被省略 —— 界面上明明填了比例，
> 发出去的请求里却没有。所以本项目只在 `param_std.align()` 里改名（键名与引用一起改，
> 请求体的**键**一个字不动），装包、写盘、迁移三条路都走它。
>
> 存量数据（本机或其他装了旧版本的环境）用 `python scripts/param_migrate.py --apply`
> 一次性迁到标准名：先备份 `data/providers.json`，改完仍会留下空引用的型号**跳过不改**，
> 报出来让你回「模型接入」重存一次。`param_audit.py` 的 H 类盯的就是这件事。

---

## 6. `models`：画布与 AI 应用库里出现的那几条

```jsonc
{
  "id": "example/example-image-1",        // 本地 id：<厂商>/<型号>，全小写
  "label": "Example Image 1",
  "uses": ["generate"],                   // generate（画布）/ chat（助手）
  "kinds": ["image"],                     // text / image / audio / video
  "outputs": ["image"],
  "capabilities": {
    "ops": ["image.t2i", "image.edit", "image.r2i"],
    "maxImageReferences": 4
  },
  "inputs": {},
  "params": {},
  "contract": "demo-image",               // 指向 contracts 里的键
  "billing": "credits",                   // free / credits / unknown
  "cost_estimate": "¥0.28/次",             // 可选，见 §7
  "tier": "flagship",                     // 可选：flagship / standard / economy
  "family": "example-image-2",            // 可选：同一型号的不同动作归一族
  "description": "示例图像 · 文生 / 改图 / 参考出图",  // 可选，导入面板的说明
  "context_window": 128000,               // 可选：文本型号的上下文窗口（见 §6.1）
  "vendor": "example",
  "vendor_label": "示例聚合站"
}
```

### 6.1 `tier` / `family` / `description`：导入面板的排序与说明

目录里的型号非常长（一条连接四五百个），**排序、默认勾选与说明全由这三个字段
驱动，主程序不按型号名猜**——加一家厂商、加一个新型号只改这个包，不用动代码。

| 字段 | 作用 | 不写时 |
| --- | --- | --- |
| `tier` | 同价档内的优先级：`flagship` > `standard` > `economy` | 当 `standard` 处理 |
| `family` | 同一型号的多个动作（t2v/i2v/multi）归一族，推荐标签只占一个位置 | 各算各的 |
| `description` | 一行说明（能干什么 · 参数要点），≤240 字 | 按 `ops` / `params` / 起价 现拼 |

排序口径：**有牌价 → 价格分档（1.26 倍内算同价）→ `tier` 高的先 → 基础动作
（文生*）先**。`cost_estimate` 除价格外还用来拼「¥x/秒起」。没声明的型号不会
被推荐，排在列表后面、说明写「未声明用途与参数」——给错分类比不给更糟。

`description` 里**不要写死价格**：起价由 `cost_estimate` 现算，牌价变了只改
价格表即可。

**分类也只读声明**（2026-12-11 口径：核心通用、插件里才写死）：`kinds` / `capabilities.ops`
写了就按它落产物类型；没写就看上游目录自报的端点类型（`supported_endpoint_types`），
再次是连接声明的领域与策略分组。主程序里**没有厂商 / 型号名词表**——所以新厂商、
新型号若想让它在导入面板里归对组（图片 / 视频 / 语音 / 文本），务必把 `kinds` 或
`capabilities.ops` 写上；只靠型号名，它只会落进默认那一类。

### 6.1.1 `context_window`：文本型号的上下文窗口

助手按窗口算这一轮能发多少字，来源顺序是 **模型行声明 → 窗口表 → 默认值**。文本型号
建议在包里写明 `context_window`（单位 token，正整数）：上游聚合站的 `/v1/models`
大多不带这一项，不写就只能靠 `workflows/_spec/model_windows.json` 那张表按型号名兜底，
表里没有的就按 32000 保守估——128K 的模型会被当成 32K 用。上游目录**自报**的窗口
（`context_length` / `max_model_len` / `max_context_length`）在采纳时优先于本字段。

### 6.2 `capabilities.ops` 决定界面上的「模式」

**动作名必须取自下表，写错名字装包时就 400**（不会静默退回「文生图」）：

| 动作 | 界面显示 | 类 | 必填素材 |
| --- | --- | --- | --- |
| `image.t2i` | 文生图 | 图片 | — |
| `image.edit` | 图生图 | 图片 | 一张待改原图 |
| `image.r2i` | 参考生图 | 图片 | 主体参考图 |
| `video.t2v` | 文生视频 | 视频 | — |
| `video.i2v` | 图生视频 | 视频 | 一张首帧 |
| `video.flf2v` | 首尾帧视频 | 视频 | 首帧 + 尾帧 |
| `video.r2v` | 参考生视频 | 视频 | 参考图 / 视频 / 音频 |
| `audio.tts` | 语音合成 | 音频 | 文本 |
| `text.chat` | 对话 | 文本 | — |

`image.edit` 与 `image.r2i` 的区别在**槽位含义**，不在请求形状：前者吃「待改的原图」，
后者吃「主体参考」。两者可以同时声明 —— 同一个型号既能改图也能拿参考生成。

### 6.3 素材上限

`maxImageReferences`（≤64）/ `maxVideoReferences`（≤10）/ `maxAudioReferences`（≤10）。

不写时目录出口按「必填角色数」兜底，**往往偏少**（视频 / 音频参考在动作里多是可选的，
只数必填就补不出来）。声明的张数会无条件生效，建议按厂商文档写真实值。

补出来的槽位只在**云端接入**上生效（`source_kind` = `external` / `cloud`）。本地工作流能吃几张
素材由契约槽位决定，按动作补会让一条纯文生图模板凭空长出上传位。

### 6.4 `inputs` / `params`

`inputs` 是素材槽，桶名只有三个：`images` / `videos` / `audios`（和请求体里的
`{{refs.images}}`、画布上传区同一组名字）。每桶只写三个字段：

| 字段 | 含义 |
| --- | --- |
| `max` | 能吃几张（`images` ≤ 64，`videos` / `audios` ≤ 10） |
| `slots` | 真实槽名；云端型号通常留空数组，由目录出口按动作补 `max` |
| `label` | 这一桶的标题（可省，界面按类别给默认文案） |

写单数（`image`）或自造桶名（`max_ref`）装包时就拒 —— 它能装进来，但运行时静默不生效，
界面上传位根本不出现。不写 `inputs` 也行：目录出口按 `capabilities.ops` 的必填角色 +
`max*References` 补。

`params` 是型号层对契约参数的覆盖，只写差异；中文名与档位从契约继承。

### 6.5 `apps`：AI 应用

```jsonc
{"id": "image-gen", "type": "contract", "model_id": "example/example-image-1", "label": "示例生图"}
{"id": "my-flow", "type": "workflow", "workflow": "config/workflows/my-flow.json"}
```

`contract` 型必须有 `model_id`；`workflow` 型的路径必须在 `config/workflows/` 下。
停用 / 卸载只下架，不删用户文件。

---

## 7. 成本预估（可选）

三层写法，越往下越具体：

```jsonc
"cost_estimate": "¥0.28/次"
"cost_estimate": {"amount": 0.28, "currency": "CNY", "unit": "次", "note": "按公开价目表估算"}
"cost_estimate": {"currency":"CNY","unit":"次","rules":[
  {"amount":0.056,"per":"seconds","when":{"seconds":{"min":1,"max":5}},"label":"5 秒内"},
  {"amount":0.08,"per":"seconds","when":{"seconds":{"min":6}},"label":"长视频"}]}
```

`rules` 按顺序取第一条命中；`when` 的键必须在 `params` 里；`min_amount`/`max_amount` 兜住离谱值。
**不写公式、不写占位符、不猜价**。没命中时接口回「厂商未提供预估」，绝不拿 0 冒充免费。

只读试算：`POST /api/gen/estimate {"model_id": "...", "params": {"seconds": 5}}`。

---

## 8. 装进产品：四步

1. **打包**：`python scripts/pack_plugin.py examples/plugins/vendor-demo`
   （脚本会调服务端同一个 `inspect_zip()` 自检，坏包当场报错并把 zip 删掉）
2. **导入**：把 zip 拖进 `/plugins` → 看预览（appid / 厂商 / 契约数 / 型号数 / 权限 / SHA-256）
   → 确认导入（此时还不启用）。可改 `data_dir` / `config_dir`，默认落在 `data/plugin-data/<appid>/`。
3. **启用**：厂商下拉、契约库、节点类型当场刷新（不用重启）。
4. **建连接**：`模型接入 → 新建连接` → 选这家厂商 → 站点与鉴权已预填 → 只填自己的 Key
   → 点「测连接」打 `probe.path`（只读、不生成、不扣费）。

停用 / 卸载：厂商从下拉消失、型号从菜单消失、工作流型应用下架；
`data/providers.json` 里的连接与 Key **不删**，重装即恢复。老画布上已引用的型号 id 保留在 JSON 里，
不丢数据，只是不可选。

细节（预览项、目录覆盖提示、插件界面）见 [CHANNELS.md](CHANNELS.md)。

---

## 9. 常见报错对照

| 报错（校验器原话） | 原因 |
| --- | --- |
| `模型 X 用了不认识的动作：image.i2i；可用：…` | `ops` 写了词表外的名字，改用 `image.edit` |
| `异步协议必须声明 response.taskId（任务号在响应里的路径）` | `mode=async` 但没写 `taskId` |
| `poll.path 必须包含 {{task_id}}` | 轮询地址写死了，每次都查同一个任务 |
| `同步协议必须声明 response.urls（产物地址在响应里的路径）` | `mode=sync` 却没写产物路径 |
| `模型 X 引用了不存在的契约：Y` | `contract` 的名字和 `contracts` 的键不一致 |
| `厂商 X 的 policy_id 不认识` | `policy_id` 不在 §4 那六个里 |
| `厂商 X 没有可用的 API 地址` | `sites[].base` 不是 http(s) |
| `v2 包缺入口页 ui/index.html` | `entry` 写错，或 `ui/` 下没这个文件 |
| `v2 包的前端文件只能放在 ui/ 下：x.js` | `.js` / `.html` 放到了包根或 `config/` |
| `v2 包应在 config/ 下带至少一份默认配置 JSON` | `config/` 是空的 |
| `registration 里不许写密钥值，密钥由主程序生成` | 写了 `key` / `secret` / `token` / `value` |
| `契约 X 不合法：… 指向别的域名` | 用了 `pathMode=origin` 但地址不是 `sites[0].base` |
| `包解压后体积超过限制` / `压缩包压缩比异常` | 超过 16 MB 或触发 zip 炸弹判定 |
| `模型 X 的 maxImageReferences 必须在 0–64 之间` | 张数超范围（视频 / 音频各 10） |
| `contracts.X.params.ratio 是上游字段名，请改用标准名 aspect_ratio` | 参数键写成上游名（`ratio` / `seconds` / `n` / `batch_size` / `duration_seconds`），见 §5.3 |
| `模型 X 的 inputs.image 不认识；只能用 images / videos / audios` | 素材桶写成单数或自造名，运行时静默不生效 |
| `模型 X 的 inputs.images.max_ref 有未知字段` | 桶里只能写 `max` / `slots` / `label` |
| `模型 X 的参数与产物类别不符：aspect_ratio（image 模型没有画幅…）` | 照抄了别的产物的参数模板（音频型号挂比例、图片型号挂时长） |

---

## 10. 红线

- 包里**不许**有后端可执行代码、明文密钥、外链脚本。
- 厂商域名不许写进按钮文案当卖点（名字归数据，不归文案）。
- `static_unverified` 不许冒充 `remote`：候选型号以远端目录或实测为准。
- 插件不直接写前端：界面只渲染目录声明，不为某家新增按钮。
- 沙箱 iframe 拿不到主站 cookie / localStorage；桥权限按最小集申请。
- 卸载不删用户数据；重新启用要能原地恢复。
