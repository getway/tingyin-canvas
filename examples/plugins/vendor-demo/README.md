# 示例聚合站（最小厂商插件）

**最小可跑的第三方 API 适配包**：一家站、两份契约、两条型号，5 个文件、约 8 KB。
它的用途是当模板 —— 把 `https://api.example.com` 换成你自己的站、把契约里的路径换成你的端点，
就能接任何「提交拿任务号 → 轮询取产物」形态的 REST 生成 API。

完整字段规范见 [docs/PROVIDER-PLUGIN-SPEC.md](../../../docs/PROVIDER-PLUGIN-SPEC.md)。

## 打包与安装

```bat
python scripts\pack_plugin.py examples\plugins\vendor-demo
```

把生成的 zip 拖进 `/plugins` → 预览（appid / 厂商 / 契约数 / 型号数 / 权限 / SHA-256）→ 确认导入 → 启用。
启用后到「模型接入 → 新建连接」，厂商下拉直接有 **示例聚合站**，站点与 Bearer 前缀已预填，
只填自己的 Key，点「测连接」打 `/v1/models`（只读、不生成、不扣费）。

**两处会卡住新手的地方**（本包是真机跑通的，这两步是正常行为不是 bug）：

1. **「测连接」一定失败** —— `example.com` 是保留域名，没有服务。确认无误后点「强制启用」
   （或先把 base 改成自己的站再测）。
2. **启用后型号不会自动出现在画布** —— 目录只显示用户自己采纳过的型号
   （「我没有添加的服务商就不要自己显示」）。要到「新建连接 → 选示例聚合站」里
   拉取目录或采纳预设型号，`example/example-image-1` 与 `example/example-video-1` 才会进菜单。

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 全部声明：厂商预设、两份契约、两条型号 |
| `config/defaults.json` | 出厂配置，**不含任何 Key**；v2 要求 `config/` 下至少一份 JSON |
| `ui/index.html` | 沙箱界面入口（v2 要求 `entry` 必须是 `ui/<名字>.html`） |
| `ui/app.js` | 经 postMessage 桥读自己的出厂配置，不发网络请求 |
| `ui/app.css` | 样式 |

## 包在声明什么（`manifest.json` 的四个关键段）

**① `vendor_preset` —— 厂商下拉里出现的那一条**

```jsonc
{
  "id": "example",                          // 厂商 id，选中的就是这个
  "label": "示例聚合站",
  "policy_id": "media-async",               // 必须是 provider_policies 里已有的策略
  "probe": { "path": "/v1/models" },        // 「测连接」打的只读端点
  "auth": { "mode": "header", "header": "Authorization", "prefix": "Bearer " },
  "sites": [{ "id": "main", "base": "https://api.example.com" }],  // 只到域名
  "protocols": { "image": "demo-image", "video": "demo-video" }
}
```

**② `contracts` —— 请求怎么发、结果从哪读**

`pathMode: "append"` 表示 path 拼在 base 后面。异步协议必须写
`response.taskId`（任务号在响应里的路径）和 `poll.path`（里面必须有 `{{task_id}}`）。
占位符：`{{prompt}}`、`{{params.<参数名>}}`、`{{refs.images|videos|audios}}`、`{{task_id}}`。

`{{params.model}}` 在提交时会被换成**上游认的型号名**，不是本地 id —— 所以契约里照写它，别自己拼 id。

**③ `models` —— 画布与 AI 应用库里出现的那几条**

```jsonc
{
  "id": "example/example-image-1",
  "uses": ["generate"], "kinds": ["image"], "outputs": ["image"],
  "capabilities": {
    "ops": ["image.t2i", "image.edit", "image.r2i"],   // 三档模式
    "maxImageReferences": 4                            // 能吃几张参考图
  },
  "contract": "demo-image",
  "billing": "credits"
}
```

**④ `capabilities.ops` —— 界面上的「模式」就是这一行**

动作名**必须**取自固定词表，写错装包时直接 400（不会静默退回「文生图」）：

| 类别 | 可用值 | 界面上显示 |
| --- | --- | --- |
| 图片 | `image.t2i` / `image.edit` / `image.r2i` | 文生图 / 图生图 / 参考生图 |
| 视频 | `video.t2v` / `video.i2v` / `video.flf2v` / `video.r2v` | 文生视频 / 图生视频 / 首尾帧视频 / 参考生视频 |
| 音频 | `audio.tts` | 语音合成 |
| 文本 | `text.chat` | 对话 |

区别只在**槽位含义**，不在请求形状：

- `image.edit`：吃一张**待改原图**（上游叫 image-to-image）
- `image.r2i`：吃**主体参考图**（上游叫 reference / subject reference）
- 两者可以同时声明 —— 同一个型号既能改图也能拿参考图生成

`maxImageReferences` / `maxVideoReferences`（≤10）/ `maxAudioReferences`（≤10）决定画布上能挂几个素材。
不写时按「必填角色数」兜底，往往偏少，**建议显式写**。

## 参数与素材也按同一套名字（否则界面按包分叉）

这颗「比例」在你家叫 `ratio`、在别家叫 `aspect_ratio`，界面就得写两套判断。所以
**参数键只能用标准名**，装包时逐个校验：

| 标准名 | 控件 | 你会拿它填请求体的哪个位置 |
| --- | --- | --- |
| `aspect_ratio` | 比例格子 | `"size": "{{params.aspect_ratio}}"`（或 `metadata.ratio`） |
| `tier` | 清晰度 / 分辨率档 | `"resolution": "{{params.tier}}"` |
| `duration` | 时长（秒） | `"duration": "{{params.duration}}"` |
| `count` | 张数 / 条数 | `"n": "{{params.count}}"` |
| `seed` | 随机种子 | `"seed": "{{params.seed}}"` |
| `negative_prompt` | 反向提示词 | `"negative_prompt": "{{params.negative_prompt}}"` |

本包示范了三件容易写错的事：

1. **只写差异**：`aspect_ratio` 只挑了 5 个比例、`tier` 只留 1K/2K，中文名与文案由标准面出；
2. **私有开关必须带中文名**：`watermark` / `generate_audio` 不是标准参数，所以写
   `{"label": "AI 水印", "type": "bool"}`，裸英文键会装包失败；
3. **上游要字符串就写 `text`**：`duration` 声明成 `text` 时默认值保持 `"5"`，
   不会被悄悄转成数字 `5`。

`inputs` 的桶名只有 `images` / `videos` / `audios`（和 `{{refs.*}}` 同一组），
每桶只写 `max`（几张）/ `slots` / `label`。本包不写 `inputs`，让目录出口按
`maxImageReferences` 补 —— 两种写法等价，显式写更适合「槽位有讲究」的厂商。

装完之后，应用页与画布节点卡的**顺序、中文名、「通用参数 / 自定义参数」分段**都由
服务端 `param_panel` 统一算：本包的图片型号是「通用：画面比例 / 清晰度 / 张数 / 随机种子
+ 自定义：AI 水印」，视频型号是「通用：画面比例 / 分辨率 / 时长 / 随机种子 +
自定义：生成声音」。

## 改成你自己的站：四步

1. **改地址**：`vendor_preset.sites[0].base` + `defaults.base` → 你的域名（只到域名，别带 `/v1`）。
2. **改端点**：两份契约里的 `submit.path` / `poll.path`。
3. **改型号名**：`vendor_preset.models[].name`（上游认的名字）与 `models[].id`（本地 id，形如 `<厂商>/<型号>`）。
4. **改模式与上限**：`capabilities.ops` 只留上游真支持的那几档；`maxImageReferences` 按文档写真实张数。

改完跑一次自检，它会用主程序同一套校验器验包：

```bat
python scripts\pack_plugin.py examples\plugins\vendor-demo
```

## 常见报错（都是校验器原话）

| 报错 | 原因 |
| --- | --- |
| `模型 X 用了不认识的动作：image.i2i；可用：…` | `ops` 写了词表外的名字，改用 `image.edit` |
| `异步协议必须声明 response.taskId（任务号在响应里的路径）` | `response.mode=async` 但没写 `taskId` |
| `poll.path 必须包含 {{task_id}}` | 轮询地址写成固定值，每次都查同一个任务 |
| `同步协议必须声明 response.urls` | `mode=sync` 却没写产物地址路径 |
| `模型 X 引用了不存在的契约：Y` | `contract` 的名字和 `contracts` 的键不一致 |
| `v2 包缺入口页 ui/index.html` | `entry` 写错，或 `ui/` 下没有这个文件 |
| `v2 包应在 config/ 下带至少一份默认配置 JSON` | `config/` 是空的 |
| `契约 X 不合法：… pathMode=origin 指向别的域名` | 用了 `origin` 但地址不是 `sites[0].base` |
| `contracts.X.params.ratio 是上游字段名，请改用标准名 aspect_ratio` | 参数键写成上游名（`ratio` / `seconds` / `n` / `batch_size`） |
| `模型 X 的 inputs.image 不认识；只能用 images / videos / audios` | 素材桶写成单数，运行时静默不生效 |
| `模型 X 的参数与产物类别不符：…` | 照抄了别的产物的模板（音频型号挂比例 / 图片型号挂时长） |

## 边界

- 包里没有 Python、没有后端入口、没有明文 Key、没有外链脚本。
- 卸载后厂商从下拉消失；用户已保存的连接与 Key 不删，重装即恢复。
- `example.com` 是保留域名，**不会真的生成**；它只是让包能通过校验并演示结构。
