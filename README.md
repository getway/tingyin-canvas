<div align="center">

# 听音 Canvas

**面向 AI 视频创作的开源无限画布工作台**

别人负责更快出片，这里负责**每一镜都能说清楚是怎么来的**。

[![Version](https://img.shields.io/badge/version-0.2.44-6366f1)](docs/RELEASE.md)
[![Python](https://img.shields.io/badge/Python-3.10%2B-3776ab)](docs/QUICKSTART.md)
[![Runtime deps](https://img.shields.io/badge/runtime%20deps-6-22c55e)](requirements.txt)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSING.md)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-6b7280)](docs/DESKTOP.md)

[![⬇ Windows 安装包](https://img.shields.io/badge/⬇_Windows_安装包-夸克网盘-22c55e?style=for-the-badge)](https://pan.quark.cn/s/14fcc3710ebd?pwd=9wnH)
[![☁ 云端一键体验](https://img.shields.io/badge/☁_云端一键体验-仙宫云镜像-6366f1?style=for-the-badge)](https://www.xiangongyun.com/image/detail/bde10520-b973-44de-bdad-e49d3581f662)
[![▶ 本地跑起来](https://img.shields.io/badge/▶_本地跑起来-15_分钟上手-f59e0b?style=for-the-badge)](docs/QUICKSTART.md)

<img src="docs/images/home.webp" alt="听音 Canvas 工作台首页：灵感上画布，成片跑出来" width="920">

<sub>工作台首页：画布、灵感市集、AI 应用、资产库，一处进出。Windows 安装包提取码 <code>9wnH</code>，装法与升级见 <a href="docs/DESKTOP.md">DESKTOP.md</a>。</sub>

[为什么是听音](#为什么是听音) · [界面展示](#界面展示) · [功能全景](#功能全景) · [云端 GPU](#云端-gpu仙宫云) · [快速开始](#快速开始) · [模板一览](#模板一览) · [架构一瞥](#架构一瞥) · [文档导航](#文档导航) · [常见问题](#常见问题) · [贡献与许可](#贡献与许可)

</div>

---

## 为什么是听音

做一条由十几个镜头组成的片子，难的不是生成某一镜，是**说清楚每一镜是怎么来的**：用了哪张参考图、哪个 seed、哪一版工作流。改到第五集再回头查，普通工具给不出答案。

听音把每个镜头、每张参考图、每段提示词都做成一张独立卡片，用线连起来表示「这一镜用了哪张图」。

|  | 普通生成工具 | 听音 Canvas |
| --- | --- | --- |
| 改一镜 | 整条重来，或手动拼凑 | 只重新生成这一镜，其他镜头原样保留 |
| 参考关系 | 藏在参数面板和聊天记录里 | 连线即引用，看图就知道用了谁 |
| 版本 | 新结果覆盖旧结果 | 每张卡存自己的版本，左右滑动对比，随时用回旧版 |
| 复现 | 凭记忆凑参数 | 每次提交留跑片快照，可核验、可按当时字节原样重跑 |
| 资产 | 生成产物散落各处 | 手动收录进资产库，分类、备注、提示词都在 |

四条核心机制：

- **一张卡 = 一个镜头** —— 提示词、素材、版本、结果都挂在卡上，不用另开面板找。
- **连线 = 用了谁** —— 从素材卡拉线到镜头卡；连线顺序决定提示词里 `<Picture 1>` 指哪张。
- **跑片快照** —— 每次提交固化提示词、参数、seed、最终工作流副本与素材 sha256 指纹，事后可核验、可重跑。
- **本地优先** —— 数据就是本机 JSON 文件；没有账号、没有云同步、删除只软删。

---

## 一次典型创作长什么样

1. **攒素材** —— 角色、场景、道具参考图拖进画布，或从灵感市集把配方送进来；重要的收进资产库并写备注。
2. **搭分镜** —— 双击建镜头节点，把参考图连到镜头上，提示词里用 `<Picture 1>` 精确指它；配音、口播音频同样连线接入。
3. **选模型生成** —— 节点上选模板或云端模型，设比例、清晰度、时长，点生成；排队与进度就在卡上，不满意的版本不覆盖旧版。
4. **逐镜打磨** —— 哪一镜不行改哪一镜：换参考图、改提示词、局部重绘、截尾帧接续下一段；版本左右滑动对比，选定哪版用哪版。
5. **交付与留档** —— 产物手动收录资产库，画布整包导出；每条跑片快照可导出清单，评审时每一镜的来历一目了然。

| 适合谁 | 怎么用 |
| --- | --- |
| AI 短片 / 短剧创作者 | 分镜台搭全片，逐镜重跑，角色与场景参考图连线复用 |
| 漫剧 / 小说推文团队 | 资产库管角色设定，模板批量出图，清单导出对评审 |
| ComfyUI 玩家 | 导入自己的工作流变成应用，参数与素材落点自动识别 |
| 没有显卡的人 | 云端 API 或仙宫云抢卡，本地画布照常用 |
| 想让 AI 干活的人 | 内置助手或 MCP 接入，AI 直接在你眼前的画布上建分镜 |

---

## 界面展示

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/canvas.webp" alt="分镜台：大闹天宫项目 154 个节点与参考连线">
      <br><b>分镜台</b> —— 一个节点一个镜头，连线就是参考关系；大项目缩到最小看全片结构，放大抠一镜细节。
    </td>
    <td width="50%">
      <img src="docs/images/apps.webp" alt="AI 应用库：本地模板与云端模型统一管理">
      <br><b>AI 应用库</b> —— 本地模板、导入的 ComfyUI 工作流、云端模型排在一起，按用途分组、设为默认。
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/market.webp" alt="灵感市集：精选配方与提示词库">
      <br><b>灵感市集</b> —— 12 条精选配方 + 11 个提示词来源（4800 余条），看中哪条把提示词与参考图一键送进画布。
    </td>
    <td width="50%">
      <img src="docs/images/home.webp" alt="工作台首页：画布与灵感总览">
      <br><b>工作台</b> —— 最近画布、灵感配方、资产与任务记录，一处进出；搜灵感、提示词、画风直达。
    </td>
  </tr>
</table>

---

## 功能全景

### 画布与可核验

| 功能 | 具体能做什么 |
| --- | --- |
| 无限画布 | 节点随便摆；框选批量操作、分组归类、一键按镜头顺序排版；画布可存版本、整包导出导入。 |
| 单镜重跑 | 每张卡独立生成与存版本。第 8 镜不满意就只重跑第 8 镜。 |
| 镜头接续 | 上一段尾帧喂给下一段，接得上接不上，看连线就知道。 |
| 跑片快照 | 固化提示词、参数、seed、**最终工作流副本**（已应用参数、已随机化 seed，就是吃进 ComfyUI 的那一份）、workflow 与每个素材的 sha256 指纹、「Picture 顺序 → 文件名」映射。 |
| 按快照重跑 | 拿当时的 workflow 副本 inline 提交、显式锁 seed，不经过模板映射 —— 等同按当时字节原样再跑一次。 |
| 指纹核验与清单 | 任何快照都能核验工作流与素材是否还是当时那一份；整张画布的快照可导出 Markdown 表格贴进评审文档。 |
| 节点留痕 | 每个节点存最后一次生成的完整记录与历史：任务号、快照号、模型、提示词、参数、产物清单。 |

### 生成

| 功能 | 具体能做什么 |
| --- | --- |
| 视频模板 ×5 | 无损融合（默认，1.0MP 一次出片带音轨，9 图 / 3 视频 / 3 音频参考，最长 15 秒）、满血 5 图 0.7MP 草稿、口型贴轨、段间锚点接续、口播锚点接续。 |
| 图片模板 ×6 | Qwen2.1 Turbo 九步：生图 / 多图编辑 / 局部重绘 / 元素移除 / 扩图；另有 MOSS 照片感生图（25 步）。 |
| 一个下拉选全部模型 | 本地模板、云端模型、第三方 API 按用途分组排在同一条里；视频节点只列视频模型，图片节点只列图片模型。 |
| 导入 ComfyUI 工作流 | 自动认出参数与素材落点，装好即用；也能把一条应用打包成 `.libapp` 发出去。 |
| 接云端 API | 设置 → 模型接入，任意 OpenAI 兼容接口都能挂；Key 只写不读。 |
| 节点工具 | 右键调用：局部重绘 / 元素移除 / 扩图、截帧与截首尾帧、音频分段、滑动对比、图片超分。**结果一律落在新节点上，原素材不动。** |

### AI 助手与 MCP

| 功能 | 具体能做什么 |
| --- | --- |
| 内置 AI 助手 | 画布侧栏直接对话，不依赖外部客户端；模型走 OpenAI 兼容接口，测试连接会真发一轮最小对话并报模型名与延迟。 |
| MCP 服务 | 34 个工具：13 个改磁盘上的画布文件，21 个推到你看的那一屏；开实况桥后 AI 每步当场可见。 |
| 交给外部 Agent | Claude Desktop、Cursor 等 MCP 客户端复制一段 JSON 即可接入，见 [MCP.md](docs/MCP.md)。 |

### 资产与分镜

| 功能 | 具体能做什么 |
| --- | --- |
| 资产库 | 手动收录素材、自定义分类、写提示词备注；生成产物不会偷偷入库，要存才存。 |
| 灵感市集 | 精选配方自带成品示例与尺寸；提示词库按类目风格筛，「提示词 + 参考图」两个节点一键送进画布。 |
| 本地优先 | 数据在 `SIMPLE_HOME` 下的 `data/` `assets/` `logs/`；画布备份按份轮转（30 份），快照不随它轮转，查得到「第三条提示词当时长什么样」。 |

### 云端 GPU（仙宫云）

没有显卡、或本地显卡跑不动视频模板时，把算力放到云端 —— 本地画布照常用，生成在远端跑。

| 功能 | 具体能做什么 |
| --- | --- |
| 一键抢卡部署 | 设置 → 云端 GPU 填一次仙宫云访问令牌（只写不读），选 GPU 优先级点「一键抢卡」：没卡按可配频率（10 秒 / 30 秒 / 1 分钟 / 5 分钟或自定义）持续等待重试，抢到自动部署听音镜像。 |
| 多渠道通知 | 邮件、飞书机器人、QQ（OneBot）、通用 webhook 任选配置；开始抢卡、部署成功（含画布与 ComfyUI 链接）、余额低、销毁前提醒、已销毁都会通知到你。 |
| 定时销毁 | 部署时设 N 小时后或指定时刻自动销毁，可延期、可取消；服务重启后自动对账，过期补销毁，不漏计费。 |
| 远端像本地一样用 | 实例就绪后远端 ComfyUI 自动登记为执行渠道并切换默认，生成、进度、取消、回填全走原有链路；画布顶栏可见 GPU 型号、运行时长、预估费用与销毁倒计时；销毁后自动切回本地渠道。 |
| 开箱镜像 | [听音画布集成版（v2）镜像](https://www.xiangongyun.com/image/detail/bde10520-b973-44de-bdad-e49d3581f662) 内置画布 + ComfyUI + 工作流模板，打开就能用；新用户可经[邀请链接注册](https://www.xiangongyun.com/register/F5ITKQ)。GPU 与镜像价格以仙宫云平台为准。 |

---

## 快速开始

三条路选一条。共同点：**本项目不含模型权重，也不在本机跑推理** —— 生成交给 ComfyUI（本地或云端）或云端 API。

### 路线一：Windows 安装包（最省事）

适合：Windows 用户，不想碰 Python 和命令行。本机有显卡可接本地 ComfyUI，没有就接云端 API 或云端 GPU。

1. 到[夸克网盘](https://pan.quark.cn/s/14fcc3710ebd?pwd=9wnH)（提取码 `9wnH`）下载 `听音画布-版本专用/windows安装包` 里版本号最新的安装包。
2. 双击安装，启动后自动进画布（独立窗口，端口固定 3200）。
3. 接生成：有 ComfyUI 就在设置里确认地址；没有就去「模型接入」挂云端 API，或开「云端 GPU」抢卡。
4. 安装、升级与数据位置见 [DESKTOP.md](docs/DESKTOP.md)。

### 路线二：仙宫云镜像（打开就能用）

适合：没有显卡、或想先完整体验生图生视频的人。画布与 ComfyUI 都在云端，按量计费，用完销毁。

1. 经[邀请链接](https://www.xiangongyun.com/register/F5ITKQ)注册仙宫云并充值（新用户额度以平台为准）。
2. 打开[听音画布集成版（v2）镜像](https://www.xiangongyun.com/image/detail/bde10520-b973-44de-bdad-e49d3581f662)，选一张 GPU（单卡即可）点「立即部署」；没卡时可用本地画布的「云端 GPU」一键抢卡持续等待。
3. 部署完成后在实例面板打开听音画布，首次按向导设管理员账号，数据目录填云存储路径，关机不丢。
4. 用完在面板或画布里销毁实例停费；本地画布用户也可只把远端 ComfyUI 接为执行渠道。

### 路线三：本地 Python（开发与自托管）

适合：想改代码、跑服务器、或全平台（Windows / Linux / macOS）自托管的人。画布本身不需要 GPU。

```bash
git clone https://github.com/getway/tingyin-canvas.git
cd tingyin-canvas
pip install -r requirements.txt   # Python 3.10+，六个运行依赖
python run.py                     # 打开 http://127.0.0.1:3200/
python run.py --check             # 启动前自检：依赖 / 数据根 / 端口 / ComfyUI / 缺哪些节点
```

Windows 可双击 `run.bat`，Linux / macOS 用 `./run.sh`。只想看界面、不装 ComfyUI：

```bash
SIMPLE_GENERATION_ENABLED=0 python run.py
```

第一次打开模板在、但生成不出图，不是坏了：模板写的是占位符文件名，权重要自己下载放到对应目录，再用 `.env` 的 `SIMPLE_MODEL_MAP` 映射，见 [DEPENDENCIES.md](docs/DEPENDENCIES.md)。15 分钟完整上手见 [QUICKSTART.md](docs/QUICKSTART.md)。

| 入口 | 地址 |
| --- | --- |
| 首页 / 画布管理 | <http://127.0.0.1:3200/> |
| 分镜台 | `http://127.0.0.1:3200/h3/<canvasId>` |
| AI 应用库 | <http://127.0.0.1:3200/apps> |
| 资产管理 | <http://127.0.0.1:3200/asset-manager.html> |
| AI 助手 | <http://127.0.0.1:3200/pipelines> |
| 模型接入 | <http://127.0.0.1:3200/model-providers> |
| 接口文档 | <http://127.0.0.1:3200/docs> |

数据默认落在仓库内 `data/` `assets/` `logs/`（已 gitignore）。长期使用建议搬到仓库外：

```bat
setx SIMPLE_HOME "%LOCALAPPDATA%\tingyin-canvas"
```

三种跑法跑的是**同一套后端，只换外壳**：桌面版启动前先探测端口，已有实例在跑就直接复用；关窗口时只回收它自己拉起的进程。Agent / MCP 是第三种外壳：设置里打开 MCP 服务即可，见 [MCP.md](docs/MCP.md)。

---

## 模板一览

源码仓库与安装包一致，开箱可用（**模型权重需自备**）：

| 类型 | 模板 | 参考槽 |
| --- | --- | --- |
| 视频 | 无损融合 · 单采满血（1.0MP，默认） | 9 图 / 3 视频 / 3 音频，最长 15 秒 |
| 视频 | 满血 5 图 · 单采 0.7MP（草稿） | 5 图 |
| 视频 | 口型贴轨（唱段 / 对白） | 音频 + 1–3 图 |
| 视频 | 段间锚点接续（多分镜无缝） | 上一段尾帧 |
| 视频 | 口播锚点接续（口型贴轨 + 段间锚点） | 音频 + 尾帧 + 参考图 |
| 图片 | Qwen2.1 Turbo 九步 · 生图 | 0–3 图 |
| 图片 | MOSS 照片感生图 · 25 步 | 0–1 图 |
| 图片 | Qwen2.1 Turbo 九步 · 多图编辑 | 1–3 图（`<image1>` `<image2>` 指定） |
| 图片 | Qwen2.1 Turbo 九步 · 局部重绘 | 原图 + 蒙版 |
| 图片 | Qwen2.1 Turbo 九步 · 元素移除 | 原图 + 蒙版 |
| 图片 | Qwen2.1 Turbo 九步 · 扩图 | 原图 |
| 工具 | 本地超分 · ESRGAN 4x | 图片 |
| 工具 | VOSR2 + SeedVR2 · 极速高清修复 | 图片 |

每套模板要放几张参考图、参数落在哪个节点，见 [default-templates.md](docs/default-templates.md)。视频插帧、截帧、滑动对比不是「另一个模型」，是节点工具，不会出现在选模型的下拉里。

---

## 架构一瞥

```mermaid
flowchart LR
    subgraph 本机["本机 · 单进程"]
        UI["原生 ES 前端<br/>零构建 · 无 npm / CDN"] --> API["FastAPI 后端<br/>6 个运行时依赖"]
        API --> DATA["本地优先数据<br/>JSON 文件 · 软删除"]
    end
    API -->|"生成任务"| LOCAL["本地 ComfyUI"]
    API -->|"生成任务"| CLOUD["云端 API 厂商"]
    API -->|"一键抢卡 / 部署 / 定时销毁"| XGY["仙宫云 GPU<br/>远端 ComfyUI 自动接入"]
    AGENT["AI 助手 / MCP 客户端<br/>34 个工具"] --> API
```

- **后端**：Python + FastAPI 单进程，六个运行依赖 —— `fastapi` `uvicorn` `python-multipart` `pillow` `httpx` `mcp`。不需要 torch、numpy，也没有要编译的东西。
- **前端**：原生 ES 模块，没有 npm / vite / CDN，断网照常开机。
- **数据**：`SIMPLE_HOME` 下的 JSON 文件与素材目录，没有账号体系与云同步。
- **生成**：全部委托 ComfyUI（本地 / 仙宫云远端）或云端 API；本仓库不含模型权重与推理引擎。

---

## 数据与安全

- **数据全在本机** —— 画布、资产、快照、日志都在 `SIMPLE_HOME` 下，就是普通文件，备份就是拷目录；删除只软删，进回收站可恢复。
- **凭据只写不读** —— 云端 API Key、仙宫云令牌、通知渠道密钥保存后界面只显示末四位，接口不回明文，日志与通知自动脱敏。
- **默认只听本机** —— 服务默认绑定 `127.0.0.1` 并校验 Host；要局域网访问，先在设置里开访问鉴权设账号密码，再改监听地址，面板会写清风险边界。
- **破坏性操作要确认** —— 销毁云端实例、删除渠道等动作都有确认框，并写明计费与数据后果，不给假入口、不静默执行。
- **云端 GPU 是你自己的账号** —— 抢卡、部署、销毁都走你填的仙宫云令牌调用平台 API，费用与实例都在你名下，画布不经手充值。

细节见 [PRIVACY.md](PRIVACY.md) 与 [CONFIG.md](docs/CONFIG.md)。

---

## 文档导航

不知道怎么找？[docs/README.md](docs/README.md) 按「你是谁、想干什么」导航。让 AI 读就给它 [llms.txt](llms.txt)。

| 想干什么 | 看哪篇 |
| --- | --- |
| 15 分钟装好、配好、出第一张图 | [QUICKSTART.md](docs/QUICKSTART.md) |
| 报错原文 → 真因 → 处理 | [FAQ.md](docs/FAQ.md) |
| 建节点、连线、提示词语法、分组、快捷键、版本、导入导出 | [CANVAS.md](docs/CANVAS.md) |
| 选模型、参数与分辨率、排队、任务中心、应用库 | [GENERATION.md](docs/GENERATION.md) |
| 裁剪、放大、重绘、移除、扩图、插帧、截帧、音频分段、滑动对比 | [MEDIA-TOOLS.md](docs/MEDIA-TOOLS.md) |
| 资产库、灵感市集、提示词模板 | [ASSETS.md](docs/ASSETS.md) |
| 13 套模板的素材与参数落点 | [default-templates.md](docs/default-templates.md) |
| Windows 桌面版：安装、升级、数据位置 | [DESKTOP.md](docs/DESKTOP.md) |
| 模型权重、占位符映射、节点包、依赖检查 | [DEPENDENCIES.md](docs/DEPENDENCIES.md) |
| 导入 ComfyUI 工作流、接外部 API、渠道与注册表 | [MODELS.md](docs/MODELS.md) |
| 渠道、插件、执行端与任务记录 | [CHANNELS.md](docs/CHANNELS.md) |
| AI 应用库：外部 API、`.libapp` 应用包、设为默认 | [APPS.md](docs/APPS.md) |
| 环境变量清单与数据根 | [CONFIG.md](docs/CONFIG.md) |
| MCP / CLI / 实况桥：把画布交给本地 Agent | [MCP.md](docs/MCP.md) |
| 34 个 MCP 工具的字典、场景配方与错误语义 | [MCP-TOOLS.md](docs/MCP-TOOLS.md) |
| HTTP 接口一览 | [API.md](docs/API.md) |
| 目录结构、节点标准、资源模型 | [INTERNALS.md](docs/INTERNALS.md) |
| 跑测试与验证 | [DEVELOPMENT.md](docs/DEVELOPMENT.md) |
| 打安装包、发布门禁 | [RELEASE.md](docs/RELEASE.md) |
| 改代码前必读：契约、红线、开源发布规范 | [AGENTS.md](AGENTS.md) |

---

## 常见问题

**Q：没有显卡能用吗？**
能。画布本身不需要 GPU；生成接云端 API，或用「云端 GPU」在仙宫云抢一张卡，远端 ComfyUI 会自动接入本地画布。只想整理分镜与资产，设 `SIMPLE_GENERATION_ENABLED=0` 即可。

**Q：模板在，但生成不出图？**
模板里写的是占位符文件名，权重需自备并用 `.env` 的 `SIMPLE_MODEL_MAP` 映射到真实文件名；`python run.py --check` 会逐项告诉你缺什么。见 [DEPENDENCIES.md](docs/DEPENDENCIES.md)。

**Q：数据存在哪，会不会被上传？**
全在本机 `SIMPLE_HOME` 下的 JSON 文件与素材目录；没有账号、没有云同步、没有后台轮询，删除只软删。见 [PRIVACY.md](PRIVACY.md)。

**Q：云端 GPU 没卡怎么办？**
一键抢卡会按你设的频率持续等待重试，抢到后通过邮件 / 飞书 / QQ 通知你；也可设最长等待与预算上限，余额不足会停下来提醒，不会闷头烧钱。

**Q：能商用吗？**
核心 Apache-2.0（含专利授权），可以商用、闭源分发、收费部署，保留 `LICENSE` / `NOTICE` / 版权声明即可；`examples/` 为 MIT。见 [LICENSING.md](LICENSING.md)。

**Q：报错了去哪查？**
先查 [FAQ.md](docs/FAQ.md)（按报错原文索引）；报 Bug 请带 `python run.py --check` 输出，生成失败附任务 ID 与 `logs/` 对应片段。

更多问题见 [FAQ.md](docs/FAQ.md)。

---

## 边界：明确不做的

- **不带模型权重**，不内置推理引擎；生成能力取决于你接的 ComfyUI 或云端账号。
- **没有账号体系、云同步、多人协作**；数据全在本机（云端 GPU 是你自己的仙宫云账号与实例）。
- **资产库只手动收录**：没有目录扫描、自动同步、后台轮询；生成产物也不会自动入库。
- **不加前端构建链**（无 npm / vite / CDN），不引入需要编译的依赖。
- **3D 导演台 / 白模预演：不做**。这类功能要一整套三维引擎与美术资产，和「几个 pip 依赖、无前端构建链、数据是 JSON 文件」的产品形态冲突。我们的选择是把精力放在「每一镜的来源可核验」上 —— 预演解决的是"拍之前先看走位"，我们解决的是"拍之后说得清"。需要预演的团队，建议用专门工具做好预演，再把预演出的构图当参考图连进画布：画布的连线本来就吃参考图。
- 提示词库、星图工作台、画布 V2：不做，相关入口会明确说明。

---

## 贡献与许可

- 改代码前先读 [AGENTS.md](AGENTS.md) —— 里面写着不能碰的红线（共用的画布基线、URL 契约、依赖白名单、用户数据只增不毁等）与开源发布规范。
- 跑一遍门禁再提 PR：`python -m unittest tests.test_core`、`python tests/test_e2e.py`、`python scripts/open_source_check.py`。
- 报 Bug 请带上 `python run.py --check` 的输出；报生成失败请附任务 ID 与 `logs/` 里对应片段。

核心 Apache License 2.0（含专利授权与报复条款），`examples/` 下的示例与插件作者材料 **MIT**（分层授权）。可以商用、可以闭源分发、可以收费部署；条件是保留 `LICENSE` / `NOTICE` / 版权声明。

版权所有 © 2026 沈听音（抖音同名）

分层授权与商标规则见 [LICENSING.md](LICENSING.md)，数据与隐私见 [PRIVACY.md](PRIVACY.md)，第三方依赖与声明见 [NOTICE](NOTICE)。仓库不包含任何模型权重；工作流里写的是占位符文件名，真实文件名由你在 `.env` 里指定。

如果这个项目帮你省了时间，欢迎点个 Star，或把画布整包导出分享给同行 —— 每一镜都说得清来历的片子，值得被更多人看见。
