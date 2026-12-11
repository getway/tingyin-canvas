# AGENTS.md · 契约与接手指南（v3）

> **改代码前先读本文件**；项目是什么、怎么跑、接口有哪些见 `README.md`，版权与第三方依赖见 `NOTICE`。
>
> **契约优先于个人偏好**：觉得某条不合理，先改这份文件（并说明理由），再改代码。代码是契约的实现，
> 不是反过来。
>
> **日志与细节原文都不在这里**：按批次的现场 / 根因 / 修法 / 门禁数字，以及各章被收起来的逐字段清单与实测数字，
> 全在 `docs/history/`（**本机私有，不入库、不上云**；见 §26，按「归档 N」查）。
> 本文件只回答三件事 —— 什么不能碰（§3 红线）、怎么算完成（§6 门禁）、这类改动该落在哪。
>
> 读法：先 §3 + §6，再按你要动的区域挑一节；`§N.M` 是本文件的编号，代码注释里的
> `AGENTS 9.5` 指的就是这里的小节。

---

## 目录

| § | 主题 | 什么时候读 |
| --- | --- | --- |
| 1 | 定位与不做的事 | 判断某功能该不该存在 |
| 2 | 命名规约 | 改文案、页面标题、品牌图形 |
| 3 | 红线 R1–R20 | 动手之前 |
| 4 | 开源发布规范 | 新增依赖、新增目录、发布前 |
| 5 | 分支与提交 | 每次提交 |
| 6 | 验收门禁 | 改完必跑 |
| 7 | 前端：基线 + 补丁层 + UI 验收 | 改 `static/` |
| 8 | 静态资源与主题 | 改样式、改版本戳、改主题 |
| 9 | 页面与设置 | 改导航、设置弹窗、MCP 开关 |
| 10 | 导入导出 | 碰导入链、碰画布包 |
| 11 | 插件 v2 | 碰插件包与执行端归属 |
| 12 | 生成通道 | 接模型、接工作流 |
| 13 | 渠道与模型接入 | 碰渠道、厂商、模型分类 |
| 14 | 画布选模型 | 碰模型下拉与参数栏 |
| 15 | 工作流契约 | 碰参数、占位符、互通中心 |
| 16 | 画布节点标准 | 新增节点类型 |
| 17 | 画布资源模型 | 碰节点资源与工具绑定 |
| 18 | 任务、并发与流水线 | 碰调度、流水线、媒体操作 |
| 19 | AI 助手 | 碰全局助手面板 |
| 20 | 桌面壳（Tauri） | 碰窗口、打包、外链 |
| 21 | 代码地图 | 找文件在哪 |
| 22 | 不变量 | 重构前 |
| 23 | 已知坑 | 排查怪现象 |
| 24 | 与完整版的关系 | 同步基线前 |
| 25 | 许可与来源 | 引入第三方 |
| 26 | 工作日志与旧编号索引 | 查历史、找旧号 |
| 27 | 技能包 | 装外部规则库、按页读原文 |

## 1. 一句话定位


画布产品的轻量版：**无限画布（分镜台）+ 画布管理 + 手动资产库 + 统一生成通道**。

- 前端画布与完整版**同一份基线**（`static/js/h3-canvas.js`、`static/css/h3-canvas.css`），
  补丁层整套一致 → 观感、交互不分叉。
- 后端自己实现，只保留一条**生成通道**：本地 ComfyUI（含 H3 引擎）与「模型接入」登记的厂商
  （云端只走通用接入，不接 RunningHub）。
- 资产库只有「手动收录」一种形态：没有目录扫描、没有自动同步、没有后台轮询。
  生成产物**也不会**自动入库——要进库就点「保存到我的资产」。

明确不做：提示词库、星图工作台、3D 导演台、画布 V2、云端账号体系、工作流互通入口（页面保留可直达，生成链不受影响）。
（AI 助手对话后端已实现；本地 CLI / ACP provider 为后续阶段。）
这几个入口在前端可能还在（跟完整版一致），后端一律回 501 + 中文原因，列表类返回空数组。

## 2. 命名规约（优先级高于历史记录）

**产品名只有一个：听音。** 只出现在每页 logo 旁的 `.brand-name` / `.h3-side-name`、启动横幅、
OpenAPI 标题、README / NOTICE 的产品名位置。

- 其余用户可见文案只用**功能名**：`分镜台`、`画布管理`、`AI 应用`、`模型应用`、`参数面板`、
  `资产管理`、`插件管理`、`插件界面`、`工作流互通`。页面 `<title>` 只写功能名，不带「· 听音」后缀。
- 默认新建画布名统一 `画布`（`canvas-list.js` 两处、`h3-canvas.js` 一处、`routes_canvas.py` 一处）。
- **侧栏品牌图形 16 页统一**，唯一来源是 `scripts/brand_icon_sync.py` 的 `BRAND_SVG`：改图改那里，
  再跑 `python scripts/brand_icon_sync.py`；`--check` 由
  `test_brand_icon_is_uniform_across_pages` 每次门禁执行，手改任何一页当场红。
- 现用图形：**五根波形柱**（高 6.8 / 13.2 / 18 / 10.8 / 4.8，x 起步 2.1、间距 1.7、宽 2.6、
  圆头 r1.3），中柱最高，五档 opacity（.5/.72/1/.8/.45）。不需要任何附加元素就能在 21px 下
  读成音频。**不要重提以下方案**：声波扩散（像 wifi）、单轨+进度头（像加号）、四轨时间线
  （像筛选器）、音量阶梯（像文字段落）、双轨+播放头（像滑块）、三横线的任何变体、各页功能 SVG。
- 容器是径向渐变（左上有光源）+ 顶面玻璃高光 + 内描边 + 品牌色外晕：自建页在 `shell.css`，
  画布页在补丁层 `canvas-node-ux.css`，**`h3-canvas.css` 基线一字不改**（R3）。
- favicon 与侧栏**同构**：`brand_icon_sync.py --icon` 按同一份 24 网格重画
  `static/images/logo.png`；`<link rel="icon">` 16 页统一指向它，版本戳由出口注入（§8.1）。
  **不许往侧栏塞 `<img src="/static/images/logo.png">`**。
- **不随品牌改名**（改了丢数据或破兼容）：`format` 值（`storyboard-canvas`、`storyboard-package`、
  `storyboard-channel-plugin`）、`sourceType='libtv'` / `node.libtv` / `__libtv` 协议字段。
- 导出元数据 `generator.app`、导出 zip 文件名前缀、`SIMPLE_HOME` 默认目录名与 `.env` 里的路径注释、
  `LICENSE` / `NOTICE` 的 `tingyin-canvas contributors` 版权署名，统一用 `tingyin-canvas`；
  旧值只出现在旧导出文件里，导入链不校验 `generator.app`，旧文件照常导入。
- `AGENTS.md` 历史日志、`tests/功能测试报告.md` 里的旧名属**归档记录**，不追溯改写。

## 3. 红线


| # | 约束 |
| --- | --- |
| R1 | `data/`、`assets/`、`logs/`、`tmp_*`、`.env`、`*.db` 一律不进版本库；长期部署用 `SIMPLE_HOME` 把运行数据搬到仓库外 |
| R2 | 用户数据只增不毁：删除只能软删（`deleted_at`）或显式 `purge`；写盘先 `tmp + os.replace` |
| R3 | `static/js/h3-canvas.js`、`static/css/h3-canvas.css` 与完整版共用同一份基线，**默认不改**；指纹**现算**（`python scripts/baseline_fingerprint.py`），文档里不写死哈希（写过的都过期了）。确需改动要两个仓库同步提交、在 §7.1 登记偏移并重跑门禁 |
| R4 | URL 契约不变：`/assets/<input\|output>/<rel>`、`/api/view?filename=&type=&subfolder=`；画布 JSON 的 `format` 与 `sourceType`（含 `'libtv'` 这个枚举值）不得改名，改了旧画布全废 |
| R5 | 依赖白名单：`fastapi` `uvicorn` `python-multipart` `pillow` `httpx` `mcp`（测试再加 `pytest`）。新增包必须：宽松许可（MIT/BSD/Apache-2.0/ISC）、写进 `requirements.txt`、在 `NOTICE` 与 `LICENSING.md` 第 3 节各补一行 |
| R6 | 安全面不放宽：CORS 不许 `*`，默认只绑 `127.0.0.1`，不新增无鉴权的外部监听；`SIMPLE_ALLOW_REMOTE=1` 只允许用户自己打开。访问鉴权（设置 → 常规 → 「访问鉴权」，HTTP Basic + API Key 双通道，`app/auth_guard.py`）**默认必须关闭**——保证 clone 即用、零配置能进来；开启由用户自己设账号密码，密码只存 PBKDF2 派生值，API Key 只存 SHA-256。中间件另有两条常开闸：跨站写防护（Origin/Referer 非安全方法必须同源，`/api/mcp` 豁免）与失败节流（60 秒 10 次锁 300 秒，答 429；正确凭据永远放行），细节见 §9.4。设置里的「服务监听」允许改 host/port，但**改非回环地址前必须先开鉴权**（`net_config.update` 硬拦，400），且默认值仍是回环 |
| R7 | `async def` 里不许有同步 sqlite / httpx / 大文件读写 / Pillow / ffmpeg；放普通 `def` 或 `run_in_threadpool` |
| R8 | 不整读大文件：上传、下载、打包、缩略图、产物回传必须流式（`copyfileobj` / `iter_bytes` / 流式 Range） |
| R9 | 迁移/导入不改原数据：保留节点结构与 URL，只换 `id`、重置 `created_at` |
| R10 | 不加前端构建链：无 npm / vite / CDN，保持原生 ES 与离线可跑 |
| R11 | 不膨胀：新增 Python 模块 ≤ 400 行，单函数 ≤ 60 行；`main.py` 只做编排（路由按域拆在 `routes_*.py`）。照搬既有的大模块（`canvas_store.py`、`snapshots.py`、`workflow_spec.py`）保持原样，长度不为它们开例外 |
| R12 | 不许改测试来变绿：测试失败先修代码；新增行为要有对应用例 |
| R13 | 不写死平台：多路径用 `sysenv.split_paths()`、进程/端口用 `procutil.*`；服务端代码里不许出现盘符路径、`curl.exe`、`taskkill`、`netstat -`、`creationflags=` |
| R14 | 仓库里不许出现密钥、个人绝对路径、私有模型文件名、真实用户素材（见第 3 节，脚本可查） |
| R15 | 文档只引用本仓库真实存在的路径；引用完整版才有的文件要写明「完整版才有」 |
| R16 | 前端静态资源引用**不写版本号**：`?v=` 由服务端出口按 `static/` 最新 mtime 统一注入（`app/asset_version.py`，见 §8.1），源码里写死就是第二份来源；改完界面跑 `python scripts/cache_bust_check.py` |
| R17 | **临时文件不进工作区**：根目录只放白名单文件（见 2.7），一次性校验/调试脚本写到 `<SIMPLE_HOME>/tmp`，用完删掉；要长期保留就变成 `tests/` 里的用例。`.gitignore` 只是第二道防线，不是许可 |
| R18 | 插件 v2 允许包内携带**纯前端** HTML/JS/CSS，但必须放进 `sandbox` iframe（不给 `allow-same-origin`），只能经 `postMessage` 桥通信；服务端逐接口校验 `appid` + 注册密钥 + `permissions` 白名单。包内不许有后端可执行代码、不许外联 CDN（见 §11.1） |
| R19 | 插件的 `data_dir` / `config_dir` 在导入时配置，外部路径用 `sysenv.split_paths()` 解析并做越界校验；注册密钥由主程序生成，只存环境变量名与哈希，不回显、不入库（见 §11.1） |
| R20 | 设置只有一份实现：`static/js/settings-modal.js` 是唯一界面，`static/settings.html` 只做落地壳（书签 / 深链 / 刷新不 404）；接入分类用 iframe 载入原页面（`?embed=1`），**不许在弹窗里再写一套表单**，也不许把整页形态复活成第二套。**唯一例外：AI 助手栏**（它管 `data/agents.json`，没有独立整页可嵌，见 §9.4） |

---

## 4. 开源发布规范（本项目的核心约束）

这套东西要开源：**仓库里带的每一个字节都会被人下载**，所以「能跑」不等于「完成」。下面四类由
`scripts/open_source_check.py` 机械检查，不靠记性。

### 4.1 发布集 = git 会带走的文件

```
app/  static/  tests/  examples/  workflows/_spec/
scripts/  README.md  AGENTS.md  NOTICE  LICENSE  LICENSING.md  requirements*.txt  .env.example  run.*  serve.py
```

`workflows/` 只有 `_spec/` 随仓库走；模板不随仓库分发（目录里每条都来自用户上传，`imported/` 已 gitignore）。
`_local/`、`ui/`、`comfyui/`、`custom/`、根目录实验件都是本机私有，**已在 `.gitignore` 挡掉，别再放回来**。

### 4.2 绝对不能入库

| 类别 | 说明 | 检查 |
| --- | --- | --- |
| 凭据 | 厂商 Key、ComfyUI token、任何 `sk-` / `Bearer` / PEM 私钥 | `open_source_check` P0 |
| 个人路径 | `C:\Users\<名字>`、`/home/<名字>`、`/Users/<名字>` | 同上 |
| 私有模型名 | 工作流里的 `unet_name` / `lora_name` / `vae_name` / `clip_name` | `--tier release` |
| 用户数据 | `data/`、`assets/`、`logs/`、`*.db` | `.gitignore` + P0 |
| 中间产物 | `tmp_*`、`__pycache__/`、`.venv/`、浏览器 profile、`*.bak` | P0 |

### 4.3 品牌与命名中性

- 前端不出现第三方产品名，例外只有数据契约（`sourceType` 的 `'libtv'`、`node.libtv` —— 改了会丢老画布来源）。
- **全仓不许点名外部项目当出处或卖点**（代码注释、对外文案、`docs/share/`、`docs/history/` 一视同仁）：
  一律改成对自家机制的客观描述，也别在日志里写外部项目名或引用用户原话带出项目名（写成需求陈述）。
  这两个私有目录由 `check_private_dirs` 机械检查；`LINEAGE_RX` 仍扫发布集（大小写敏感：小写 `infinite-canvas`
  是 format 取值，不算违规；`tests/` 里指向完整版仓库的相对路径是跨仓库校验的真实依赖，也不算）。
- 第三方模型名（Krea2、Qwen、Kling、MiniMax…）**只能作为数据出现**：目录条目、endpoint、参数声明；
  不写进项目名、按钮文案或文件头当卖点。

### 4.4 模型权重的占位符机制

仓库里的工作流**只写占位符**，真实文件名放 `.env`（不入库），加载时透明替换：

```
h3-base-model.safetensors        → SIMPLE_MODEL_H3_UNET
h3-single-unit-model.safetensors → SIMPLE_MODEL_H3_UNET_SINGLE
h3-text-encoder.safetensors      → SIMPLE_MODEL_H3_TEXT_ENCODER
其余                              → SIMPLE_MODEL_MAP='{"占位符":"真实文件"}'
```

没配映射时占位符原样保留（浏览、排节点、存盘正常），只有提交生成会明确报「占位符没有映射」。
实现 `app/workflow_models.py`。**内置模板的边界**：`workflows/canvas/` 那 13 套全部随安装包（判据是
「开源用户装完能不能直接跑」），作者实验模板在 `_local/`（不进列表不进包）；开关是 `builtin_apps.json`
每条的 `ship`（**唯一真源**，打包与落盘两层都读它；清单读不出来时两层都退回整目录 —— 宁可多发，不能让一次读失败
把应用库变空）。门禁：`release_check` 查双向、`DefaultTemplateShipTests` 查「默认模板是否已进 git」。

### 4.5 两个仓库：内部版进私有库，开源版进公共库

**同一份代码，两种形态，装进两个仓库。** 这不是分支策略，是分发边界：

| remote | 仓库 | 装什么 | 怎么进去 |
| --- | --- | --- | --- |
| `private` | 私有库（`tingyin2-private`） | **内部版全集**：豆包 + 网页助手 + 视频生成预览 | `git push` 默认就落这里（`dev` 的上游是 `private/dev`） |
| `origin` | 公共库（`tingyin-canvas`） | **开源版**：内部版模块整块不存在 | 只接受 `scripts/oss_export.py` 产出的树 |

四条硬规矩：

1. **内部版提交只进 `private`。** 日常改完停在 `dev`，裸 `git push` 推的就是私有库 —— 这是默认路径，
   不需要额外动作。`origin` 只有用户点名才推，且推的必须是导出树。
2. **不许 `git push origin dev`。** `dev` 带 `app/doubao/` 等内部模块，推上去等于把实现公开。
   `pre-push` 机械拦两道：① 要推的树里出现内部路径 → 拒；② 这段**历史**里出现过内部路径 → 也拒
   （当前树干净不代表旧提交干净）。绕过开关 `ALLOW_ORIGIN_INTERNAL=1` 只给「重写公共库历史」那一次用，
   且要在提交信息里写明理由。
3. **开源树是 `dev` 的剔除产物，不是它的一个分支。** 剔除清单唯一来源是
   `app/edition.py::open_drop_paths()` / `open_edits()`（打包脚本读同一份），包含：整块模块
   （`app.doubao`、`app.webchat`、`agent_providers.deepseek_web`、`routes_webchat`、`tasks_doubao`）、
   三个 `static/doubao.*`、桌面宿主 `desktop/doubao-host/`（WebView2 壳；它编好的 exe 由打包脚本
   按同一份清单跳过 `--add-data`）、只对内部版成立的用例与调试脚本、依赖声明里的 `websockets` 及其
   `NOTICE` / `LICENSING.md` 说明。**别在别处再写一份路径清单** —— 两处必然漂。
4. **残留引用只有两种合法形态**：包在 `try/except ImportError` 里（模块缺失走降级），或用例上
   `@skipUnless(edition.available("doubao"))`（开源树里根本不跑）。`if found: import x` 这类写法在模块
   整个不存在时照样炸，`oss_export.py` 用 AST 判，判不过不许发。

出口门禁（两个阶段各一条）：

```bash
python scripts/oss_export.py --check --worktree     # 提交前：验当前工作区
python scripts/oss_export.py --check --ref dev      # 发布前：验某个提交
python scripts/oss_export.py --out <目录>            # 导出，供提交到公共库
```

`--check` 不是「扫一眼文件在不在」：它真起一次服务，断言豆包判不可用、`/doubao` 200 且是说明页、
`/api/doubao/status` 404 —— 前两条能靠读文件糊过去，第三条不能。

两条容易搞反的边界：

- **视频生成预览不属于内部版**，两个仓库都发（`app/preview_inject.py` 不剔除）。它的价值在「采样途中能看见画面」，
  又不承载任何厂商秘密；把它列进剔除清单，开源用户会少一个功能而无人察觉（`--edition open --check` 有专门断言拦这个）。
- **`preview_frames.py` 不是预览配套设施**，是进度链路的地基（`progress_hub` 顶层依赖），谁剔它谁把生成通道一起放倒。

**12-11 已完成清理**：公共库 `origin/dev` 现在是一份**单提交快照**（导出树 `git init` + 强推，旧历史
`a6a2897` 已不可达；完整历史只在 `private` 里）。今后每次发布走同一条路：`--out` 导出 → 导出目录
`git init` 提交 → `git push --force origin HEAD:dev`。`dev` 在公共库永远只当快照用，不对应任何分支线；
公共库 `master` 未动（仍是早期的干净提交，不承接新内容）。

### 4.6 依赖与许可

运行时依赖只有 `requirements.txt` 那 7 个（`requirements-lock.txt` 是验证过的那套版本）—— **开源树剔掉
`websockets` 后是 6 个**：它只被 `app/doubao/cdp.py` 用来连浏览器调试端口，随豆包一起走
（见 §4.5 的 `open_edits`）。代码 `import` 的第三方模块
必须能在里面找到（`PIL`→`pillow`、`multipart`→`python-multipart`）。**GPL / AGPL / SSPL 直接拒绝**（会让整个项目失去商用自由）。

### 4.7 发布前检查（必跑）

```bat
python scripts\open_source_check.py                 :: repo 档：日常应全绿
python scripts\open_source_check.py --tier release  :: release 档：额外查工作流占位符
```

退出码 `0` 通过 / `1` 有 P0 / `2` 只有 P1 提醒。发 tag 前 release 档必须 0 项。

### 4.8 工作区洁净（临时文件纪律）

`.gitignore` 只保证「不提交」，保证不了「根目录不变垃圾场」—— 一次性脚本会被 IDE、搜索、`ls` 反复看见，
下一个人（或下一个 AI 会话）会以为它是入口。**根目录只允许这些**（`open_source_check.py` 的 `ROOT_ALLOWED_*` 是唯一口径）：

```
目录  app/ assets/ data/ examples/ logs/ scripts/ skill-sources/ static/ tests/ workflows/
文件  .env .env.example .gitignore AGENTS.md LICENSE NOTICE README.md
      requirements.txt requirements-dev.txt requirements-lock.txt run.py run.bat run.sh serve.py
```

新加根目录文件 = 改契约（先在白名单加名字并说明理由）。规则：① **草稿脚本放运行目录**（`<SIMPLE_HOME>/tmp`，
不许落仓库根与源码目录）；② **要留就变成用例**（写进 `tests/`，不许停在「我本地试过了」）；
③ **命名即判据**（`tmp_`/`debug_`/`scratch`/`untitled`/`copy of`/`新建` 开头出现在任何位置都算 P0）；
④ **截图录屏不进仓库**（落 `<SIMPLE_HOME>/tmp/shots/`）；⑤ 跑完门禁清 `__pycache__/`；⑥ 提交前 `git status --short` 只应有你打算改的路径。
## 5. 分支与提交


**`master` 只接收合并进来的改动，不接受直接提交。** 日常提交落在 `dev`；**合并 `master` 必须由用户显式授权**，
AI 不许在改完代码后自行 `merge` / `push master`——先把改动提交到 `dev`、报清状态、等一句
「合吧」再动手。没等到授权就一直停在 `dev`，堆多少个提交都没关系。

```
git switch dev                      # 日常就在这里改、在这里提交
git switch -c feat/口型贴轨          # 单个功能可以再拉短分支
# —— 到这里停手，向用户报告改了什么、门禁数字，等授权 ——
git switch master                   # 仅当用户明确说「合并 / 合 master / 发版」时
git merge --no-ff dev               # 合并（--no-ff 保留分支痕迹）
git push origin master
```

授权是**单次**的：这一次允许合，不代表下一次也允许；用户说「以后都合」才按那个来。

两条 hook 强制这个流程，脚本在 `.githooks/`（入库、团队共用，不在 `.git/` 里）：

| hook | 拦什么 | 绕过 |
|---|---|---|
| `pre-commit` | 当前分支是 `master` / `main` 时拒绝提交 | `ALLOW_MASTER_COMMIT=1 git commit ...` |
| `pre-push` | 推 `master` 时，`remote..local` 之间没有合并提交就拒绝 | `ALLOW_MASTER_PUSH=1 git push ...` |

**新 clone 必须先启用一次**（`core.hooksPath` 是本地配置，不随仓库走）：

```bash
python scripts/install_hooks.py
```

不做这一步，hook 不生效 —— 提交能过，但下次别人在 master 上看到你的直提会被判流程违规。
绕过开关是给热修留的出口：用了要在提交信息里说明原因，别当成常规路径。

---

## 6. 验收门禁（改完必跑，全绿才算完成）

```bat
python tests\test_e2e.py                       :: 主门禁，起真实服务（随机端口 + 临时 SIMPLE_HOME，离线可跑）
python tests\test_core.py                      :: 需要 httpx（TestClient）
python tests\test_builtin_contracts.py         :: A 层：15 份契约与模板/目录/机器声明的一致性（离线，秒级）
python tests\test_builtin_slots.py             :: B 层通用：素材守恒、第 i 个落第 i 槽、locked 不被改（离线）
python tests\test_builtin_scenes.py            :: B 层逐模板：接续源不错位、必填各自独立、参数不串位（离线）
python tests\test_regression_conditions.py     :: C/D 层：locked 不可覆盖、错误路径的 status + detail（离线）
python scripts\baseline_split.py --check       :: 基线分片与 h3-canvas.js 字节一致（§7.1）
python tests\test_live_bridge.py               :: 实况桥：工具表 / 令牌 / 分派往返
python tests\test_provider_platform.py         :: 厂商平台层（纯函数不联网）
python tests\test_comfy_result.py              :: 任务结果判定 / 路径清洗
python tests\test_agent_vision.py              :: 看图：附件 → data URL / 能力判断
python tests\test_skill_packs.py              :: 技能包：只装文本 / 分页读原文 / 游标失效 / 路径与回收站（离线）
python -c "import compileall; print(compileall.compile_dir('app', quiet=1))"
node --check static\js\<页>.js                 :: 改过的页面脚本逐个过；canvas-*.js 批量过
python scripts\cache_bust_check.py             :: 版本号只有一个来源（§8.1）
python scripts\open_source_check.py            :: 开源红线 + 根目录白名单
python scripts\hardcode_audit.py --check       :: 数据写进代码：加一处就红（§17.8）
python scripts\guide_check.py                  :: 新手引导定位器对账：界面改了指引没跟上就红（§7.6）
python scripts\live_comfy_check.py --matrix    :: 默认模型 + 尺寸落点矩阵（离线，不占 GPU）
python scripts\live_comfy_check.py             :: 真 ComfyUI 体检模板（5 秒，不占 GPU）
python scripts\live_comfy_check.py --gen       :: 真跑一张图（占 GPU，发版前必跑）
python scripts\live_comfy_check.py --effect    :: 横/竖真跑两张，验产物像素比例（占 GPU）
python scripts\live_all_check.py --quick       :: 打包前：内置工作流真跑代表集（占 GPU）
python scripts\live_all_check.py               :: 打包前：内置工作流全量 14 条（占 GPU，§6.3）
python scripts\cdp_full_flow.py                :: 真浏览器全流程 48 项 + 报告（~1 分钟，隔离环境）
```

- `test_e2e.py` 是主门禁：自己拉 uvicorn、临时 `SIMPLE_HOME`、随机端口；生成用例走 `tests/fake_comfy.py`
  的假 ComfyUI，**不要求本机真有 ComfyUI**。
- **假 ComfyUI 只证明「请求发得对」，证明不了「这台机器真能跑」**：目录里的模型退役、前端仍当默认，假货全绿，
  用户点生成才撞「目录里没有」。所以另有 `live_comfy_check.py`（连真 `/object_info` 核对 class_type 与权重名；
  本机没 ComfyUI 时只 skip）。**动过模板 / 目录 / 权重映射必须在本机跑一次 `--gen`**。
- `test_core.py` 走 TestClient（要 `httpx`，装不上以 e2e 为准，但别删它）。
- **`test_builtin_*.py` / `test_regression_conditions.py` 的期望值来自手写真值表**
  `tests/fixtures/builtin_io_expect.json`（槽名、落点、类型、required），**不是** `workflow_spec.load()`
  的派生结果。改契约必须同步改这张表，否则用例立刻红 —— 这正是它存在的意义：契约解析一旦
  出错，用派生结果生成的期望会跟着错，测试照样绿（`wf_matrix_test` 的历史盲区）。
  表里的落点要拿模板 JSON 核对，类型要拿 `/object_info` 核对，别凭契约抄一遍。
  表里 `required` 的含义是「接口层必须拦」：目录声明必须带底图的模板（`needs_source`）必须标 `true`，
  否则零素材请求会跑起模板样图 —— A09 查目录与契约是否对齐，B29a/B29b 查它是否真的拦住了。
- 跑完门禁记得清 `__pycache__/`。**只能单进程单实例**（画布存储的锁是进程内 `RLock`，两个实例共用一个
  `SIMPLE_HOME` 会互相覆盖）。

### 6.1 默认值只能来自目录

目录里的模型退役后，前端若仍把 `krea2` 这类 id 写死，新节点一出生就绑着不存在的 id（pill 显示 krea2、菜单说跟随默认、
点生成报「目录里没有」），而单测/e2e/开源检查全绿 —— 因为假目录里没有「退役」这回事。

三条判据：① **新建不传具体 id**（留空走 `defaultImageModel()` / 目录 `default` 标记）；② **显示不自己编**
（问 `__h3.defaultImageModel()`，**不许 `n.imageModel || '某个名字'`，回退到字面量 id 一律禁止** —— 查不到就如实报
「目录里没有」）；③ **例外要写理由**（平台常量行内标 `hardcode-ok: 理由`）。

**「比例改了不生效」不能只测节点字段**，三层少一层就会假绿：① 目录/契约层（`live_comfy_check.py --matrix`，
离线：默认工具唯一且存在，换画幅/清晰度断言 `filled` 与工作流输入真变了；没有尺寸落点的记 `fixed`/`virtual`，
不许摆假旋钮）；② 浏览器载荷层（`cdp_full_flow.py`：比例胶囊**必须选一个与当前不同的值**，并断言这次点击进了
`/api/canvas-comfy-tasks` 的 `filled`/`params`，载荷留 `generation-payloads.json`）；③ 真机产物层
（`--effect`：同提示词/种子真跑横竖两张，核对实际宽高比与像素标准差）。**接口 200 + 有字节不算生成效果。**

### 6.2 真浏览器全流程（改完前端必跑）

`scripts/cdp_full_flow.py`：隔离 HOME + 随机端口 + 假执行器，真开 Chromium 走「19 页可达无 JS 异常 → 新建画布 →
两种建节点路径 → 新节点默认模型不写死 → 参数胶囊写回节点且进入生成载荷 → 选模型 → 提交 → 产物落节点 → 保存刷新 →
导入导出/设置/主题」，48 项逐条 PASS/FAIL 并落 `data/tmp/cdp-full-flow-<ts>/report.md`。
**不碰用户画布**（临时 HOME）、假执行器写真 PNG、不连 ComfyUI；真权重/真模板仍由 `live_comfy_check.py` 覆盖。

写这类 CDP 探针的四条硬规矩：① **别直接改 `state.nodes` 删临时节点**（绕过 `canvas_store`，dock 还指着被删节点，
参数弹层从此点不开 —— 看起来像产品 bug，其实是探针把 UI 状态搞坏了）；② **点击是 toggle**（点汇总 pill 前先确认弹层是关的）；
③ **断言跟着真实契约走**（画布提交走旧契约、应用页才是窄接口；任务中心是 `/api/task-center/tasks`；
**先查服务端字段再写断言**）；④ **FAIL 先分清「产品 bug」和「探针过时」**（单独跑该步骤能过 = 探针序列问题）。

机制：`hardcode_audit.py` 的 `fallback` / `model_id` 两条规则 + `HardcodeGuardTests` 每次门禁扫 + `release_check` 一项。
手工自查：新建 → 加节点/连线/写提示词 → Ctrl+S → 刷新 → 导出 → 导入 → 回收站 → 恢复；有 ComfyUI 再点一次生成。
1280×720 可用、控制台 0 报错、Esc 能关浮层。**动了界面再加** `tests\ui_shot.py --check`（§7.4）。
**文档改动也要过一道**：`test_agents_refs_resolve` 会扫全仓 `AGENTS <编号>` 引用，编号必须真实存在 —— 重排章节后忘改引用当场红。
## 7. 前端：基线 + 补丁层

### 7.1 基线（与完整版共用，默认不改）

`static/js/h3-canvas.js`、`static/css/h3-canvas.css`。指纹**现算**（`python scripts/baseline_fingerprint.py`），
不把哈希抄进文档。改基线必须两个仓库同步提交，并在本节登记偏移。

**源码拆片 + 拼接成品**：源码在 `static/js/h3-canvas/`（14 片，文件名前缀即拼接序），
`scripts/baseline_split.py --build` 拼成成品、与拆前字节一致，`--check` 在门禁里（`BaselinePartsTests`）。
改基线只改分片；分片是闭包内的片段，单独语法不完整，**别为每片能单独 `node --check` 而各套一个闭包**。

**本仓库当前八处基线偏移**（合并完整版时必须一并带上，否则指纹对不上）：

1. `runImage` / `runVoice` 提交体各带 `snapshot`（`canvas_id`/`node_id`/`label`/`seed`），供补丁层认领节点。
2. `saveNodeToAssets` 带 `gen`（模型/尺寸/步数/种子/时长/工作流名快照）并挂 `window.__h3`，补丁层复用这条 capture 通道。
3. `deleteNode` 确认走 `window.siteConfirm`，删除动作拆出 `removeNodeAt(id)`；非删除类 confirm 仍走原生。
4. 图片模型目录查找唯一入口 `modelByKey → pickImageModel → imageModelOf`，查不到用 `unknownModel(key)` 占位并在提交前拦住；
   **不许回退到 `|| IMAGE_MODELS[0]` 之类字面量**（会静默换模型跑、产物带错 `modelKey`），`hardcode_audit` 的 `fallback` 规则锁这条。
5. `channelOf` 解析顺序「节点 `channelId` → 画布 `execChannel` → 空」，生成链与 media 工具链共用一份口径；
   节点钉 `any`/`auto` 先收窄成「画布所选渠道里随机」。**不许工具链只认节点钉的值**。
6. `runImage` 提交成功后记 pending（图片/视频/语音一致），落图收成 `applyImageResult()` 按 url 去重，`resumePendingTasks` 带图片分支。
7. `thumbUrlFor` 注释里的外部项目名已删（§4.3 品牌扫描），纯注释改动；`THUMB_TIERS` 等逻辑一行未动。
8. **视图缩放的边界收成一份 `VIEW_MIN_S = 0.02` / `VIEW_MAX_S = 2.4` / `FIT_MAX_S = 1.1`**（`06-panel-state.js`）：
   `fitView`、`zoomAt`、`normalizeCanvasViewport`（13 片）三处都读它，并随 `__h3.viewLimits()` 导出给补丁层
   （`canvas-minimap.js` 双击全览按同一范围夹）。原下限写死 0.1，481 节点 / 40268×14190 的画布要 2.8% 才装得下，
   点「适配视图」于是退化成「锚点居中放大」（2026-12-08 用户口径）。同时 `fitView` 加一级
   「全幅 → 主体范围（两端各裁 2% 分位）→ 锚点」的退让顺序，裁掉的节点数用 toast 报出来。`ViewZoomTests` 锁这条。
9. **最终版不再被「手动采纳」钉死**（`01-node-tools.js` / `11-gen.js`，2026-12-10 用户口径「自选的最终版，后续生成新版要替换」）：
   `setFinalImage` / `setFinalVersion` 仍写 `finalPicked`，但它只是「当前这张是手动选的」标记，**不再挡住新版本**；
   `applyImageResult` / `applyVideoResult` 出产物即把最终版改指最新（旧版留在版本池/`results` 里，随时能再采纳）。
   同一口径落到补丁层的 `canvas-custom-node.js::writeBack`。别把 `if (!finalPicked)` 守卫加回来——那等于采纳一次之后新图全不上卡。

### 7.2 补丁层（本仓库整套持有）

25 个补丁（10 样式 + 15 脚本）都在 `h3.html` 引入。每个补丁的职责、踩坑与用例号见
`docs/history/2026-12.md`「归档 7.2」。只需记三条：

- **只搬 js 不搬 css → 「本地能跑、部署后没样式」**。静态引入的 css 与运行时插的 `CSS_HREF` 以 `h3.html` 为准。
- 引入顺序有依赖：`canvas-asset-bridge.js` 必须先于 `canvas-node-dock.js`（dock 调 `__ab.*`）。
- 刻意没搬 4 个：`version-switch.js`、`director-link.js`、`canvas-v2-link.js`、`edition-canvas-only.js`（理由见 history）。
- **底栏参数是三颗独立 pill，每颗自带一个下拉**（2026-12-10 用户：「切成三个独立的下拉」）：
  `ndAllPill(parts, tip)` 把每个 `[符号, 值, 分组]` 各出一颗 `data-act="all" data-ndgrp="aspect|size|count|dur"`
  的 pill，点哪颗就 `openAllParamPop(pill, n, grp)` 打开同一张卡、并由 `ndOpenGroup(grp)` 直接把那一组
  摊开；再点同一颗收起，换一颗切到那一组（卡不关）。  `ndAllAnchor` 记住最后点的是哪颗，卡重画/展开后
  `ndAllPillEl()` 贴回它（三颗横坐标不同，贴回第一颗会飘）。`parts` 的第三元素必须给分组，
  漏了那颗就退化成「只开卡不展开」。
- **卡贴着 pill 向上长**（2026-12-10 用户：「为什么这个选择分辨率和比例的会到上面去」）：
  `popFrameAll()` 第一分支必须是 `r.top - h - 8`（卡的底边落在 pill 上沿 8px），
  「整块浮到 dock 之上」（`dockTop - h - 8`）只作卡比 pill 上方空间还高时的退路。原来那条优先
  浮 dock 上方，一卡一组 + 自动摊开列表后卡高≈290，视口 720 时被顶到画布中间、和 pill 隔 280px，
  找不到入口。代价：下拉会盖住提示词框下半段，属预期（下拉本来就该从控件长出来）。
  `ndDdReframe()` 每次展开/收起都重贴，所以卡会「从 pill 往上长」，底边不动、只改顶边。
- **卡里只摆刚点的那一组**（2026-12-10 用户：「内容也要切分呀，不要放一起」）：`ndSoloGroup(grp)`
  把 `.ndpp-sec` 按 `ndFormGroup` 藏掉别组，`ndOpenGroup` 第一句就调它；`grid`（常驻网格）形态
  不过滤，`tabs` 只留本组那条、整条空了连容器一起藏。`bindVirtualPop` / `bindDeclaredPop` 的整卡重画
  之后必须再调一次 `ndSoloGroup(paramPop.dataset.grp)` —— 否则换个比例/清晰度，别组又回到卡里。
  报价区（「本次预估」）是底栏 `…` 那颗的事：`withQuote(html, grp)` 在按颗点开时直接返回原 html，
  不往档位下拉里塞问价行。
- **参数卡档位默认是「三个独立下拉」，形态可按参数类型配**（2026-12-10 用户三轮口径：先「每个选项
  都搞成独立的框，选完就自动缩回去了」，再「比例、分辨率、生成数量是三个独立的选项卡，不是放到一起」，
  最后「切成三个独立的下拉」）：`canvas-node-dock.js::ndLayout()` 把各分支的档位描述收成一份清单，
  默认形态 `dd` = 每类自己一格「类型名 + 当前值 + 箭头」，点开在**自己格下**摊一列独立选项，各开各的、
  选完立刻收回；另有 `tabs`（一排横格共用一块展开区）/ `grid`（常驻网格）两种备选。形态按分组（比例 /
  清晰度分辨率 / 数量 / 时长 / 画质 / 其它）存 `libtvs.paramForm.v2`（v1 只迁移「非旧默认 tabs」的值，
  旧默认不算用户设过），设置在**外观 → 参数卡档位**，清单只由 `window.__ndForm` 一份提供（设置页不抄第二份）。
  `data-dd-toggle` / `.ndpp-dd-item` 走 `paramPop` 上的 **capture** 委托展开收起（选项自己的 `onclick`
  第一句就是 `stopPropagation`，冒泡阶段收不到），样式在 `canvas-node-dock.css` 的 `.ndpp-tabs*` /
  `.ndpp-tabpop` / `.ndpp-dd*`。**新增档位只往 `ndLayout(secs)` 里 push 一条**，别自己拼
  `<div class="ndpp-sec">`；`o.extra` 给常驻件（视频时长滑块），放进 `tabpop` 会被一起 hidden 掉。
- **比例取模型声明的 `ratio`，不按像素表裁剪**（2026-12-10 用户：「图 3 比例怎么这么少」）：
  外部 API 常见「`ratio` 声明 8 种、像素表只登记 5 种」，`virtualSizeOf()` 原来只按
  `resolution` 的 `aspect_value` 归组，用户看到的下拉就少一截。现在 `ratioExtraGroups()`
  把 `ratio` 里多出来的比例补成「无档位组」（`tiers: []`），选它只写 `ratio`、清掉
  `resolution`，由上游按比例算像素（zzai 实测 4:3 / 3:4 / 21:9 都出得来，约 1MP）。
  这类组不摆清晰度，也不许写成 1K/2K/4K —— 摆出来就是假旋钮。
- **「自定义…」是「落到最近合法档」，不是自由填**：上游对比例与像素都是白名单（zzai 实测
  任意 `5:4` / `1344x1008` 一律 400）。`__cmm.matchSize(node, text)` 收 `16:9` / `1920x1080`
  两种写法，按 6% 容差归到声明里最近的比例、再按面积归到该比例的档位；归不进去就返回
  `reason`，dock 把这句话写在输入框下面，**不发注定 400 的请求**。比例或像素被挪动时
  `adjusted: true`，dock 用 toast 说清「已就近归到 X · Y（WxH）」。入口在比例列的末尾
  （`data-vcustom`，不能带 `data-vaspect`，否则会被当成名为 `__custom` 的比例写进节点）。
  注意它本身也是 `.ndpp-dd-item`：卡级 capture 委托会先把列收起来，所以
  `ndCustomSizeOpen()` 必须**自己把本组列重新摊开**，否则输入行插在 hidden 列表里看不见。
- **`send: "tier"` 的型号，`resolution` 发的是档位词**（`1k` / `2k`，见 `native_values()`）：
  像素表只用于「比例 × 档位」归组与展示，真实提交不传像素。所以「某比例能不能出」看上游
  档位集合，不看表里有没有像素行。zzai 实测：qwen 2.1 / qwen 3.0 只有 1K·2K（4K 一律 400），
  seedream 5.5 是 1K·1.5K·2K（4K 400），krea / flux / zhenzhen-nb-3 4K 可用。**删假档前必须
  每个型号真提交一次**，不能按厂商或同族推断。

### 7.3 `edition-simple.js`（本版本独有）

顶栏版本徽标（`/api/status`）+ `<html data-storyboard-edition="simple">` + 侧栏「资产管理」兜底入口。
**不隐藏任何生成入口**：没实装的接口回 501，让画布自己提示。

### 7.4 UI 验收（真实浏览器）

改了 `static/` 下的 HTML/CSS/JS，或动了 `svg`/`img`/`button`/`:root` 这类全局选择器，必须按
`.codebuddy/skills/ui-visual-verify/SKILL.md` 走一遍。四条判据：

- **先量后看**：`getBoundingClientRect()` 与 computed style 是结论，缩略图只是印象。
- **DOM 里有 ≠ 画出来了**：`rect` 可能是 0×0；**属性输给样式表**（`svg{width:16px}` 会盖掉 `width="1276"`，要写内联 `style`）。
- CDP 传 ws 不传 http 端点；不重下浏览器；不写死解释器路径（`UI_SHOT_PY` + `find_playwright.py`）。
- **截图不进仓库**（落 `%LOCALAPPDATA%\libtvs-shots\`）。

```bat
"%UI_SHOT_PY%" tests\ui_shot.py --url http://127.0.0.1:3200/<页面> --wait "<骨架选择器>" ^
    --check --overlap "<列表容器>" --out "%LOCALAPPDATA%\libtvs-shots\<任务>.png"
python scripts\cdp_shot.py --url http://127.0.0.1:3200/<页面> --check --ignore "#grid" --out <png>
```

四类问题：`collapsed`（声明尺寸却算出 <2px）、`overflow-x`（越界且不在滚动容器）、`clipped`（文字硬裁）、
`overlap`（同级静态兄弟相交）；`ellipsis` 默认有意省略，`--strict` 才算问题。`--check` 有问题退出码 2 = 门禁失败。
没装 playwright 时用 `scripts/cdp_shot.py`（同一套 `probe_layout.js`，另支持 `--flow flow.js` 当断言跑、`--ignore` 放过本来就超视口的容器）。
修完 UI bug 补一条 e2e 静态断言锁住（先例：c67 锁 `#ppWires` 必须显式宽高）。

### 7.5 画布手势：收尾不许只认 window 的 mouseup

画布「卡死」不是画布重，是**手势状态没人收尾**：`bindBoard()` 的 `drag`/`dragWire`/`cardResize`
只在 `window.mouseup` 清，而 Alt+Tab、系统弹窗、拖到窗口外松手都会丢 mouseup —— 丢一次 `drag` 永远非空，
不按键也照平移，「卡死、乱飘、只有刷新才恢复」。

规矩：**收尾只有一个入口 `releaseGestures()`**，接三处 —— ① `window.blur`；② `visibilitychange → hidden`；
③ `mousemove` 里 `e.buttons === 0` 却还挂着拖拽。`drag.moved` 为真还要 `scheduleSave()`。`GestureReleaseTests` 锁这三条。

### 7.6 新手引导目标契约：界面改了，指引自动跟上

引导不是静态截图。`canvas-guide.js::steps[].locate` 是目标定位的唯一清单，`h3.html` / 生成元素处用
`data-guide` 打锚点。每次翻步与 resize 都按 locate 重新找元素，不缓存 DOM 节点，所以侧栏折叠、
节点重绘、面板显隐都会自动跟上；只有「目标本身被改名/删除」才需要改清单。

- **定位器四种**：`anchor=<data-guide 值>`（首选，静态元素必须有）/ `id=<元素 id>` /
  `sel=<CSS 选择器>`（动态元素如 `.h3-node` 走这条）/ `text=<可见控件文案>`（读 text / title / aria-label）。
  每步至少两个**独立**定位器，取第一个「真的画出来」的（rect ≥ 8px）；全丢时 console.warn 一次、
  不高亮但卡片居中，绝不能卡住引导。
- **界面改动怎么走**：① 元素还在、只是位置或显隐变了 → 什么都不用做，自动跟随；
  ② 锚点要改名/元素要删 → 同步改 `data-guide` 与 locate，**两处必须成对**，不许只改 id/class 把指引留在旧目标上；
  ③ 新增步骤 → 只动 steps 数组，给目标补锚点，并在 `test_e2e` 加断言。
- **失效自检**：`window.__canvasGuide.audit()` 逐条报命中；顶栏 chip 的「（N 步）」由 JS 按清单写入，
  不许在 h3.html 手写第二份步数。
- **门禁**：`python scripts/guide_check.py`（首选定位器必须仍落在页面源码、锚点唯一、每步 ≥2 个定位器），
  已接进 `release_check`；改完静态文件照 §7.4 走真浏览器验收。用例 `c287` / `c288`。

## 8. 静态资源与主题

### 8.1 版本戳只有一处：源码不写版本，出口统一注入

`/static/*.js|css` 的 `?v=` 是**一年 `immutable` 缓存**，写错一个数字 = 那台机器永远拿旧文件。机制只有一条
（**不许出现第二种写法**：`?v=19`、`?v=2026.11.15.6`、`?v=' + VERSION` 任一混入都必然写错戳）：

| 层 | 规则 |
|---|---|
| 唯一来源 | `app/asset_version.py::stamp()` = `static/` 树最新 mtime，格式 `YYYY.MM.DD.HHMM`；`SIMPLE_ASSET_VERSION` 可覆盖 |
| HTML | 源码里 `/static/...` **一律不带 `?v=`**；出口 `_html()` 给每个引用补同一个戳，并注入 `window.__ASSET_V__` |
| JS | 运行时插入的样式读 `window.__ASSET_V__`，不许写死数字 |
| 接口 | `/api/edition`、`/api/status` 带 `asset_version`，排错先对这里 |
| 门禁 | `scripts/cache_bust_check.py`（HTML/JS 里出现写死的 `?v=` 就报错） |

- 走 StaticFiles 的 `/static/*.html` **不经过出口注入**，页面入口只留正式路由，不要再链 `/static/*.html`。
- **改完静态文件必须原地重启**（`run.py --kill --no-browser`）翻戳，否则用户普通刷新拿的还是旧 JS。
- 用例 `c07c_asset_version_unified`。

### 8.2 主题色不该写死在页面 CSS：语义色令牌 `--tone-*`

根因不是「颜色不好看」而是**变量用错层级**：① 页面 CSS 局部重定义 `--text*`/`--line*`（钉成深色主题专用浅灰，纸白换不掉）；
② 「淡色底 + 彩色字」把颜色写成字面量（那些是深色主题的亮色调，压白卡片上必失真）。

落地：语义令牌 `--tone-ok / --tone-info / --tone-accent / --tone-warn / --tone-danger / --tone-violet`
（基值即深色亮色调，纸白段是同色系深色调）；画布页不加载 `shell.css`，所以 `canvas-themes.css` 的 `:root` 也要写同一组基值兜底；
页面 CSS 只引用令牌。**例外**：压在图片上的角标（`.ap-badge*`、`.badge`/`.asset-cat`）保持固定亮色 + 深色遮罩
（底色不随主题变，这类反过来不能引用令牌）。**页面 CSS 不许局部重定义主题变量**，要提亮就在主题层改基值。

### 8.3 六套主题的对比度基线

量法：脚本遍历文本节点，取「有效背景色 + WCAG 相对亮度」算比值，<3:1 列出来。6 套主题 × 7 个页面 + 画布页全部量过，
修完结果：原味 / 星图 / 霓虹 / 蓝图 / 暖金**全部 0**；简约 paper 除 asset-manager 剩 2 处（脚本把半透明渐变底误判成页面底色）外均 0。
这类位置一律用令牌或类名：`model-app.js` 计费标签 → `.tag.tag-bill` + `--tone-warn`（**不许内联**，内联优先级最高、令牌盖不住）；
`asset-manager.js` 用 `.src.src-missing`；`canvas-model-menu.js` 的 `pill.style.color` 用 `'var(--st-on-accent)'`。
已知不修：节点 `.h3-playbar`（基线 `h3-canvas.css`，R3）。

### 8.4 主题清单只有一份 + 极光主题与自定义背景

| 层 | 规则 |
|---|---|
| 唯一来源 | `static/js/theme-registry.js` 的 `THEMES`（`key/label/hint/bg/accent` 人人要，`soft/wire/preset` 只有画布用） |
| 加载顺序 | 17 个页面都在各自主题脚本**之前**同步引入（无 defer）；顺序反了不报错，只安静退化成「只有原味」（`c132` 在源码里锁） |
| 降级 | 两脚本各留一条 `key:'default'` 兜底（**不是第二份清单**，不随主题增长） |
| 新增主题 | ① 注册表加一条；② `canvas-themes.css` 加 `html[data-h3-theme="<key>"]` 一段，并加进「站点外壳变量映射」与「首页跟随主题」两个选择器列表 |
| 禁用 | 不许 `if (theme === 'xxx')`，主题差异全写进 CSS 选择器与注册表字段 |

**极光（`aurora`）**差别不在配色而在「层」：① **天幕**多层渐变存 `--ct-sky`（画布页挂 `.h3-board::before`、自建页挂 `body`，
两侧吃同一份变量，视口级不随 world 缩放）；② **玻璃** `backdrop-filter` 只给面积大数量少的元素（20px），节点卡片几十张只给 8px
且 `#board.h3-far` 里**直接关掉**（否则 GPU 先画黑块再补内容）；③ **半透明色板** `--h3-card`/`--h3-bg-2` 必须 rgba
（底色不透明玻璃等于没写），侧栏吸顶分组头要单独换「更透的深色 + 微模糊」。

**自定义背景**：`--ct-wall` + `html[data-ct-wall="1"]`，只由 `applyWall()` 负责（只接受 `/`、`http(s)://`，挡 `javascript:`）；
壁纸盖掉天幕、上面压一层**随主题深浅换**的罩子（只压黑会让纸白主题挂白底图正文看不见）；画布页要同时喂 `#h3app` 与 `.h3-board::before`。
上传入口只有设置 → 外观（R20，走既有 `/api/upload`）；**壁纸不进 `S`**（混进存档会把存档带脏）。用例 `c133`。
## 9. 页面与设置

### 9.1 侧栏信息架构：项目在前，配置在后

- **对象树置顶**：页面自己的对象树（画布页项目组、资产页分类树）排在 `.side-scroll` 最上面、紧跟品牌，全局导航在它下面。
- **同一页入口不重复**：宿主容器写 `data-hide-current="1"`，组件渲染时跳过 `id === currentId()` 的项；组内被清空就整组不渲染。
- 导航项与对象树第一项同名（一律「全部画布」）。用例 `c94_unified_sidebar_nav`。

### 9.2 菜单与显示只留一个入口（去重 + 扁平化）

- **画布页侧栏只回答「去哪里」**：`canvas-app-nav.js` 只留「工作台（分镜台/画布管理/AI 应用）」与「资产（资产管理/提示词库）」两组；
  生成类三项 =「AI 应用」按产物筛过的同一批模型，新建类四项与右下「+」菜单一字不差 —— 这两组都不进侧栏。
- **「+」是画布内唯一新建入口**（`groupFab()` 按「素材/画布/生成」分三段只插只读标题行，`data-act` 不动）。
- **全局侧栏扁平化**：`FULL`/`LITE` 是单个 `group: ''` 段，只有 `section.group` 才画标题。
  **插件界面不再进侧栏**（2026-12-09 用户口径：「插件界面这两个显示有点丑，默认都集成在插件管理里面」）——
  侧栏只在「设置」组留一条「插件管理」（`/plugins`，上传 ZIP / 看插件 / 打开插件界面都在这页）；
  装多少个带界面的 v2 包都不会多出条目，也不按 appid 动态发现（`app-nav.js` 里已删掉那段发现逻辑）。
- **画布卡片一个导出入口**（封面常驻「画布 + 资源」已是 zip）；**应用详情不重复**（分类/来源/参数数/计费只在徽标行出现一次，
  「当前默认」有徽标就不再给按钮，空分类 chip 不占位）。用例 `c142`。

### 9.3 设置只有一层：全局弹窗 + 左右两栏

- 设置是**全局弹窗**（`settings-modal.js`），不是页面；`static/settings.html` 只是落地壳，**不许复活成第二套界面**（R20）。
- 接入类分类（模型接入 / ComfyUI / 工作流互通）用 `iframe src="...?embed=1"` 载原页面，**不许在弹窗里重写表单**
  （`applyEmbed()` 摘 `.side`、`shell.css` 藏顶栏 h1/计数，按钮一个不删）。
- 三个入口开同一个弹窗（非画布页 `#smBtn` / 侧栏「设置」/ `Ctrl+,`）；深链 `?tab=` 认分类 id，拼错退回默认栏。
### 9.4 分类表与顺序；ComfyUI 是「简洁模式」

- **九类，顺序锁死**：`appearance / general / tools / comfy / models / doubao / pipelines / skills / about`
  （外观 / 常规 / 画布工具 / ComfyUI / 外部 API / 本机浏览器 / AI 助手 / 技能包 / 关于）。
  2026-12-09 用户口径：左栏与画布执行厂商三档**同名且相邻**（ComfyUI / 外部 API / 本机浏览器，
  画布参数条第一层就这么叫）；id 不改（comfy / models / doubao），深链与计数不受影响。`TABS` 只有一处
  （`settings-modal.js`），`GROUPS` 只做左栏分段小标题，不改顺序与 `data-sm-tab`。
- **技能包栏是弹窗内渲染，不是 iframe**：它管运行数据里的规则库（`data/prompt-skills/packs/`，见 §27），没有独立整页可嵌；
  装 / 覆盖 / 卸载 / 看清单都在这一屏。源目录只给下拉（后端 `sources`），**不让用户手打本机路径**。
- **AI 助手栏是弹窗内渲染，不是 iframe 载 `/pipelines`**：直接管 `data/agents.json`（走 `/api/agents` REST），
  Key 留空不改、`provider_ref / model_ref` 原样带回（改名不能把关联清掉）。`/pipelines` 页仍在，入口是本栏底部链接。
  「拉取模型」复用 `POST /api/provider-wizard/catalog`（**不新增后端路由、不落盘、只 GET /models**），
  编辑已存 Key 的助手只传 `agent_id` 由服务端补。用例 `c254`、`VendorWizardTests.test_catalog_reuses_saved_agent_key`。
- **插件不占一栏**：页面 `/plugins` 保留，入口收进 `comfy-simple.html` 的「高级」抽屉（该文件必须有 `href="/plugins"`，否则插件页成孤儿）。
- **ComfyUI 这一栏是「简洁模式」**（`/comfy-simple`）：一页四段（服务地址 / 工作流 / 显存与缓存 / 高级折叠），**只汇总、不落盘**。
  只调 5 个既有接口（`/api/exec-channels` + `test`、`/api/gen/workflows/imported`、`/api/comfy/memory`、`/api/comfy/free`），
  页面里不许 `<input>` / `<form>` / `localStorage.setItem`、地址不写死、不改 `channels.json`、不新增业务路由。
  **唯一例外**：「新节点默认渠道」策略卡嵌在「执行端」段内（radio + select + 只写 `libtvs.canvasNewNodeChannel.v1`），
  渠道清单复用执行端 `onData` 回调。释放显存只发 `mode:'unload'` 且必须先 `confirm`；`free`（连缓存清）不进这页。
  用例 `c164`（接口集合**恰好五个**）。
- **常规栏 = 服务监听 + MCP 服务 + 访问鉴权**（鉴权默认关闭）。鉴权走 **HTTP Basic**（不用自定义 token —— 只有浏览器凭据缓存
  能同时覆盖页面 / 图片 / iframe / 下载）。四条约死：① **默认必须关闭**（没有 `auth.json` 就放行，零配置能进来，R6）；
  ② 打开后除 `/api/mcp` 外全站 401 + `WWW-Authenticate`（不带这个头浏览器不弹框）；③ 密码只存 PBKDF2-HMAC-SHA256
  （20 万轮 + 随机 salt）派生值；④ 开关 / 用户名 / 密码同一张表单，点「保存」才落盘（开启要求先有密码）。
  自救：`SIMPLE_AUTH_DISABLED=1` 或删 `<数据目录>/auth.json`，两条都写在面板提示里。用例 `c261`、`AuthGuardTests`。
- **API Key 第二通道**（`auth_guard.key_*` + `/api/auth/keys`）：给弹不出 Basic 框的脚本 / CI / MCP 客户端。
  ① 走 `Authorization: Bearer tyk-…` 或 `X-API-Key`，`check_any` 统一分发；② **只存 SHA-256**，明文只在创建响应出现一次、清单只回 8 位指纹；
  ③ `SIMPLE_API_KEYS` 只在启动时引导导入一次（文件为准、不覆盖、不回显）；④ 吊销立即生效、吊销不存在的 id 404。
  用例 `c263b`。
- **跨站写防护 + 失败节流**（`main.py` 中间件，常开、不依赖鉴权开关）：① Origin 闸 —— 非安全方法带 `Origin`/`Referer`
  就必须同源（回环名 + 同端口或 CORS 白名单），否则 403，`/api/mcp` 豁免；
  ② 节流 —— 鉴权失败 60 秒内第 10 次起锁定 300 秒，答 429 + `Retry-After`（**不带** `WWW-Authenticate`，否则浏览器反复弹框）；
  ③ **正确凭据永远放行**（校验先于锁判定；把防爆破做成「知道密码也被锁」就是 DoS 放大器），节流状态只在内存。用例 `c263a`。
- **服务监听**（`app/net_config.py` + `#netPanel`）改 host/port，存 `<数据目录>/network.json`，**重启才生效**。
  ① 优先级 **`--port` > network.json > 环境变量/.env > 默认**（文件必须赢环境变量，否则桌面壳注入的 `SIMPLE_PORT` 会永久盖掉用户选择）；
  ② 地址只收 IP（域名要靠 DNS，解析失败服务起不来）；③ **host 非回环时保存前必须已开鉴权**（否则 400）；
  `SIMPLE_HOST=0.0.0.0` 仍要显式 `SIMPLE_ALLOW_REMOTE=1`；端口被占先查后存（`_port_busy` 真 bind）。用例 `c263`、`NetConfigTests`。
### 9.5 执行端：一份组件，两处挂载

执行端增删改**就地长在 ComfyUI 页里**（不是再嵌一层 iframe，也不许在 `comfy-simple.js` 里再写一份列表/表单）。
唯一实现 `static/js/exec-pool.js`（`mount(host,{intro,foot,toast,onData})` → `{refresh}`；document 事件挂 host、ID 查询收进容器，
同页挂两个也不串）；两处挂载：`/channels` 整页（`#chMount`）与 `/comfy-simple` 的「执行端」段（`#csPool`，只读 `onData` 重画摘要）。
数据仍走 `/api/exec-channels` 六条路由，**没有新增后端**；「默认执行端」全局一个。用例 `c164`、`c169`。
**一栏一事（2026-12-09）**：`/api/exec-channels` 的投影含三档（comfyui/external/browser，画布执行源与应用层要用，
`channels.py` 别动），但这份组件**只渲染 `protocol === 'comfyui'` 的行**——豆包卡片、外部 API 只读卡及
全部 doubao-*/external 表单逻辑已删：外部 API 归「外部 API」栏、豆包归「本机浏览器」栏，不许回流。
`channels.js` 顶栏计数同口径（只数 ComfyUI）。

### 9.6 画布设置入口：顶栏齿轮，侧栏撤项

画布页顶栏右列是**齿轮 + 「设置」chip**（`#topToolsBtn` → `__settingsModal.open()`），侧栏**不再有**「设置」项。
「⋯ 更多工具」四项**不删 DOM**（`remove()` 后别的补丁会重建、又冒回顶栏），而是移进 `#topToolsSink`（`display:none`）+
`MutationObserver` 盯 `.h3-top-right`（sink 挂 `.h3-top` 避免自激）。顶栏**中间**的「排版模板/适配视图/更多」是另一套菜单，别误删。

### 9.7 MCP 是本项目对外暴露的开关

方向别反：MCP 是**本项目对外的开关**（打开后外面的 AI 连进来操作画布），**不是**「登记别人的 MCP 服务」
（那套 `mcp_store.py` + `mcp_servers.json` 已整体删除，不许重建）。

| 层 | 位置 | 职责 |
|---|---|---|
| 开关与 JSON-RPC | `app/mcp_server.py` | `data/mcp_server.json` 的开关/令牌/只读/来源判定，`initialize`/`tools/list`/`tools/call`/`ping` |
| HTTP 门面 | `app/routes_mcp.py` | `POST /api/mcp`（Streamable HTTP，无状态）+ config/token/rotate/selfcheck |
| 工具表 | `scripts/listening_bridge.py` | **唯一来源**，stdio 模式也用它 |
| 界面 | `settings-modal.js` 常规栏 | 滑块 + 只读/局域网勾选 + 地址令牌复制 + 工具清单 + 客户端 JSON |

四条默认值（可改、改完不用重启）：① **开关现读**（关着时 `POST /api/mcp` 回 **404**，客户端显示连不上而不是无限重试；
默认 `enabled:True`/`read_only:False`）；② **只读时摘工具**（六个写工具从 `tools/list` 里**摘掉**，不是列出来再拒）；
③ **令牌必填**（`mcp-` + 32 位十六进制，`compare_digest` 比较，三种携带方式都收；「换一个」立刻失效旧令牌；视图一律遮蔽，
只有回环能取明文）；④ **只听本机**（非回环且 `allow_lan=false` 时 403）。

- **`POST /api/mcp` 是 async，而桥的工具实现是阻塞 urllib 且要打回本机 REST** —— 整批 JSON-RPC 必须丢进 `run_in_threadpool`，
  否则自己等自己。这条别再改回同步循环。破坏性操作走 `agent_approval`。用例 `c162`、`McpServerTests`。

### 9.8 弹窗只有一套：连输入框也不许用原生 prompt

三种模式一套皮（`static/js/canvas-dialog.js`）：`siteConfirm→bool`、`siteChoose→index|null`、`sitePrompt→string|null`
（回车提交、Esc 取消、取消返回 `null`，确定返回**原始字符串**，trim 判断留业务侧）；`aria-modal` + 首个焦点落输入框并全选。
调用方一律 `window.sitePrompt ? await window.sitePrompt({...}) : prompt(...)`（脚本没加载时回退原生，不许「点了没反应」）。
仍用原生弹窗的只剩基线 `h3-canvas.js`（版本命名/插骨架/导入确认，R3，改要两仓库同步）。用例 `c111`。

### 9.9 弹窗按窗口自适应；滚动要看得见

「框太小、拖不动、底下编辑不了」的真因往往是**框里那页从来没滚过**。

- 尺寸用 CSS 表达、不用 JS 量（`min(1200px,100%) × min(900px,100%)`，窄/矮屏整层铺满去圆角）；**禁止写死高度回潮**。
- 右栏 `overflow:auto` + `overscroll-behavior:contain` + 10px 常显滚动条，`.smodal-fade` 只在还能往下滚时亮。
- **嵌入模式必须把滚动条交回 iframe 自己**（`html[data-embed="1"] .shell{height:auto;overflow:visible}` +
  各接入页顶栏以下 `flex:1;min-height:0;overflow-y:auto`），否则外层 `100vh overflow:hidden` 直接把下半截裁掉。
- 固定视口设计器（参数面板）**不要改整页滚动**（左图与右栏必须同时可见）。用例 `c170`、`c172`。

### 9.10 消息中心：右上角铃铛是唯一通知入口

- **一处挂载**：`message-bell.js` 由 `asset_version.py` 全局出口注入全部页面（普通页挂 `.topbar`、画布页挂 `.h3-top-right`；
  `?embed=1` 或 iframe 里不挂），30 秒轮询 `/api/messages/unread-count`，面板最多 8 条。
- **一份账**：`app/messages.py` 把任务终态与 hub 公告物化进 `data/messages.json`（公告按 id 去重、正文更新不改 `read_at`；
  任务按 id 幂等；删除只写 `deleted_at`；公告毫秒归一成秒）。公告拉取失败沿用静默降级，**不许在铃铛上挂红色报错**。
- 接口：`GET /api/messages`、`/unread-count`、`POST /{id}/read`、`/read-all`、`/refresh`、`DELETE /{id}`；
  页面 `/messages`（筛选/搜索/分页/批量已读/软删）。用例 `tests/test_messages.py`。
## 10. 导入导出

### 10.1 导入只有一条落盘链，两个视图

**六个 HTTP 门面共用一个函数**（`/api/workflow-exchange/import`、`/api/gen/workflows/import`、`import-file`、
`/api/apps/studio/publish`、插件 `apps.import`、`/api/plugin-roots/{pid}/apps`）→ 全部调
`app/workflow_import.py::import_workflow`，落盘恒为 `workflows/imported/<slug>.json` + `<slug>.config.json` +
`gen_catalog` 里一条 `custom/*`。「AI 应用」只是这条记录的**另一个视图**（外加 `app`/`purpose`/`owner_appid`），
**不是第二份数据**：`/api/apps`、`/api/gen/workflows/imported`、画布模型下拉三者同源 `gen_catalog.models()`。

| 位置 | 职责 |
| --- | --- |
| `/workflow-exchange?direction=import&from=apps` | **唯一导入落点**（拖/贴 json、UI↔API、节点图、契约映射、绑定画布），导完即成应用 |
| `/apps` | **看与治理**（封面/说明/分类、设默认、转内置、隐藏、删除）；两颗「导入」只送人去落点 |
| `app-studio.js` 的 comfy 分支 | **进阶封装**（补 `app` 契约/归属/用途与执行根） |

边界：不改 `import_workflow` / 落盘路径 / `custom/*` id 规则（会毁掉老画布绑定与用户资产）；不删向导 comfy 分支
（external 分支是「外接 API 封装成应用」的唯一写入口）；不写第二套导入表单（R20）。用例 `c165`。

### 10.2 极简导入：用户选的类型决定开放面

`POST /api/workflow-exchange/import-simple`（`kind ∈ image/video/audio`，video 必须带 `subtype ∈ text/reference`）。
链路：`parse_document → build_contract`（不写盘）→ `standard_panel` → `_narrow`（按类型只留关键参数）→ `save(dry_run=True)` →
`import_workflow(contract=cfg)` **一次落盘**。收窄后没有可调参数就退回标准面并给 note，**绝不因此导入失败**。

开放面：image = `prompt` + `resolution/width/height/aspect_ratio/megapixels`；video = 上述 + `duration_seconds/total_frames/fps`
（`reference` 再开参考素材槽，`text` **一个素材槽都不开**）；audio = `prompt` + 时长 + `source_audio/drive_audio/ref_audio_*`。
**类型决定开放面，不覆盖产物类型**（后者是输出节点的物理事实）；类型与子类型写进 `description`，应用卡片可见。
边界：不改 `workflow_probe.classify()` / `build_contract()` / `build_config()` 这套共享内核，收窄只作用于本端点新生成的契约
（专家 `contract`、老接口、H3 的 `libtv` 开放面、已有 `.config.json` 一律不动）。用例 `SimpleImportFaces`、`c166`。

### 10.3 导入是一个全局弹窗，任何页面就地弹

唯一入口 `window.__importOpen()`（`static/js/import-simple.js` 全局弹窗组件，幂等一份实例）；老深链继续认、进页面自动弹。
**必须挂 `window.top.document`**（设置第八类 ComfyUI 是 `iframe ?embed=1`，挂 iframe 里会被父窗口裁掉；跨域失败回落自身）；
`z-index:320`（高于设置 260、toast 300）。**脚本顺序是坑**：组件必须排在 `workflow-exchange.js` 之前
（它的 `applyImportDeepLink()` 同步调 `__importOpen`）。
详细导入（分析卡/参数映射/节点图/专家模式）**不进弹窗**：弹窗底部 `?direction=import&detail=1&from=modal` 落到互通页。
后端零改动：成功后派发 `import:done` 与 `we:models-changed`，复用页面自己的刷新。用例 `c167`。

### 10.4 导入导出默认口径 = .zip

**默认 `.zip` 不是 JSON**（裸 JSON 不带素材，导完图全缺）：列表页顶栏「主按钮直接开 zip 选择器 + 小箭头展菜单」，
菜单里 **zip 在前并标「推荐」**；卡片 hover 导出统一走 `/api/export/all?kind=h3&canvas_ids=…`（文案「导出包」），
不许回到裸 JSON 的 `/api/canvases/{id}/export`。画布页由补丁层 `canvas-export-menu.js` 提供「导出画布包 .zip」并排在 JSON 之上，
**不改基线**（R3）。用例 `c86`、`c90`。
## 11. 插件 v2（子应用化契约）

### 11.1 插件 v2：子应用化契约

> 状态：P0 / P1 / P2 **全部实装**，插件侧不再有 501，`/api/status.features` 带 `plugin-v2`。
> 各阶段落地清单与门禁数字见 `docs/history/2026-12.md`「归档 11.1」。

**定位**：插件 = 自带配置 + 自带前端界面的子应用。执行端地址、连接检查、工作流、参数契约全由包内配置提供；
主程序只做导入、注册、隔离、代理、挂载，**不再内嵌插件配置编辑器**。包不再是纯数据，但**仍不携带后端可执行代码**。

**包结构**：`manifest.json` + `ui/`（index.html / app.js / app.css）+ `config/`（defaults.json / workflows / panel）
+ `README.md`。`format` 仍是 `storyboard-channel-plugin`、`version` 升 2，**v1 包继续可读可并列安装**。
扩展名白名单新增 `.html`/`.js`；zip 的大小 / 条目数 / 解压上限 / 防穿越 / 防符号链接口径不变。
manifest 新增 `appid`（全局唯一）/ `entry`（`ui/<名字>.html`）/ `permissions[]`（八项白名单）/
`registration`（只许写 `key_env` 名）/ `paths`（只许 `data`、`config` 两个单层相对名）。
**一律拒绝 `script`/`python`/`backend`/`entrypoint` 这类后端入口字段**；v1 仍拒绝 `ui`，v2 允许 `entry`。

**导入时（路径与身份）**：预览（`confirm=0`）只校验不落盘。确认弹窗填 `data_dir` / `config_dir`，
默认 `<SIMPLE_HOME>/data/plugin-data/<appid>/{data,user-config}` —— **运行时数据与包目录分开**（升级进 `.trash` 不带走数据）。
外部路径 `sysenv.split_paths()` 解析 + `resolve()` 越界校验（R13）：不许源码目录 / 仓库根 / 插件根 /
与别的 appid 重叠 / `..` 越级 / 盘符硬编码，两目录不能相同，越界 400 + 中文原因。
`appid` 冲突必须 `overwrite=1`；旧包只软删进 `data/plugins/.trash`（R2）。注册密钥 `secrets.token_urlsafe(32)`，
明文只写 `data/plugin-data/<appid>/plugin.env`，**不回显不入库**，注册表只存 `key_env` + `key_hash`；
升级轮换密钥；插件前端不持长期密钥（宿主建通道时服务端签发短期会话凭证）。

**运行期（沙箱与桥，R18 的关键）**：`/plugin/<appid>/` 返回宿主页，包内入口页放进
`<iframe sandbox="allow-scripts allow-forms">`，**不给** `allow-same-origin` / `allow-top-navigation` / `allow-popups`
→ 插件是 opaque origin，拿不到主站 cookie / localStorage，也无法直接 `fetch` 同源 `/api/*`。
包内资源走 `/plugin/<appid>/assets/<rel>`（复用 `transfer._safe_member`，R8）；包内 JS 不许外联 CDN / `eval` / `new Function`。
唯一通道 `postMessage`（校验 `event.source`、一次性 `channel_id`、`appid`），服务端逐条校验 `appid` + 签名 + `permissions`，
未声明 403，**不代理任意 URL**（防 SSRF）。数据接口统一 `POST /api/plugin-bridge/<appid>/<method>`，方法白名单：
`data.read/write`（限 `data_dir`）、`config.read/write`（限 `config_dir`）、`gen.models.read`、`gen.tasks.submit/read`、`apps.import`。
生成任务由 `app/plugin_tasks.py` 代理：复用主程序执行器，`model_id` 只能是本插件 `apps.import` 引入的
`custom/plugin-<appid>-<slug>`；只收窄六字段（`model_id`/`prompt`/`params`/`vars`/`refs`/`type`），
拒内联工作流与外链素材，每插件 60 秒 12 次限流；查状态按任务自身 `model_id` 复核归属。

**与主项目融合**：带界面的 v2 包**不在侧栏各占一条**；入口只有「插件管理」一处——侧栏「设置」组一条
`/plugins`，插件详情里「打开插件界面」在**本页右侧抽屉**载入 `/plugin/<appid>/`（不整页跳走，
关抽屉时把 iframe `src` 清空，插件界面的轮询跟着停）。宿主握手时 `hello` 带 `scheme: 'light'|'dark'`
（按 `__themeRegistry` 里当前主题 `bg` 的亮度算，宿主不写「哪几个 key 算深色」），插件据此切自己两套配色；
老包不认这个字段就按自己的默认配色跑。主程序侧配置入口同样只有「插件管理」这一处。
插件经 `apps.import` **显式**把包内工作流封装成 `custom/plugin-<appid>-*` 应用（带 `owner_appid`，
停用/卸载即下架、启用/重装即恢复，只改 `enabled` 不删文件）；`apps.import` 回给界面的 `param_schema`
**必须渲染成可编辑控件并放进 `vars`** —— 只传 `prompt` 会按工作流原始大尺寸跑（真机 211s 仍 running）。
内置 H3 模板是出厂基线、未插件化；R3/R4 不变，R5/R6/R10/R11/R12/R17 不放宽。

**分阶段验收（新增行为必须补用例）**：P0 包规范与注册（v1/v2 兼容、`appid` 冲突、路径越界、密钥不回显）；
P1 沙箱与桥（sandbox 属性静态锁、握手不带凭证、跨 appid 数据隔离、未声明 403、穿越 400）；
P2 应用与任务（403 / 缺 workflow / 非法 slug / 超 2 MB 400、命名空间锁死、跨插件与内置模型 403、限流 429、产物裁剪）。
### 11.2 插件与应用分开管理；应用侧选执行端

三处职责互不越界：

1. `/plugins` —— 插件安装 / 启停。
2. `/plugin-roots` —— **只管插件侧执行端**：URL / 并发 / 线程 / 调度 / 四档超时 / 体检 / 负载。
   不列派生应用、不放新建表单、不放迁移按钮、不统计应用数；顶部放「AI 应用 · 勾选执行端」跳转。
3. `/apps` 右栏「执行插件」勾选面板（`static/js/app-exec.js` + `app-exec.css`，挂 `#appExecBox`）：
   本机默认端自动勾上；勾多个端点 = 多机并发；外部 REST API 应用只显示说明不显示勾选。

- 数据契约 `app/app_exec.py`：目录条目 `exec_targets: ["<pid>:<endpoint_id>", ...]`。
  缺失 / 空 / `auto` / 勾的端点全部失效 → 动态回落 `default_key()`（内置插件第一个启用端点），
  **不写死 URL**。`save_targets()` 校验每个 key 在 `options()` 里、最多 16 个，非法 400；
  空数组 = 恢复默认。
- 执行链：`gen_api.submit()` 写 `request["exec_targets"] = app_exec.resolve(model)`；
  `exec_pool.acquire_for()` 按 key 前缀分组到各 pid 的池、挑 `running` 最少的池，再
  `Pool.select(allowed)` / `Pool.acquire(cancel, allowed)` 只在该应用白名单端点里调度。
  没配池回落 `root_plugin` 的池（旧全局闸门）。跨插件只做粗粒度选池，池内仍走
  `least_queue` / `round_robin` / 两层闸门。
- 接口（`app/routes_app_exec.py`）：model_id 含 `custom/` 斜杠，所以走 query / body
  而不是 `{model_id:path}` —— `GET /api/app-exec/options`、`GET /api/app-exec?model_id=`、
  `PUT /api/app-exec`、`POST /api/app-exec/reset`；`/api/status.features` 登记 `app-exec`。
- 用例：`AppExecTests` 5 例、`c150_app_exec_targets_default_and_multi`。

## 12. 生成通道契约

**两种提交格式并存是故意的**，落在同一张任务表、同一个执行器：

| 入口 | 格式 | 谁在用 |
| --- | --- | --- |
| `POST /api/canvas-comfy-tasks` | 旧格式：`{workflow_json, params, type, snapshot}`（画布 inline 拼好） | `h3-canvas.js`（不改前端也能跑） |
| `POST /api/gen/tasks` | 窄接口：`{model_id, prompt, params, refs, snapshot}` | 新代码、外部调用方 |

- **内嵌工作流跟模型走，工作流与入参是两层**：节点上只有「当前模板」那张图，换模板由
  `gg-inline-workflow.js::rebind()` 把旧图寄存在 `workflowInlineByWorkflow[旧模板名]`，换回再取回、**不删**。
  换工作流一个字节都不动素材入参（连线/提示词/种子/比例）——别把「图」和「落点」绑死。
- 目录里**没有**这份模板时（导入复刻画布），`/api/canvas/resources/compose` 回落 `app/inline_compose.py`：
  按**图自己的连线**组装（素材填 `LoadImage/LoadAudio/LoadVideo`，多槽按 `ref_*.N` 排序；提示词填消费者上游文本节点；
  种子填 `RandomNoise.noise_seed`；时长填 `length` 上游旋钮），宽高写死的列进 `baked` 由前端提示。只在 `tool_unknown` 兜底。
- **旧图体检**：往图里**已有**节点写它不声明的输入 = 旧图（坑：通用参考换口型锁源，`136.drive_audio` 落到
  `MiniMaxH3ReferenceToVideo` → 执行端报 `unexpected keyword argument`）。前端 `staleTargets` 判出旧图就不走内嵌并提醒一次；
  后端 `workflow_slots.unknown_patch_inputs` 按 object_info 复核，对不上 400。用例 `InlineComposeTests` + `InlinePatchGuardTests`。
- 目录：`GET /api/gen/providers`（只回显 key「配没配」）、`GET /api/gen/models`（模型 + `params` 声明，**加模型只加数据不改代码**）。
  provider 三种：`h3`（引擎组装）/ `comfy-local`（本地工作流）/ 云端厂商（协议 v2）。
- 任务在 `data/tasks/<task_id>.json`（重启能收尾）；**每次提交留一条跑片快照**（`data/snapshots/`：请求全量 + 最终 workflow +
  素材与 workflow 的 sha256 + `Picture 顺序 → 文件名`），`/api/snapshots/{id}/rerun` 按当时字节原样重跑。
  审计出口 `GET /api/snapshots/audit`（只读快照、默认含失败记录）；`data/tasks` 是运行时账本（`_prune` 轮转 400 条），两者别混。
- 关生成：`SIMPLE_GENERATION_ENABLED=0`（提交报「生成通道已关闭」）。**产物不自动入库**（只认 `POST /api/hooks/capture`）。
- **本地提交不排队**（`app/tasks.py::_run`，2026-12-08 拍板）：ComfyUI 自己有队列，客户端再排一次就是双队列 ——
  任务在本地干等时 ComfyUI 队列里看不到它、排不到队首、也不能在 ComfyUI 那边取消，服务一重启这条请求就丢了
  （旧报错「任务没跑到 ComfyUI 就中断了（服务重启 / 进程退出）」正是这么来的）。拿到 `prompt_id` 就入 ComfyUI 队列，
  排队位置看 `progress.queue_position`；`/api/status` 的 `gen_queue` 只报在途条数与池占用（`waiting` 恒 0）。
- **失败重试只对瞬时错误**（`SIMPLE_COMFY_RETRY`，默认 1）：显存不足/连接被拒/连接重置 → 重新组图、重新落快照、清掉旧 `prompt_id` 再提交；
  渲染超时、参数错、节点报错**不重试**。次数与原因落 `retry_count`/`retry_reason`/`attempt`。
- **百分比只在有分母时报，且永不超过 99**：分母是「至少两步」的采样计划；一步采样与无采样器的工作流只报阶段 + 已用时间。
  `pct`（0–99）驱动进度条，`percent`（0–1）只作细分，**100 只由任务终态给**。三个界面（画布卡片、应用页、灵感市场）读同一份 `progress.pct`。
- **阶段从 `executing` 事件推、只前进不回退**（`_advance_stage` + `bind_plan` 存的「节点号→类名」）；词表只有 `progress_hub.PHASE_LABEL` 一份。
- **重启后正在跑的任务必须能接回**（`tasks._adopt_running`）：计划、阶段表和 WS 读线程都只在提交那一刻建立，进程一换就全丢，
  正在跑的任务从此收不到事件 —— 卡片只剩转圈、没有采样预览。所以 `_live_progress` 见到 `progress_hub.has_plan()` 为假就用任务自己的
  快照（`snapshots.get_workflow`）重建一次计划（失败按 `ADOPT_RETRY` 30s 节流）；计时起点同样从 `started_at` 补。**别再让进度依赖「进程活过整条任务」**。
- **生成预览按「谁更清楚」定优先级**（`preview_frames._PRIORITY`）：`binary`(1) < `kj`(2) < `final`(3)；高档落盘后低档不许覆盖，
  高档静默 `OWNER_GRACE`(15s) 才让位。**采样预览是探测式注入**（`preview_inject.attach_override`）：提交前问一次
  `object_info/ModelPreviewOverrideKJ`，问不到就不加、退回「解码后一帧」；判据「class 含 guider/sampler 且有 `model` 连线」，
  不写 H3 特判；**不许在代码里写模型文件名**；必填的连线型输入造不出来就整条放弃。开关 `SIMPLE_PREVIEW_OVERRIDE` 等见 `.env.example`。
- **预取的帧号 → 地址只在一处拼**（`tasks.preview_of`）：hub 与 `comfy._merge_hub` 只回 `{seq, ext}`，`seq` 当缓存版本号；
  画布轮询的单任务报文（`routes_gen._task_payload`）必须过一遍它。**少这一个 `url`，卡片那层 `<img>` 就没有 src**——
  现象是「百分比在跳、画面一直黑」，收尾那次轮询也要补（最后一帧往往只有那一刻才拿得到）。同一处给 `kind`
  （`mp4`/`webm` → `video`），前端按它换 `<video>`，**不许在前端嗅扩展名**（同一条约定写两遍必有一份过期）。
- **动图预览是默认行为**（`SIMPLE_PREVIEW_OVERRIDE_FRAMES`，默认 24 帧 / 8fps）：每步把该步 latent 抽 N 帧编成短片，
  装了 NVENC 的执行端推 `video/mp4`、没有的推 animated webp，两条都收（`preview_frames.strip_header` 认 `ftyp` 头）。
  `FRAMES=1` 就是静态单帧（最省）；卡片是几百像素的框，24 帧 512 长边约一两百 KB，48 帧 1024 能到几 MB——别留桌面端口径。
- **工作流自带预览节点要归位**（`preview_inject._normalize_override`）：导入的工作流里常带一个 `ModelPreviewOverrideKJ`，
  默认值按桌面端调（48 帧 / 1024 / `suppress_default_preview=true`）。接线、画质、vae 选择一概不动，只把三个
  纯展示型旋钮换成配置值（帧数 / 帧率 / 长边）＋ 把掐掉的兜底预览开回来。
- **分母信执行端，不信估算**：`progress_state` 里各节点的 `max` 是真步数，比从 `sigmas` 条数数出来的可信
  （写死整串 sigma 的模板会出现「11 条 sigma 跑 8 步」，拿估算当分母百分比永远到不了头）。`_merge_ratios` 记 `engine_max`，
  `_recompute` 用 `_weights_of` 换算权重：报过 `max` 的节点按它算，没报过才退回 `estimate_plan`。

### 12.1 导入 ComfyUI 工作流作为模型

| 接口 | 作用 |
| --- | --- |
| `POST /api/gen/workflows/preview` | 只反推契约、不落盘（会开放哪些参数、锁了什么、输出类型） |
| `POST /api/gen/workflows/import` / `import-file` | 落盘 + 生成 `.config.json` + 登记 `data/gen_catalog.json` |
| `GET /api/gen/workflows/imported` | 已导入清单 + 指向丢失文件的坏条目 |
| `DELETE /api/gen/models/{id}?purge=` | 默认只摘登记；`purge=1` 挪进 `imported/.trash`（不真删） |

- **两种格式都收**：API 格式原样用；UI 格式由 `app/workflow_ui.py` 转（`widgets_values_named`，没有就按 `input_order` 对齐；
  `Reroute` / `SetNode`+`GetNode` / 旁路穿透，`PrimitiveNode` 变常量）。
- **契约由 `workflow_probe` 反推，不是手写**：素材节点看下游语义（`ref_image_N` / `first_frame` / 兜底 `input_image`），
  权重名与采样链进 `locked`。
- 调用规则（`gen_api._local_request`）：`params` 键是契约参数名 → `vars`，是节点号/点号 → 节点补丁；`prompt` 必须命中契约 `prompt` 槽；
  `refs` 按槽位顺序上传。**参数名不在契约里直接 400**，不静默忽略。
- 文件落 `workflows/imported/<slug>.json`（gitignore，属用户模板），`provider=comfy-local`；别搬进随仓库分发的 `_spec/`。
- 返回的 `models`（`{unmapped, missing, checked}`）是**能不能跑**的判据；导入成功 ≠ 能跑。
- **门面可编辑**（`PATCH /api/gen/models/{id}`，仅导入的）：名称/说明/分类/参数默认值覆盖/**启用开关**（`enabled=false` 后提交直接拒、菜单置灰）/
  效果示例图（`cover` 只收 `/assets/` 本站地址）。默认值只有显式覆盖才注入：显式传参 > 覆盖值 > 模板原值。
- **模型应用页 `/model-app?id=…`**：左侧表单按目录声明渲染（素材槽用 `inputs[bucket].slots` 里的**真实槽名**，猜名字必 400），
  右侧效果示例 + 立即运行。与画布、外部脚本同一条契约。
- **目录是分类的唯一依据**：`output_kind` 决定表单文案/运行按钮/结果渲染/封面，`inputs[bucket].slots` 决定素材区。
  前端不猜槽名：目录没给 slots（h3/云端）就提交不带 `slot` 的 refs；`slots=[]` 且 `slot_mode=none` 表示模板无契约、不渲染上传区。
  产物按 `items[].kind` 优先、目录桶次之、`outputs` 按扩展名兜底。
- **参数下拉 + 统一「分辨率」虚拟参数**（`app/gen_resolutions.py`）：`params.*.type=select` 渲染成下拉，`options` 收 `["2","4"]` 或 `{value,label}`
  （**不能拿标签当提交值**）；`default=""` + `placeholder` = 按模板默认，别预选尺寸。同一个 `resolution` 按契约能力展开四类真实参数：
  H3 → `aspect_ratio`+`megapixels`（32 倍数网格，**1920×1080 不在内**）；高清生图 → `width`+`height`；编辑/放大 → 只有 `megapixels`；
  无契约老模板 → `EmptyLatentImage` 节点补丁（节点号按 class_type 扫出，不是猜）。契约未暴露尺寸的标 `resolution.mode=fixed`，
  只提示不给下拉，**绝不绕过契约写节点补丁**。档位预设只在 `gen_resolutions` 一处改（`576x1024`/`1024x576` 是实际跑过的档，别删）。
- **主提示词只有一条通道：顶层 `prompt`**（画布、应用页、外部脚本共用）。`params.prompt` 只是「有没有提示词框」的声明，**不是提交值**；
  `_normalize_prompt()` 兼容早期塞在 params 里的调用方。**别把 prompt 放回 params**：无契约模板会把它当节点补丁名。
- **枚举/范围校验只约束「用户新输入」**（`workflow_spec._resolve_vars`）：传进来的值**等于模板原值**时跳过校验，
  审计里标 `unchanged`。模板里常有版本遗留值（`H3ContinuumSamplerV39.aspect = "Auto from First Image"`，
  节点声明只剩 `default`、没有 `options`，tooltip 也写着 legacy），画布 / 快照 / 长视频配方会把它原样递回来 ——
  逼它通过对外枚举（8 个画幅）等于让模板自己跑不起来，报错还指向「画面比例只能取 [...]」，与真因无关。
  三条边界：素材槽不放行（占位文件名仍按缺素材处理）、带单位换算的槽不放行（秒 vs 帧没有可比性）、
  用户真传一个非法值仍然 400。
- **素材槽在提交前证伪类型**（`workflow_spec._check_media_kinds`）：判据三样现成的东西 —— 契约槽的 `type`、
  `config.kind_of(文件名)` 的扩展名归属（与上传校验同一张表）、`standard_vars.json` 的 `rules.slot_reads`
  （这个槽的加载节点读得动哪些容器）。`a.mp4` 进图片槽、`a.png` 进视频槽直接 400 并点名变量；
  **音频槽收视频是对的**（`LoadAudio` 走 av 解码，带音轨 mp4 能读，「拿上一段成片当驱动音频」就是这条路），
  所以「能读什么」住数据字典、不写死在代码里，变量换了加载节点就用 `reads` 覆盖。
  **扩展名不认识的一律放行**（ComfyUI 侧文件名可能没有扩展名、也可能带子目录），不去猜。以前这类错
  要等执行端回一句 `Invalid image file`，排查方向全错。
- **目录说「必须带底图」= 契约里那个落点必须 `required`**：`needs_source` 只看目录（画布挂图提示），
  接口层只认契约 `required`；两边不齐时前端会拦、接口不拦，零素材请求一路走到组装，最后跑起模板作者的样图
  （`example_input_image.png` / `voice_ref.mp3`），用户拿到一张不是自己素材的结果还以为是成功了。
  A09 专门守这条对齐（读 `.config.json` 原文，不用解析结果自证）；改模板补底图槽时两处一起改。
- **无契约本地模板的语义参数**（`app/gen_semantic.py`）：`seed`/`steps`/`negative_prompt`/`cfg` 按 `KSampler` 的 `positive`/`negative`
  连线扫出真实节点号翻译成节点补丁；扫不到就明确报错，**不许静默忽略让任务「假成功」**。补契约后自动改走 `vars`。
- **内置目录只保留上传条目**：画布在用的成型工作流从上传清单里选（应用页与画布模型菜单同一份 `/api/gen/models`）。

### 12.2 画布怎么用接入的模型（canvas-model-menu.js）

`static/js/canvas-model-menu.js` 是补丁，**不改 h3-canvas.js 一行**：① 视频镜头节点参数条多一枚「接入模型」胶囊（MutationObserver 常驻补回），
菜单列 `/api/gen/models`（按视频/图片/音频分组），选中写 `n.customModel = {id, label}`；② 包一层 `window.fetch`：
`POST /api/canvas-comfy-tasks` 时若该节点有 customModel，改写成 `POST /api/gen/tasks`（`129.noise_seed→seed`、
`132.value→duration_seconds`、`115→megapixels/aspect_ratio`、`136.ref_*→vars.ref_image_N`（0 基→1 基，值是已上传的文件名、不重复上传）；
契约里没有的参数不传）。轮询/进度/结果写回复用上游（同一张任务表）。

边界（有意如此，别"修"）：**产物类型必须匹配节点类型**——只有 `output_kind=video` 能写 customModel，图片/音频模型渲染成「打开应用页」链接；
**只对视频镜头节点生效**（图片节点请求体没有 snapshot，拦不到节点号）。节点带 `workflowInline` 时换模板一律走 `rebind()`，
**素材入参不动**，别在 pickModel 里删内嵌图。关闭：删 `customModel` 或 `__canvasModelMenu.off = true`。

### 12.3 锚点接续的提交前补偿（anchor_overlap.py）

接续模板（`WF-15`/`WF-16`）在契约里用 `anchor_window` 声明自己怎么接，`anchor_overlap.compensate` 就地改请求：

| 声明 | 做什么 | 不做的后果 |
|---|---|---|
| `frames` / `fps` | 请求时长 += 窗长（22 帧 = 0.9167s），生成完裁掉开头同长 | 成片短 0.9167s |
| `overlap_audio` | 源片尾音拼到驱动音前，裁窗后音画同回本段起点 | 口型整体晚 0.9167s |
| `style_anchor` | 本段**一张参考图都没挂**时抽接续源尾帧补成 `ref_image_0` | 零参考段画风重抽，接完整条变日漫 |

`style_anchor` 边界：用户挂了图就完全不动；补的是**尾帧**；抽帧/上传失败只让字段为空，**不许阻断出片**；同源片按指纹复用。
模板自带锚点链时 `900` 是完整节点（`inputs.file`），画布补丁写扁平 `{file}` —— 读值/写值一律走 `_slot_value`/`_slot_write`，
只读顶层会让时长补偿和风格锚**静默失效**。前端 `h3-anchor-source.js` 标「链头 / 第 N 段」，非链头只劝一次「改接链头」。
用例 `AnchorStyleAnchorTests` + `tests/probe_anchor_source.js`。

### 12.4 工作流可用性体检（workflow_health.py）

「这条应用现在能不能跑」要在点生成**之前**回答，三处共用同一份报告（应用库状态点、导入后体检、画布失败时底栏「排查」）：

| code | 判据 | 一键修复 |
| --- | --- | --- |
| `executor_down` | 拿不到 `object_info` | 无，给排查步骤 |
| `node_missing` | `class_type` 不在节点表 | 无，给「复制给 AI」装节点包 |
| `model_missing` | **该节点该输入**的候选里没有这个文件 | 无，给目标 `models` 子目录 |
| `required_missing` | 必填、图里没有、声明里也没默认值 | 导入的工作流可补默认值并写回 |
| `placeholder_unmapped` | `is_placeholder` 且映射表里没有 | 无，给 `.env` 键名与绝对路径 |

四条硬约束：① **不猜**（执行端连不上只报 `executor_down`，一律不判节点/模型——「问不到」≠「全缺」）；
② **占位符只能用 `workflow_models.is_placeholder` 判**（写成「不在映射表里就算」会把真实模型名全报成未映射）；
③ **候选清单按节点按输入取**（`comfy.options_in(info, class_type, input)`，不用整表并集）；
④ **一键修复只做确定安全的**（`fill_defaults` 先挪 `imported/.trash` 再写回；内置模板**不改文件**）。
缓存 `data/workflow_health.json`（不入库），过期看「工作流 mtime+size 或执行端 base 变了」；导入路径 `allow_network=False`。
措辞在 `app/health_advice.py`（判定是逻辑、文案是产品），前端 `workflow-health.js` 只排版。检查完要回执
（`__wfHealth.open(id,{onReport})`），否则点完「重新检查」徽标还挂「结果已过期」。
接口 `GET /api/apps/health`、`POST /api/apps/{id}/health`、`POST .../health/repair`。用例 `WorkflowHealthTests`、`c264`。

### 12.5 H3 参考音频：音色是条件，音轨要 drive

同一份「挂参考音频出视频」，多参生视频与口型链是**两套机制**，别互相套用：

| 链路 | 模板 | 136 节点 | 参考音频是什么 |
|---|---|---|---|
| 多参生成视频 | `WF-13`（`builtin/h3-lossless`） | `MiniMaxH3ReferenceToVideo` | `<Audio N>` **音色条件**：模型照这个音色把 prompt 里的台词说出来 |
| 口型链 | `WF-14` / `WF-16` | `MiniMaxH3AudioConditioningT8` | `drive_audio` + `audio_mode=lock_source`：音轨**就是原声** |

**多参必须用官方 `MiniMaxH3ReferenceToVideo`**（2026-12-08 用户拍板）：一片一条主音色、模型生成台词；T8 的 native 档同输入不等价，别替。实测数字（F0 与相关性）见 `docs/history/2026-12.md` 归档 12.5。

三条硬约束，写错不报错、只静默出错：① **挂两条音色必退化**——男女各一条喂进去，出来两句同一个人；引擎没有「第 N 条音频给第 N 个角色」的旋钮，多角色只能分段生成再拼（longform / continuum）。② **音频总长要盖住视频时长**——没音源的地方模型只能编，11 秒往后的实测是彻底静音，提交前该提示。③ **`add_source_as_reference` 必须 False**（T8 线）——打开它会把锁定音轨插成 `<Audio 1>`，用户 prompt 里的序号整体后移一格。

**复现一次出片要读 ComfyUI history 的 `138` 值，不是任务存档的 `request.prompt`**：存档存的是用户输入，进引擎的是编译稿（差在 `/sd25-pe`、模式头与 `<Picture N>` 音频指代），拿存档稿重跑等于换了个输入。
## 13. 渠道与模型接入

### 13.1 渠道：执行来源只有一层

- 渠道 = 一个协议（ComfyUI）+ 多个节点（URL）。节点是执行池端点的引用，形如 `<pid>:<endpoint_id>`，**不写死 URL**。
- 应用只存 `channel_id`；**不存 = 跟随全局默认**（改全局默认，没单独指定的应用立即跟着变）。
  旧 `exec_targets` 保留为兼容，保存它时清掉 `channel_id`，保证只有一个真相源。
- 数据在 `data/channels.json`（`app/channels.py`），接口 `/api/exec-channels`（GET/POST/PUT/DELETE +
  `{cid}/default` 设默认 + `test` 测地址）。**`/api/channels` 是渠道插件注册表（`channel_plugins`），两者不是一回事。**
- 只有**真的新增节点**才重写执行池（`new_nodes`）；编辑已有渠道不许覆盖 `/plugin-roots` 里的并发与四档超时。
- 回落：`expand()` 过滤失效节点并回落本机；渠道删除后引用它的应用回落全局默认（不删应用数据，R2）。
- **「本机」按地址认，不按顺序认**：`local_key()` 取回环地址那个端点（127.*/localhost/::1），一台都没有才退回第一个 enabled。
  **不许「第一个 enabled 就是本机」**——云 URL 排前面时会把任务静默跑在别的机器上。回落时写 diag `channel.fallback`，
  节点全停用的渠道置灰、已钉住的 pill 标「（已停用）」。

**13.1.1 画布节点与上传都认渠道。** 上传先走 `/api/upload/ensure` 带 `channel_id`，
`upload_targets_for_channel()` 交给 `comfy.upload_multi_scope` 逐台传，多端时 `has_input()` 要求每台都有；
画布旧契约（body 无 `model_id`，模板名在 `type` 里）在 `gen_api.submit` 的旧分支就 return，
必须按 `channel_keys(channel_id)` 写出 `exec_targets`。解析口径（`app_exec.channel_keys`）：
显式渠道 → 钉该渠道端点；空 → 跟随全局；**例外**是「全局默认仍是内置 `ch-local` 且池里有多台」→ 返回空（不钉），
素材仍传遍每一台。节点字段 `node.channelId`（空 = 跟随全局，靠「没有这个键」表达），`canvas-model-menu`
改写窄接口时要透传，否则选模型会把刚选的机器丢掉。

**13.1.2 实时状态与队列。** 只有 `GET /api/exec-channels?probe=1` 才探活，结果挂每个渠道 `health`
（`{online, idle, nodes, online_nodes, running, pending, queue, local, ms, detail}`）。数据源 `exec_pool.status_of()`
→ ComfyUI `GET /queue`，**只探这一个接口**。三条硬约定：① **并发探 + `STATUS_TTL=5s` 缓存（失败也缓存）**
（串行问 3 台叠 3.6 秒，弹层像卡死）；② **`local` 单独算**（本进程已占位但远端队列还没列出）；
③ **离线 ≠ 空闲**：`idle = online and queue+local == 0`，与调度侧 `DEAD_PENALTY` 同一判断。
`exec_pool.save()/reset()` 清状态缓存。UI 按「闲置（绿）→ 排队（橙）→ 离线（红，仍可选）→ 节点全停用（灰）」排。

**13.1.3 「随机可用」这一档。** `channelId = 'any'` = 池里谁闲用谁，与「跟随全局」（钉在全局默认）是两回事。
值不是 `'auto'`（后者语义是「跟随全局」，混用会让两者变成同一个值）。解析不用特判：`channels.expand('any')`
返回全部启用端点，执行池按 `least_queue` 挑，掉线的由 `DEAD_PENALTY` 垫底。`listing(probe=1)` 另返一份 `any`
（含 `pick` 落点、`pick_key`、`available[{url,label,concurrency,has_token}]`），右栏必须写出端点配置本体。
**厂商是第一层**：顶部三档 ComfyUI / 外部 API / 本机浏览器，**下面三档共用一张「胶囊 + 双列模型卡」网格**
（2026-12-11 用户收口：左列渠道 / 右列模型的两栏退休，「统一在一起选择，选择完显示渠道和具体模型」）。
**切厂商只换网格、不落盘**，`node.vendor` 只在「点一张卡」时写（`'comfyui'` / `'external'` / `'browser'`，
老画布靠 `vendorOf()` 反推）。加一档要同时改**三处**（开关、胶囊数据源、点卡写入口），漏一处就是
「模型能选、弹层里点不到」，`VendorPolicyTests` 锁这条。
胶囊在 ComfyUI 档是**执行端**（跟随全局 / 随机可用 / 各渠道，不过滤卡片），在外部档是**厂商**（会过滤）；
写 `node.channelId` 只有一条路：点一张本地卡（`applyLocal`，渠道与模板一起写）。停用的渠道仍可点，
pill 写「（已停用）」——后端会回落本机，界面上必须看得出来。
模型菜单按厂商收窄（`vendorOfNode(node)==='external'` 只列 `source_kind='external'`），被挡数量写进脚注。
网格默认露几行**按容器量**（`previewRows()`：`clientHeight` 上限 ÷ 首卡高度，只露整行），不写死条数 ——
卡片高度随内容变（视频卡 ≈92 三行、图片卡 ≈141 两行、外部卡 ≈66 四行），写死 8 条时矮卡会剩半张被脚下
那行注压住；「展开剩下 N 个」按实际可见数算，设计稿核对以截图里的**整行**为准。

**13.1.4 图片工具也能选渠道。** 局部重绘 / 元素移除 / 扩图画板（`builtin/qwen21-turbo-*`）蒙版工作室
「执行渠道」下拉，口径与画布节点一致；默认取宿主节点 `channelId`，弹窗里改只覆盖本次提交；
提交 body 带 `channel_id`（空串 = 跟随全局）。选项表是纯函数 `channelOptions()`。自定义节点
（`/api/canvas-comfy-tasks`）与素材管理页版本对比弹窗同口径。

**13.1.5 新节点默认随机可用。** 新建生成节点按全局策略设 `channelId`，缺省 `any`，设置里可改「指定渠道」
（存 `localStorage['libtvs.canvasNewNodeChannel.v1']`，不新增后端路由）。策略只影响之后新建的节点，
不回填已有节点；老画布缺字段仍是「跟随全局」。实现在补丁层 `canvas-node-dock.js`（`MutationObserver` 盯新建卡片），
`defaultChannelOnNew()` 只对**没有** channelId 字段的节点写 `any`。

**13.1.6 外部 API 厂商也在弹层里。** 两种来源合并：新「模型接入」`GET /api/model-providers`（`pv:<provider>`）
+ 旧「外部 API 服务商」的 `protocol='external'` 投影行（按 `base` 去重）。**写进 channelId 的永远只有 ComfyUI 渠道**；
外部模型执行端由 model id 决定，`commit()` 对 ext id 直接返回。节点用的正是这家模型时 pill 必须改写厂商名。
厂商清单异步拉，`mine` 每次 `draw()` 重算（首帧拉到 null 会让网格一直说「不是这一家」）。

**13.1.7 渠道与模型双向联动。** 渠道→模型：网格里一张卡 = 一个模型（`data-extmodel`），点卡即换，
换模型只走 `__cmm.pick(id,node)`（`customModel/workflow/customParams` 的连带规则只在 `pickModel` 一份）；
兼容性复用 `__cmm.fits(model,nodeKind)`。ComfyUI 档的卡是目录里 `provider='comfy-local'` 且 `kind` 与产物
对得上的本地模板（`localRows()`，清单转调 `__cmm.catalog()`，不另拉接口、不写死型号）；
节点用着外部/浏览器模型时换回本地也是点一张本地卡（`applyLocal`：pick + 写 channelId，**不许置灰**）。
模型→渠道：参数条 pill 同时写「渠道 · 模型短名」（`ndToolShort` 取目录 `short`），菜单头仍写「执行：xxx」
（`execOf(node)`），外部模型行来源标签写厂商名，钉着 ComfyUI 渠道选外部模型不挡但悬停写明渠道不生效。

**13.1.8 应用侧下拉显示可执行状态。** 判定只有一份：`static/js/channel-health.js`（`window.ChannelHealth`
的 `of()`/`suffix()`/`paint()`），措辞与 13.1.2 同口径，**不许页面另写一套**。按需探活：
`GET /api/app-exec?model_id=…&probe=1` 才带 `health`，不带 `probe` 零探测（生成链读的就是这条）。
异步补、不挡首屏；`<select>` 的 option 上不了色，所以文字带状态 + 旁边补一颗点。

**用例**：`ChannelTests`（含 `test_random_available_mode_spans_whole_pool`、`test_listing_probe_attaches_health`）、
`ChannelUploadTargetTests`、`ChannelPopUnifiedGridTests`、`ChannelPopCardGridTests`、`VendorPolicyTests`、
`ChannelModelLinkTests`、e2e `c151` / `c246` / `c247` / `c249` / `c250` / `c267`。
### 13.2 外部 API 服务商并入渠道

渠道是**唯一的执行来源抽象**，只有 `protocol` 不同：`comfyui`（一组节点，多机并发，落 `data/channels.json` + 执行池）
与 `external`（一个外部 REST 服务商，落 `data/external_models.json` 的 `providers`）。

- **投影而非搬迁**：`channels.external_rows()` 把 `external_api.providers()` 投影成渠道行并入同一列表。
- **写回严格单向**：`_write()` 只落盘 ComfyUI 渠道，**绝不**把投影行反写进 `channels.json`（否则下次 `load()` 会把它们当 ComfyUI 渠道）。
- CRUD 分流：`create(protocol=external)` → `external_api.register()`；`delete` 在渠道下还有模型时**拒绝**（模型引用 provider id，会成孤儿）；外部渠道不支持单独停用。
- 应用侧：外部模型应用 `targets_of()` 返 `kind=external / fixed=true / targets=[]`，`save_channel()` 拒绝，`expand()` 遇外部渠道回落本机
  （否则把全局默认设成外部渠道会把 ComfyUI 应用一起带崩）。`test` 对外部 API 只验根地址可达（401/403/404 都算通）。
- 用例：`ExternalChannelTests`、`c153_external_provider_is_channel`。

### 13.3 渠道配置收敛成「粘地址就能用」

名称可留空（`channels.create()` 用第一个节点地址命名）；Token 可直接粘（`app/node_secrets.py` 写 `<运行数据>/node_secrets/<pid>__<endpoint>.key`，
0600，端点只记 `token_file`，**`token_env` 仍优先**，任何接口不回显明文）；表单只有「名称(可空) + 地址行(+Token)」，
多机就「＋ 再加一台」；保存前自动跑连通性检查，连不上只提示、按钮变「仍然保存」。
用例：`test_node_token_and_auto_name`、`test_edit_channel_keeps_advanced`、`c155`。

### 13.4 厂商平台层：三张表 + 协议 v2

| 文件 | 职责 | 关键约束 |
| --- | --- | --- |
| `app/secrets_store.py` | `ref → data/secrets/<ref>.key`（0600） | ref 白名单，含 `/` 或 `..` 直接拒；环境变量优先 |
| `app/provider_store.py` | providers / models 两表 + 目录结果 | 模型 id 强制 `<provider>/<name>`；删连接前必须先删模型 |
| `app/model_protocol.py` | 协议 v2 声明 / 校验 / 执行（submit+response+poll，可选 upload+download+price） | 同源、禁头、禁密钥占位、缺变量整字段省略、提交不重试 |
| `app/provider_policies.py` | 接线策略表（纯数据） | `on_failure` 永不许是「当作成功」；带 `# hardcode-audit: data-layer` |
| `app/http_guard.py` | 八条防坑纯函数 | 200+错误体、三重脱敏、重定向白名单、余额 0 语义 |
| `app/param_std.py` | 插件参数 → 标准面（`param_standard.json`）的桥 | 命中 facet 只许收窄、私有必须带中文 label、派生/素材/提示词不许当旋钮；改名只走 `align()`（键名与引用成对） |
| `scripts/param_migrate.py` | 存量 `providers.json` 的上游字段名 → 标准名 | 先备份、空引用的行跳过；`--apply` 才写 |

- 门面挂 **`/api/model-providers`**、**`/api/model-protocol`**。**不能挂 `/api/providers`**（那路径已被画布占用，R4）。
- 助手侧凭据分离（`app/agent_store.py`）：`_write_unlocked()` 是**唯一闸门**（写盘前把 `_key` 搬进 `data/secrets/agent_*.key`）；
  `hint_of` 对短于 8 位的 Key **一位都不显示**。
- 三个真踩过的坑：读时无条件赋值会抹掉 Key（老数据只有明文、没有 `key_ref`，必须先判 ref）；
  `_walk` **必须有数组分支**（少了它表现是「任务成功却说产物地址为空」）；混合模板 `"{{w}}x{{h}}"` 在 h 缺失时拼出 `"1024x"`
  —— 规则是**任一占位取不到值就整个字段省略**。
- **两段可选端点 `upload` / `download`**：MiniMax / Seedance / Wan 系中转站「提交→轮询→内容另下载」，成片不在响应 JSON 里；
  参考图还要换上游公网链接。`upload` 声明 `path/field/url`，三类素材共用这一个端点（只传图会让「带参考音频的视频模型」发出本机路径）；
  `download` 声明含 `{{task_id}}` 的 `path`，**带鉴权头直接下**、不走 `external_api.download`（那个不带 Key）；
  两段都受同源与禁密钥占位约束。数组占位（`"image_urls": "{{refs.images}}"`）必须落成 **JSON 数组**，空数组整段省略。
- **一家可以有几种形状，草稿选择进数据**：取用顺序 `models[].protocol` → 连接 `protocols[<能力>]` →
  同族 `protocols["*"]` → 策略默认（`_preset_for`），**不许按厂商名写 if**。
  `"*"` **只兜图像/视频**（`STAR_FAMILY`）：文本走 `messages`、音频走音频帧，与「提交任务→轮询」不同族，
  借过去就是把 `/chat/completions` 的型号发到 `/contents/generations`（2026-12-09 火山方舟 39 条文本型号
  被套成 Seedance，点哪个都 404）。`seconds` 是字符串的接口必须把参数声明成 `text`（`number` 会发数字 5，严格上游直接 400）。
- **探测端点不许写死 `/models`**：唯一判定是 `provider_policies.probe_path()`（连接 `probe_path` → 策略 GET → `/models`）。
  坑：某家中转站 `/models` 是官网首页（200 HTML），写死它会让「验证连接」显示成功却根本没验到 Key。
- **报价块 `price` 是可选数据，不是分支**（2026-12-08 加）：`price: {method, path, pathMode, headers, body?, response?}`，
  语义是「拿**同一份**提交体问一次价」，只允许声明**免费**端点（不建任务、不预扣）。
  - 默认：请求体复用 `build()` 渲染的提交体，响应按 `DEFAULT_PRICE_MAP`（`amount/currency/estimate_available/range/confidence/basis`）解析，
    别的形状在数据里覆盖 `price.response`；
  - **成交与报价字段形状不同的**（提交把 `seconds` 放顶层、报价要 `metadata.seconds`）在 `price.body` 单独写一份模板，
    不许在代码里按路径猜；
  - 路径**不保证**是「提交路径 + `/estimate`」：某家的 `/v1/videos` 报价在 `/v1/video/generations/estimate`，所以路径逐型号写进数据；
  - 没声明 `price` 的型号零改动：`/api/gen/estimate` 仍只跑离线规则，`available:false` 时按原因说「厂商未提供预估」。
- **预估可以联网，但只准问价**（同次改动）：`/api/gen/estimate` 对声明了 `price` 的型号真发一次报价请求（同步路由走线程池，R7），
  型号级缓存 20 秒（上游限额 120 次/分钟）；拿不到金额就返回 `text="完成后结算"`，**不许用 0 冒充免费**。前端防抖 600ms。
- **`usage` 必须带币种**：上游 `usage` 是 `{amount, currency}`（币种可能写 `CNY` 也可能写 `¥`），
  `_usage()` 只抽 amount 的后果是界面写「本次消耗 1.208706」——用户得猜是元还是积分。`http_guard.currency_code()` 是唯一收敛点。
- `/api/provider-wizard/{test,catalog}` 是两个入口共用的一条只读探测（模型接入向导 + 设置 → AI 助手的「拉取模型」），
  两处都不落盘、失败不回显响应体；助手栏多带可选 `agent_id`，`_with_saved_agent()` 只在本次请求里补明文 Key（不回传不写盘）。
- **结构化数组用 `$each` 展开，不是把素材拍平**（2026-12-09 加）：有的厂商提交体是对象数组（参考图要写成
  `{"type":"image_url","image_url":{"url":…},"role":"first_frame"}`），`{{refs.images}}` 只能落成字符串数组，
  形状对不上就是 400。写在数组元素里：`{"$each":"refs.images","$limit":1,"$as":{…"url":"{{item}}"…}}`；
  源素材为空时该元素整体消失，一份模板同时覆盖文生与图生（火山方舟 Seedance 就是这种形状）。
  `$` 开头的键不发给厂商；`$each` 出现在对象值里、`$limit` 不是正整数，保存时就红（`_check_each`）。
- **参数按声明归一类型**：`int` / `number` / `bool` 在执行前把值转成数字与布尔。下拉框与输入框回来的一定是
  字符串，JSON Schema 严格的接口收到 `"5"` / `"true"` 直接 400，报错还只指字段名。`text` 声明一律不转——
  「时长必须是字符串」的厂商走 text，这是同一条口径，别按厂商名写分支。
- **发给厂商的是上游型号名，不是本地 id**：本地 id 恒为 `<provider>/<名字>`，直接发上游只会回「模型不存在」。
  `gen_api._upstream_model()` 取目录里的 `model` / `name`，都没有才拆第一个斜杠（名字自带斜杠的厂商不能按
  最后一段取）；`tasks_provider` 的 `ctx.params.model` 同一份口径。`starter_contract()` 会把 `{{params.model}}`
  烤成字面量，向导建的型号不依赖这条——从目录直接提交或重跑进执行器的那条才依赖。
- **404 不等于「地址或模型名不对」**：账号没开通某个模型时上游常回 404，正文才是真相
  （`has not activated the model … Please activate the model service`）。`http_guard.NOT_ACTIVATED_RX`
  先认正文字样再定提示，命中就写「这个账号还没开通该模型：到该渠道控制台的开通管理里开通」（403 同用）。
  照状态码猜会把人赶去改地址和型号，越改越远；正文与 request id 一律原样带出来，便于报工单。
  注意 `GET /models` 列的是**平台目录**（`status: Published/Retiring`），不是本账号的开通状态——
  探测通过不代表能生成，两者不可互推。
- 用例：`tests/test_provider_platform.py`。

### 13.5 应用库标识：来源标厂商、计费分色

来源收成一个维度 `vendor`（机器键）+ `vendor_label`（显示名，别名表 `gen_catalog.VENDOR_LABELS`，未命中就原样显示 id）；
「内置 / 已转内置」是**状态**不是来源。计费独立成徽标、一位一义：绿=免费、琥珀=需积分、紫=默认、蓝=内置、红=需配置/停用。
`/api/apps` 下发 `vendors` 汇总，前端不自己推计数。**画布选模型菜单标的不是厂商**，是「跑在哪」（本机/云端/外部 API，见 §14）。
用例：`c91` / `c92` / `c95` / `c168`。

### 13.6 厂商预设：地址与认证进内置配置

同一家的地址 / 认证 / 头前缀 / 策略 / 覆盖领域永远是同一份值 → 收进 `workflows/_spec/vendors.json`
（`app/vendor_catalog.py` 归一并校验，坏条目跳过并在 `errors` 点名），服务端按 mtime 重读：**加一家 = 加一条，存盘即生效**。
字段：`id / label / abbr / tone / desc / policy_id / domains / auth`、`sites[]`、`console`、`signup`、`docs`、`note`、`models[]`。

- `console` 就是「前往厂商控制台」那一条，**推广参数直接拼在它上面**（`?ref=` / `?aff=`，A2A Fans 与 ToAPIs 都是这样）——
  别再为一条邀请链接新增字段：新用户点第一个链接就该带上归属。
- `signup` 是另开的「邀请码注册」，只有在**注册页与 Key 页分开**、两边都值得给的时候才用；填了会多出一条链接。

三条红线（测试盯着）：① **预设 ≠ 已验证**（落盘只写 `static_unverified` + warning，只有 commit 时真问过厂商才写 `remote`）；
② **验证不扣费**（只打 `GET /models`，失败补一次 `GET /`，**永不发 `/chat/completions`**）；
③ **配置是厂商信息的唯一来源**（`provider-wizard.js` 里不许出现任何厂商域名或邀请链接，`c240` 扫）。
接线四处：`include_router`、`provider-wizard.css` 存在、`model-providers.html` 引脚本、「＋ 新建连接」指向向导。**写完一个向导，先点一遍。**

### 13.6.1 厂商与协议随插件包带上来

加一家厂商不该发一个版本：`manifest.json` 多两段 `vendor_preset`（形状同 vendors.json 的一条）与
`contracts`（命名接口契约）。**这两个名字不能改**（`manifest.vendor` 早就是「包作者来源」，会被覆盖成对象）。

四条规矩：① **清单只有一处**——厂商只在 `vendor_catalog.doc()` 合并、协议只在 `model_protocol.library()` 合并，
同名时插件覆盖内置、卸载后内置自动回来（`channel_plugins._declarations_changed()` 一次清三个缓存）；
② **校验一条都不放宽**（走同一套 `clean_vendor` / `validate`，契约用预设第一个站点当 base，`pathMode=origin` 写去别家当场红）；
③ **参数跟着协议走**（`params_of()` 一处取）；④ **只带声明的包不需要「检查连接」**（拿本机 ComfyUI 地址去测别家中转站必然失败）。
导出（`app/provider_export.py`）是另一半：`package()` 前跑 `validate_manifest`，**导出的包必须能被自家安装入口原样装回去**；
包里只留「怎么鉴权」，**Key 一个字都不带**（连环境变量名都不带）。

**型号条目的参数是「契约声明 + 型号覆盖」两层**：`vendor_catalog.plugin_models()` 把契约 `params` 并进模型条目，
型号里只写差异（如某型号只到 720p 就覆盖 `tier.options`）。只发型号那一层的话，装了插件、画布上却一个旋钮都没有。

**插件声明不新增应用**（2026-12-10 用户口径「我没有添加的服务商就不要自己显示了」）：`gen_catalog.models()`
先把 `plugin_models()` 按「已登记型号的 id」过滤，只补门面与参数，不往应用库新增卡。插件是**接入定义**，
「我有哪些应用」由用户在模型接入里勾型号决定（勾一次 = 写一条 `providers.json`）。装个包就白得二十个应用，
用户会以为是自己加的——那天 ToAPIs 20 条就是这么冒出来的。反过来，采纳后的条目与插件启停无关：
停用 / 卸载插件不该把用户自己登记过的型号下线（协议与参数在采纳时就落盘了）。
用例：`test_vendor_plugin_integration`（未采纳 0 条 → 采纳 1 条出现 → 停用插件仍在）。

**参数必须长成标准面**（`app/param_std.py`）：装包时用 `apply()` 一次性校验，运行期只在两处兜底（见下）。
协议 v2 的参数直接进请求体模板，
没有工作流那层换算，插件照上游文档抄字段名，同一个旋钮就长出三种样子（`seconds` / `resolution` 档位词 / 「画幅」）。
规则四条：

- **命中标准面**（`param_standard.json` 的 facet：画面比例 / 分辨率 / 时长 / 条数 / 随机种子）：中文名、控件类型、
  档位选项全由标准面提供，插件只能**收窄**（少几档、上下界更紧），不能改名改义；档位必须是标准里的那几个
  （自造 `4k` 直接红）。型号层的中文名与档位表从它所用契约继承，型号只写差异。
- **比例用 `aspect_ratio`、时长用 `duration`**：前一个是画布认的标准变量（能摆成比例格子，不是普通下拉），
  后一个是标准面 facet。`ratio` / `seconds` / `n` / `batch_size` / `duration_seconds` 都在 `param_std.LEGACY` 里，
  **新包写了装不进来**；已装的包与已登记的连接读时容忍（否则升级一次就「配置损坏」），写盘与迁移时**成对改**
  （键名与 `{{params.X}}` 一起改，见下条）——单改键名会让引用静默变空。
- **私有开关必须有中文 `label`**（`watermark` / `generate_audio` / `sequential` 这类厂商独有的）：裸英文键就是
  「没标准化」的来源，缺 label 装不上。
- **派生与素材不是旋钮**：`size` 由「比例 × 档位」算出来、`first_frame` / `ref_images` 走节点连线与 `refs`、
  `prompt` 走节点提示词框——声明了就红，别在参数区再摆一套入口。

面板顺序也按标准面排（比例 → 档位 → 时长 → 种子 → 私有开关），不按包作者的书写顺序。用例：`ParamStandardTests`。

**登记是第二个汇口**：界面手填、向导、目录采纳、插件安装四条路都往 `providers.json` 写 `params`，只卡装包那一条不够
（2026-12-09 目录采纳补出来的参数中文名就是键名，面板上直接是 `ratio` / `tier`）。`provider_store.upsert_model()`
写盘前跑 `param_std.normalize()`：命中 facet 的补中文名与档位、把写成 `text` 的比例/档位还原成枚举；
**认不出的私有参数原样保留**——不能因为不标准就把用户的型号改坏，也不能把 `prompt` 剔掉（对话/音频靠它拿正文）。
`duration` 的 `text` 不还原成 `int`：「时长要字符串」是有厂商真需要的。

**改名必须成对**（12-10 用户：「插件也要定义标准化…存量 zzai 和其他厂商插件都有遵循」）：`params.ratio` 与请求体里的
`{{params.ratio}}` 是一对，只改控件键等于让那个字段在渲染时取不到值、整段被省略（界面上填了比例，发出去的请求里没有
——上游报错还只指向别的字段）。所以改名只有一个入口 `param_std.align(params, protocol)`，它同时改键名与引用、
**字典键（上游字段）一个字不动**（`"seconds": "{{params.duration}}"` 合法），标准名已存在时跳过不覆盖。
三个调用点：① 写盘（`provider_store._row` 末尾）——四条写入口都汇到这里；② 存量迁移 `scripts/param_migrate.py`
（`--apply` 先备份；改完仍有空引用的行**跳过不改**，让用户回接入页重存）；③ 执行期兜底
`param_std.alias_values()`（`model_protocol.build` 渲染前给参数值补一份同义键，兜「模板与声明来自不同年份快照」）。
`param_audit.py` 的 H 类专门盯这件事（存量 51 条 `ratio`/`seconds`/`n` 已在 12-10 迁完，现在 H=0）；
本地模板与豆包渠道的 `duration_seconds` / `batch_size` **不算 H**——那是工作流变量与渠道契约自己的字段名，
改名会打断模板绑定，面板按别名归段即可。

**采纳要带厂商声明**（2026-12-10 用户：「有些图片模型，怎么参数都不规范」）：目录采纳那条路只写
`starter_contract()` 的通用声明（`resolution: {type:"text", hint:"如 1k / 2k"}`、`output_format: text`），
应用页就是一个空输入框 + 占位符「按模板默认」，用户不知道能填什么、填错就 400。两条修法：

- `routes_provider.py` 采纳时把 `presets[型号].params` 合并进 starter（与 `capabilities.ops` 同一条口径，
  插件按文档核对过的档位表不再丢）。存量数据用 `scripts/param_repair.py --apply` 补（只补 text→select，
  已是 select 的**一律不动**——复验删过假档的以数据为准）。
- 白名单键仍是 `text` 的（目录采纳 + hint 写了值）：`param_std.suggest_values()` 从 hint 抠 token
  （`480p/768p/1440p`、`1k/2k`、`jpeg/png`、`16:9`）→ `gen_api._attach_param_suggest()` 挂 `decl.suggest`
  → 应用页「下拉 + 自定义…」（`data-param-pick` / `data-param-free`，提交以停在哪个为准），
  画布 `cpTextHtml` 用 `datalist`（不锁死：H3 的 1440p 这类 hint 没列全的档仍可手填）。
  **`duration`/`seconds` 不参与**（`TYPE_LOCK` 放行字符串时长），本地模板也不挂（走契约像素档）。

审计脚本 `scripts/param_audit.py`（A 白名单写成自由文本 / B select 空档 / C 插件声明过但
采纳后一个值都选不到——**档位收窄不算**，上游支持更少的档位是正常收窄 / D 模板引用了
没声明的参数 / E 声明了没引用 / F groups 与 options 不同源 / G 能力错配——判据来自
`param_standard.json.scenes`，与参数面板同源 / H 还在用上游字段名——迁移见
`scripts/param_migrate.py`）。
`ParamSuggestTests` 里有一条全量门禁：启用的 image/video 型号，白名单键要么有 options/groups、
要么能抽出 suggest，否则测试红。存量 G 类（ark 的 embedding/3D/seed-audio 被按视频模板
批量登记）已用 `scripts/param_realign.py --apply` 裁掉（12-10：参数删了请求体引用也一起删，
备份在 `data/_backup-providers-20261210-150350.json`）；审计现在 0 项。**端点对不对不归
这条脚本管**——方舟 3D 也走 `/contents/generations/tasks`，改端点要看厂商文档。

**豆包的 `resolution`（自动/720p/1080p）是清晰度档**（`param_panel._resolution_role`）：
这个键的语义只有「尺寸入口 / 清晰度档」两种，档位写法各家不一（`1k` / `480p` / 中文
「自动」），列白名单列不完——所以判据是「选项像像素表就是尺寸，否则一律是清晰度档」，
不再返回空。2026-12-10 修后豆包画质落通用段，应用页与画布同一颗「分辨率」。

**厂商预设的 `protocols` 不许写 `"*"`**：通配会把音频、3D、对话型号一并塞进视频契约，目录采纳出来的行带着
`ratio` / `generate_audio`、body 还是视频形状——四条空壳（方舟实测）。只声明真有的产物类型，其余交回策略默认。
代码侧另有一道：即便数据里写了 `"*"`，`_preset_for` 也只让它兜图像/视频（`STAR_FAMILY`），
文本/音频/3D 一律落回策略默认 —— 但**数据仍按规格写窄**，别指望防线替你表达意图。
仓库自带的示例插件：`data/plugins/official.vendor-ark`（火山方舟，三份契约覆盖 同步出图 / 异步出片 / 全模态参考）、
`data/plugins/official.vendor-toapis`（ToAPIs 聚合站，四份契约：异步出图 / 异步出片 / 全模态参考 / 文生音频；
**文本不立契约**——它就是 OpenAI 兼容形状，用通用连接指到 `/v1`）。

**「整段都是 `$each` 的数组，素材为空时整段省掉」**：`image_with_roles: []` / `audio_with_roles: []`
这类空数组会被严格校验的上游拒掉，而它们本来就不该出现。`render()` 只在「数组里没有任何静态元素、
`$each` 又一条素材都没取到」时返回 OMIT；带静态元素的数组（方舟 `content` 那段文本）永远保留。
用例：`test_each_only_array_is_omitted_when_empty`。

**图片的计费档位写法要区分大小写**：ToAPIs 只认 `1k/2k/4k`（小写）。标准面的 `tier` 值是 `1K/2K/4K`，
直接写 `{{params.tier}}` 会被 400 拒。生图的 `resolution` 因此声明成「虚拟尺寸」
（像素选项带 `aspect_value` + `tier`、`send: "tier"`），提交前由 `native_values()` 折成小写档位词。

**两个模型名不能合并**（2026-12-09 实测故障）：本地登记 id 是 `<provider>/<上游名>`，上游只认 `<上游名>`。
请求里因此有两个字段 —— `params.model` 存**本地 id**（执行侧靠它回查连接、Key、协议），
`params.upstream_model` 存**上游名**（只用于渲染 `{{params.model}}`）。把上游名写进 `params.model`
就等于把主键换成了别名：`provider_store.model_of()` 查不到，任何已登记型号一提交就报
「已不在「模型接入」里」。执行侧另有回找兜底（同连接里按 `name` 匹配），老任务重跑不必重存。

**插件声明 ≠ 已登记**：`vendor_models` 只进画布/应用目录（占位，标 `needs_config`），
真正执行要用户在「模型接入」勾选保存，落成 `providers.json` 的模型行。没勾就提交，
报错文案必须指向「到那一页勾选」而不是「可能被删了」。

### 13.7 模型分类只有两轴：用途 × 能力

唯一词表 `app/domains.py::USES`。用途 `uses`：`chat`（AI 助手下拉）/ `generate`（画布节点菜单）；
能力 `kinds`：`text/image/audio/video` 多选，语义随用途变（生成 = 产物；助手 = 能理解什么，产物恒为文字）。
派生字段只由这两轴算（`capability` = `kinds[0]` 留给老路径，`domains` 供助手判视觉，`ops` 是生成用途细一级）。

三条硬规则：① `uses == ["chat"]` 时 **`kinds` 强制收成 `["text"]`**（否则会在生图菜单里冒出来，破 §14）；
② 老数据没有 `kinds` 时产物**只按 `capability` 算，绝不拿 `domains` 当产物**（`domains` 含输入模态，会把视频模型放进图片节点菜单）；
③ 勾两个以上产物 → `kind=multimodal`，画布两页都能选。
两个消费方不许串：助手 `models_of` 只认 `"chat" in uses`，`/api/gen/models` 只认 `"generate" in uses`，节点互斥读 `outputs/kinds`。
界面：**接入页**（`model-providers.js`）按用途分两块、**不设「主领域」下拉**；**新建连接弹窗**（`provider-wizard.js`）
按**产物类型**分档筛（全部/文本/图片/视频/音频/多模态，`CAP_GROUPS`），**不摆「AI 助手 / 画布生成」两档**
——助手模型在设置 →「AI 助手」栏自建（读 `data/agents.json`），在弹窗里勾了也进不去，留着只会让人白勾
（2026-12-09 用户口径）；`uses` 仍由 `usesForCap()` 从 capability 推，数据侧两轴不变。用例：`ModelTaxonomyTests`、`c241`。
弹窗另有一个型号搜索框（`#pwSearch`，`state.q`），与类型档**叠加**过滤：先按产物类型、再按「型号名 + 显示名」不区分大小写匹配。
换数据源（拉取 / 手填 / 换厂商）与按 Esc 都清词；空态文案要分三种原因（没型号 / 本类型没有 / 搜不到）分别给下一步，
写同一句会让人点错按钮。搜索重建行之前必须 `syncRows()`，否则边搜边勾的结果会被旧 state 刷掉。

### 13.7.1 动作词表：模式的细一级，素材上限跟着它走

唯一词表 `app/ops.py::OPS`（前后端共用，前端不再抄一份中文名）。九条：
`image.t2i` 文生图 / `image.edit` **图生图** / `image.r2i` **参考生图** /
`video.t2v` 文生视频 / `video.i2v` 图生视频 / `video.flf2v` 首尾帧视频 / `video.r2v` 参考生视频 /
`audio.tts` 语音合成 / `text.chat` 对话。
图片三档是**互斥的语义**，不是同一个请求形状：`edit` 的 `source` 是「要改的那张原图」，
`r2i` 的 `subject` 是「新画面里主体长什么样」。少这一档的后果是多图参考只能被写成图生图，
用户摆对素材也被判「你没给原图」（2026-12-10 用户口径）。

- **插件包只认词表里的动作**：`plugin_spec._validate_vendor_models` 走 `ops.normalize`，
  `image.i2i` / `video.multi` 这种形状合法但词表没有的名字**装包时就 400**，不许静默丢掉
  （静默丢的表现是「我明明声明了参考生视频，卡片上只有文生视频」）。
- **声明过的模式决定素材上限**：`gen_catalog._fill_inputs_from_ops` 在目录出口按动作补
  `inputs[images|videos|audios].max`，让画布知道能挂几张（不补的话 `imageSlotCount` 兜底成 1，
  第二张参考图被静默吃掉）。三条口径：
  ① **只补云端**（`source_kind` 是 `external` / `cloud`）—— 本地工作流能吃几张由契约槽位说，
  凭空补会让纯文生图模板长出上传位，还会被资源层当成「它吃参考图」推成只会编辑；
  ② **只认 `capabilities.ops` 里写下来的动作**，按分类推导出来的动作是猜的，不据此规定张数；
  ③ 上限优先级 = 厂商声明（`maxImageReferences` / `maxVideoReferences` / `maxAudioReferences`）→
  必填素材角色数（同角色多动作出现按桶去重）；**可选角色不数**——按可选数会把纯文生图型号补成
  「能挂 3 张参考图」。已声明 `inputs`（画布模板 / 契约槽位）一律不动。
- **界面不许让人猜**：接入页型号行印中文模式名（`文生图 / 图生图 / 参考生图`，来源是插件时加
  ` ·按文档`）+ `参考 ≤N 张 · N 视频 · N 音频`；`OPS_SOURCE` 只有 `plugin/user/profile/contract/derived`
  五档。要改模式就在「协议 → 可调用类型」里勾（`mpTypePick`，插件按文档预填过一遍，改这里会覆盖声明，
  标记变成「已声明」）。用例：`CapabilityTests`（含「图片是三档不是两档」）、`InputsFromOpsTests`、
  `test_declared_ops_survive_the_reference_limit`。
- **上限要能被前端读到，别让画布自己数槽位**：`resource_spec.tools_for` 每行回
  `max_refs: {images, videos, audios}`（0 = 不限，来源只有目录 `inputs.max` 一份）。
  多选建「图片编辑」节点时按「这次要挂几张」挑工具：吃得下的优先、目录默认项兜底
  （`canvas-asset-bridge.js::bridgeDefaults(want)`，调用方先 `await __ab.ensureToolCaps()`）；
  真挂超了当场 toast 说清。以前默认挑目录里第一个编辑工具 —— 它是单图模板，多选两张也建出
  单图节点，第二张要到提交才被 `too_many_refs` 拦（2026-12-09 用户：「选了两个图，怎么是单图编辑」）。
  用例：`test_tools_report_reference_caps`。

### 13.7.2 统一参数封装层：同一个旋钮只有一个名字、一个位置

第三方型号是照各家文档抄字段名登记的，同一个旋钮在几个包里就是几种写法：
`zzai` 写 `resolution`（清晰度，自由文本）+ `ratio` + `seconds`；`ark` 写
`aspect_ratio` + `tier` + `duration` + `seed`；本地模板写 `resolution`（像素表）或
`width`/`height`。结果是 `ratio` 不在 `aspect_ratio` 的判定里、`seconds` 不在
`duration` 的判定里 —— 同一个「比例」在应用页落进通用参数、在画布落进自定义参数。
唯一实现 `app/param_panel.py`（schema `param-panel/v1`），出口是目录每条的
`param_panel`（`gen_catalog.enrich` 里算一次）。

- **它只决定「摆哪些 / 叫什么 / 排哪 / 归哪段」**，不改提交的键、不改线上类型：
  `fields[].name` 就是上游那个键（`seconds` 还是 `seconds`），面板只补上标准名。
  档位 / 默认值 / 上下界**仍留在 `params`**，面板一份都不抄 —— 抄一遍会让
  `/api/gen/models` 从 287KB 涨到 508KB，而两个前端渲染控件时本来就拿着 `params`。
- **归名是数据**：`param_standard.json.aliases`（`aspect_ratio`→`ratio`、
  `seconds`/`duration_seconds`→`duration`、`n`/`batch_size`→`count`）。`resolution`
  按声明形状分派：选项带 `aspect_value`/`pixels`/`tier` 或值是 `1024x1024` → 尺寸入口
  （`role=size`，画布有专门那张「比例 × 清晰度」卡）；`480p/1k` 或自由文本 → 清晰度档。
  判错的代价很实：当成尺寸入口会摆出 24 个像素格子，当成档位卡整块消失。
- **分场景是数据**：`param_standard.json.scenes`（动作 → 该屏该有的标准字段）。语音合成
  长出「画面比例/清晰度」是视频模板抄过来的能力错配，**不丢**：落自定义段 + 一句
  `note`「当前场景用不到，上游可能忽略」。
- **两段固定**：命中场景标准面的进 `通用参数`，`output_format`/`watermark`/`sequential`/
  `generate_audio` 这类进 `自定义参数`；顺序按标准面（比例 → 清晰度 → 尺寸 → 时长 →
  数量 → 种子），不按包作者的书写顺序。`param_count`（「可调 N 项」）也由面板出，
  与摆出来的控件数同源。
- **前端只渲染**：`model-app.js::paramRank`、`canvas-model-menu.js::isStandardParam`/
  `orderByPanel`/`panelGroupsOf` 读面板；面板没表态的老模板参数（`megapixels` /
  `steps` / `cfg`）落回本地白名单，仍算通用 —— 接了这一层不许把本地模板熟悉的
  参数挤进自定义。`pills` / `owned` 也一并给出（哪几颗胶囊、哪些名字已被胶囊接管），
  但 2026-12-10 这一版只用于参数区，胶囊判定仍走原路径，别顺手改。

用例：`ParamPanelTests`（归名同槽、场景过滤、`resolution` 形状分派、胶囊接管、
目录 `param_count` 与面板同源、两个前端都接了面板）。

### 13.7.3 素材角色：模型会什么 vs 这一次做什么

「图片编辑还是文生图能区分吗」分两层答，别混：

- **模型会什么** → `ops`（`image.t2i` / `image.edit` / `image.r2i`，一个型号可以有多条）。
  49 条图片型号里 19 条纯文生、11 条纯编辑、17 条两栖。徽章与能力卡都读它，
  **不按模型名里的 `-i2i` 猜**；文案用词表中文明（文生图 / 图生图 / 参考生图），
  「参考图编辑」这类自造词等于又造了第三种说法。
- **这一次做什么** → `ops` + 此刻放了几张图。两栖型号没放图就是文生图，放图才转编辑，
  没有显式开关，界面必须把这句说出来（顶部 `#modelRunMode`「当前：…」）。

数据只有一份：目录每条的 `role_specs`（`capability.role_specs`，`gen_catalog.enrich` 挂），
形状 `{role: {label, accept, required_by}}`，**只给必填角色**（`required_by` 非空）——
可选角色全量塞回去会让 `/api/gen/models` 多 30KB，而界面只关心「哪个槽必填」。

- 与 `capabilities.roles` **不是一回事**：那个字段在既有条目里是「角色 → 槽名列表」
  （`tool_links` 按它找具体槽），本字段是「角色 → 规格」。混用会让 tool_links 把 dict
  当槽名列表读。
- 界面规则（`model-app.js`）：模型**没有** `image.t2i` 退路时，图片第一槽叫
  「待编辑原图 / 参考主体」并标必填；两栖型号第一槽仍叫「参考图」，**放图后**标题
  与顶部「当前：」一起变（`relabelSlotHead` / `paintRunMode`），只改文字不重渲染
  （重渲染会丢已传预览）。显式写了 `inputs.*.label` 的条目优先用作者的名字。
- 词表外的声明（`image.i2i`）不进必填、不进徽章：判断一律读**生效** `ops`（顶层），
  不是 `capabilities.ops`（那里可能留着被 normalize 丢掉的写法）。
- 参数区三档相同（`param_standard.json.scenes` 里 t2i/edit/r2i 的 facets 一样），
  这不是漏接——差别在素材角色，不在旋钮。

**尚未接**：提交前 `capability.check`（动作是否支持、必填角色有没有、超没超上限）
已实现但零调用点；画布侧还没有模式标记与显式切档。做这两件事之前先把 role 与
提交桶键（`refs.images`）的映射定下来，否则 check 会把正常编辑请求判成缺 source。

用例：`RoleSpecTests`（纯编辑必填 source、两栖 source/subject 各归各动作、
纯文生图无必填角色、词表外动作不产生槽、`role_specs` 只含必填角色、前端接了
`role_specs` 与「当前模式」）。

### 13.8 浏览器渠道：豆包跑在用户自己的浏览器里

第五种执行来源 `source_kind = "browser"`（CDP 驱动，`app/doubao/`）。**别并进 `external`**——那套口径承诺「应用库认领 + 可删登记 + 密钥预检」，
三条对浏览器渠道全不成立。分层：`catalog.py`（参数目录）/ `profiles.py`（一账号一用户目录）/ `cdp.py`（标准库 CDP）/
`browser.py`（起停与两套后端分派）/ `dom.py` `skill.py` `page.py`（页面操作）/ `runtime.py` `store.py` `routes.py`（连接态与台账）/ `quota.py`。

四条硬约束：① **不做「先点一下试试」**（每个参数点完读回网页真实状态再往下走）；
② **不重复发送**（发送前后把「已发送 / 对话地址」写进 `data/doubao/jobs.json`，重试先等那条对话）；
③ **验证码只等不点**；④ **只接受本机操作**（`routes._local()` 判回环 + 同源，跨站 403）。

几个必踩的坑：
- **多账号 = 多个 `--user-data-dir`**，不接第三方多开器。同目录二次启动会被 Chrome 吃掉且**不写新端口** → 启动前先看端口活不活；
  异常退出留 `Singleton*` → **端口不活才清锁**；关闭必须走 CDP `Browser.close`（`taskkill` 不释放 profile）。
- **两套后端并存**：`TINGYIN_DOUBAO_BACKEND=webview` 才走 Rust 宿主，默认 Chrome；**profile 不通用**（换后端要重新扫码）；
  分派只写在 `browser.py` 各函数入口，**网页版助手（`app/webchat/host.py`）走同一条分派**。重起宿主前必须按台账 pid 验名字、收掉旧进程。
- **后台标签要「停放到窗口外」而不是隐藏**（`set_visible(false)` 后 rAF 直接 0 帧，点能落但页面逻辑不动 = 出图假死）。
- **浮层判定别只看 class**（豆包侧栏常驻「下载电脑版」，容器 class 恰含 dialog）；判据用 `role=dialog / aria-modal` 或「fixed 且够大」。
- **点击前必须确认页面前台可见**：`visibilityState=hidden` 时 Chrome **直接丢弃** `Input.dispatchMouseEvent`（不报错、像网页改版）；
  `Page.ensure_visible()` 每次输入前修（bringToFront → 仍最小化就 `setWindowBounds(normal)` → 还 hidden 报现场）。
- **参数档位以网页面板为准**，声明式模型（`writes` 空）由 `__cmm.decl()` 铺卡；校验落「发送区胶囊」，`validate` 先展开 `params.values`。
- **参考图不是产物**：按「挂在哪」过滤（用户消息、编辑面板里的排除），发送前记基线（`mark_baseline`）。
- **运行态标记只有一份**：`_state.busy` 全局，并发时先结束的会清掉 `finally` → 写阶段走 `_phase()`（没了就重建），收尾走 `_clear_busy(task_id)`。
- **额度：网页不给数字就别编数字**。`quota.py` 只做三件事：真发任务 `used+1`；回复出现「用完/达上限」标冷却（读原文「明日 08:00」，读不到落次日零点）；
  主动检查只回 `exhaust / ok / error`。界面只写「今日已用 N 次」，**不写「还剩 N 次」**；`classify()` **必须耗尽优先**。
- **额度用尽 = 换号信号，不是任务失败**：`QuotaExhausted` 从 `_wait_result` 抛出 → 标冷却 + 换号重跑（上限 3），换号不接回原对话；
  候选按 `used` 升序 + 最久没接活排，**不按账号顺序**；全冷却时提交前就报错给恢复时间。
- **默认位**：`catalog.VIDEO_MODELS` 的插入顺序就是「不指定模型用哪个」（免费档 Fast 排第一，订阅档写「需订阅」）。
  `canvas-exec-source.js` **必须被 h3.html 引用**且排在 `settings-modal.js` 之前（它包 fetch 补 `channel_id`，得是最外层）。
- 设置里「一栏一事」：左栏单列「本机浏览器」（2026-12-09 与画布执行厂商同名，原叫「豆包账号」；iframe 载
  `/doubao?embed=1`，不写第二份界面）；点「管理账号」发 postMessage 切栏，**不许把设置关掉**。
- 用例：`tests/test_doubao.py`（含「免费档必须排第一」「画布必须装载执行源」两条防回归）；真机 `scripts/doubao_probe.py`、`doubao_picker_check.py`。

### 13.9 网页版助手：用已登录的网页账号当模型

宿主站点无关，落 `app/webchat/`（站点表 + 账号 + 宿主封装 + 对话驱动）+ `app/agent_providers/deepseek_web.py`
（驱动站点无关，`<站点>-web` 全走它）。**不并进 `app/doubao/`**（那是「网页出图/出片」，混进来会污染模型目录与任务分配）。

- **分派只有一份**（`app/doubao/browser.py`，见 13.8）：网页形态一账号一个真 Chrome 窗口，目录 `data/webchat/<site>/chrome/<site>-<账号id>`；
  `app/webchat/host.py` 只做薄封装，**不许直接调 `webview.launch`**（宿主窗口在另一个进程、会被产品界面挡在后面，用户只看到白板）。
- **站点表现在三家**（`sites.py`）：`deepseek` / `doubao` / `glm`。站点行声明 `stream.kind`：`patch`（抄页面自己的 SSE）/
  `dom`（按块读渲染结果，代码块由 `dom_text.py` 补回围栏）。`dom` 收尾 =「生成中」判据消失 + `budget.dom_settle` 静默，
  且**只认发送后新出现的答案容器**（`count > base`）。**没登录的判据也进站点表**（`probe` 返回 0），不看 URL 里的 `sign_in`。加站点仍然只加一条数据。
- **`patch` 必须取原始流**：网页把 Markdown 渲染成 DOM 会吃掉 ``` 围栏，而工具调用正是走 ```agent-tool 围栏 → 只读纯文本等于静默吞掉工具块。
- **必须同时包 XHR，只包 fetch 等于没抓**（DeepSeek 走 axios → `XMLHttpRequest`；只包 fetch 的表现是 `FIRST_BYTE_TIMEOUT`，像风控）。
  XHR 流式 `readyState=3` 就逐步可读，`responseText` 是**累积全文**，必须按上次偏移切增量。
- **事件四种形态都要认**：全量快照 / **省略路径**（`{"v":"Se"}` 追加到最后一个片段，主流走这条）/ 常规补丁 / **批量补丁**（子路径相对父路径，逐条展开）。
- 排障：`TINGYIN_WEBCHAT_DEBUG=1` 落 `logs/webchat-<site>-last.json`，**失败也落盘**。
- **`run.py --kill` 只对 webview 后端有副作用**（会把宿主一起带走）；chrome 后端窗口是独立进程，重启不受影响。
- **默认一次提问 = 一次新对话**；**输入预算来自站点表**（`sites.WEBCHAT_BUDGET`），不是 `agent_context`（后者按官方窗口算，灌进网页只会变慢、更容易弹验证）。
- **会话复用默认开**（`budget.session_reuse`，可在助手表单关掉）：首轮发整份，之后只发新提问；画布变了补一条「以此为准」。
- **探测拿不准就返回 -1，别猜「已登录」**（判据：登录页/按钮 → 0；没输入框或未 complete → -1；其余才是 1）。
- **网页通道没有 tools 参数**：provider 必须补一句「本轮没有 tools，只能输出 ```agent-tool 围栏」，否则模型折中成 ```json。
- 真实输出格式是 `<tool_call>名<tool_sep>{json}</tool_call>`，**且经常不写闭合标签**；`agent_protocol._TAG_RE` 逐段兜底，前端 `parseToolCalls` 同口径。
- **网页通道的使用边界**：画布助手不允许选 web 模型（网页账号按「单」计，高频自动化会把账号跑到封禁），
  提示词框的扩写/润色可以选。限制落在**前端选择**，不下沉执行层（`providers.stream` 三消费方一视同仁）。
  落点四处：画布助手面板无 web 接法且运行方式只有内置本地代理、任务台 ＋ 直达设置、设置页保留 webchat 建号入口、提示词框不过滤。
  豆包生图/生视频不在此约束内。契约 e2e `c129` 锁同一口径。
## 14. 画布选模型：一个下拉同时是渠道选择器与参数契约选择器

### 14.1 页签按节点产物收窄；跨模态禁止互选

用户在画布上只关心三件事：**我要什么能力、怎么收费、能不能跑通** —— 不关心底下是 ComfyUI 节点
还是外部 API。所以下拉不是一张平铺模型清单，选定模型后参数栏也必须跟着换。

- 模态页签：`全部 / 视频生成 / 图片生成 / 音频生成 / 多模态`，打开时默认落在当前节点的产物类型上。
  **先按节点产物收窄**：`paintMenuBody()` 里先过
  `fitsKind(model, kindOf(node))`，再交给 `renderTabs()` 计数；「全部」是兼容子集的全集，
  不是全目录。
- **跨模态硬收窄**：视频节点没有「图片生成」页签，
  图片节点同理；异类模型不进页签、不进搜索、不进星标，`pickModel()` 写节点前**再挡一道**。
  只留同产物与 `multimodal`（目录里真兼容多种产物的条目）。没选中生成节点（`kind` 为空）时不收窄。
- 理由：看得到就容易误以为能换。判定只有一处 `static/js/canvas-model-menu.js::fitsKind()`。

### 14.2 每行写全三件事；搜索与星标不抢选择

- 每行四件事：**渠道徽标**（本地 / 内置 / 云端 / 外部 API / 插件，颜色区分）+ **计费**
  （免费 / ≈ 0.5 积分/次）+ **状态**（`不可用 · 密钥未配` / `已停用`）+ **能吃什么素材**。
- 搜索按空格分词全部命中；星标存 `localStorage['canvasModelFav.v1']`（只存 id），命中进「常用」
  分组置顶。星标是独立按钮 —— 点它不许把模型选掉。

### 14.3 按当前输入推荐：靠槽位声明，不靠名字猜

- `upstreamMedia(node)` 拿节点已连的图 / 视频 / 音频，`fitScore()` 给「能吃掉这些素材」的模型
  +2、吃不掉的 -1，前者进「按当前输入推荐」并打「适配」角标。
- **不靠名字猜 t2v / i2v** —— 目录里没这个字段。`needsRefOf()` 读目录现成的
  `capabilities.ops`（`*.t2i` / `*.t2v` = 能空手生成；`*.edit` / `i2v` / `flf2v` / `r2v` =
  必须带素材；ops 缺失才退回按 `inputs` 猜）。
- **只看 `inputs` 会出错**：KREA2 人物资产流声明 5 张参考槽但 ops 仍是 `image.t2i`，
  属于「可带图」，不是「必须带图」。
- 没连任何素材时：t2i / t2v +2 进推荐组打「适配」，必须带素材的收进默认收起的「需要参考图」
  分组（`data-cmm-fold`），点标题展开照常可选；搜索命中、当前节点正用着的模型强制展开，
  不许「选了却看不见」。连上素材后恢复原打分、不再折叠。

### 14.4 换模型保留兼容参数；底栏该让位就让位

- 参数区从 `model.params` 生成，`carryParams` + `valueFits` 负责**换模型保留兼容值**：同名、
  同类型、新模型值域装得下才带过去（16:9 / 5s 在同契约视频模型之间不用重设；1-15 变 20-30 就丢）。
- 底栏（`syncBar`）：绑定模型后基线 `#modelPill`（MiniMax H3）隐藏、模型胶囊顶上；模型自己声明了
  `duration* / aspect_ratio / resolution / width / height` 时基线 `#paramPill`（16:9 · 2.1MP · 5s）
  也隐藏 —— 同一个时长摆两个控件，改错的那个静默不生效。模型没声明这些时基线胶囊保留，
  否则就没地方改尺寸。
- **`.h3-pill` 自带 `display`，`hidden` 属性会被它盖掉**：补丁层必须显式
  `#modelPill[hidden], #paramPill[hidden] { display: none !important; }`。
- 后端 `gen_catalog`：`needs_config` 兜底 —— 外部模型连 provider 记录都找不到（服务商被删 /
  直接往目录塞模型）同样算「没配」，前端才敢置灰。
- 用例：`c157_model_menu_channel_and_param_memory`（含 node vm 单测：同契约全留、值域装不下就丢）。

### 14.5 节点卡片跟着「这次要画什么」走

- 画幅优先级：**节点声明的比例** > 素材真实像素。生成节点选了 3:4，卡片当场长成 249×332
  （`canvas-media-fit.js::declaredRatio`，读 `customParams.aspect_ratio` / `n.aspectRatio` /
  `segments[0].aspectRatio`，只解析 `a:b`）；`原图` / `自动` 与素材卡没有固定形状，仍按真实像素
  （编辑模型要跟底图走）。2026-12-11 用户：「如果选择了比例，这个节点也要随着变，避免生成过程还是有点问题」。
- 空占位卡也按声明比例：还没出图时就要看得出这一镜是竖的。
- 三个写入点（`ndSetImage`、`__cmm.setDecl`、`applyLocal`）都要 `__mf.rescan()` —— 只改节点字段
  不触发 DOM 变更观察，不主动请它重扫就会停在旧框，直到 8 秒兜底扫描。
- 用例：`MediaFitBackdropTests.test_declared_ratio_drives_card_box`。
- **密度两档（12-11）**：`canvas-media-fit.js` 的 `DENSITY` = 舒展 332 / 紧凑 220，**只有「最大边」
  这一个数字不同** —— 比例清单、吸附算法、零留白口径共用，切换不会让某张卡变形；音频卡与空占位的
  第二边按 `BASE` 比例派生（220×111 / 220×124），不许另抄一套尺寸。写 `SPEC.max` 只有 `applyMax()`
  一个入口；入口是顶栏缩放簇里注入的 `#btnDensity`（`.h3-zoom` append，基线 `h3.html` 不动），
  偏好存 `localStorage['tingyin.canvasDensity.v1']`，换画布/刷新都沿用。紧凑档的标题栏收口在
  `canvas-node-ux.css` 的 `#h3app.h3-density-tight` 段（字号降到 10.5，时间角标与第二个分类让位给名字）。
  用例：`MediaFitBackdropTests.test_compact_density_is_one_spec`。

## 15. 工作流契约

### 15.1 三层参数

| 层 | 谁能改 | 说明 |
| --- | --- | --- |
| `locked` | 谁都不能改 | 采样器、模型文件名、输出设置；导入时校验一致，不一致直接拒 |
| `standard` | 前端按声明渲染 | 只允许映射到 `workflows/_spec/standard_vars.json` 里的变量 |
| `custom` | 模板私有 | 必须在 `custom_params.json` 有条目或作者显式声明；`id` 以 `c_` 开头 |

`*.config.json` 是契约的落盘形式（`outputs.primary` 指输出节点）。没有 `.config.json` 的模板仍能跑，但走旧通道（节点号补丁）。
实现：`workflow_spec.py` 校验、`workflow_build.py` 生成、`workflow_probe.py` 从 ComfyUI API 反推。

### 15.1a 节点元数据只有一个来源（`app/node_meta.py` + `app/node_decl.py`）

「哪些节点类能放素材文件、文件名在哪个输入、autogrow 组能开几个槽」全是**机器声明**里的信息，
不许在代码里各抄一份。两个模块、各自只做一件事：

- `node_meta`：索引与查询（真值优先、静态表兜底、按 mtime 缓存）。
- `node_decl`：把一段声明解析成「这个类是什么」。**解析规则只住在这里**，改判据改一个文件。

- **真值**：ComfyUI 的 `/object_info`。`comfy.object_info()` 每次拿到节点表就调 `node_meta.discover()`
  （`object_info_class` 走 `notice()`），进程内只解析一次；于是第三方加载器（`VHS_LoadAudio`、
  各包自带的图片加载器）不改代码就认得。
- **兜底**：`workflows/_spec/node_meta.json`（数据文件）。离线 / 单测 / 没开执行端时读它，
  加一个类只改这个文件。
- **判据写在 `node_decl.scan_class`**，四条缺一不可：① 有文件选择控件（`image_upload` /
  `vhs_path_extensions` / 字段名像素材）；② 该输入声明的是**控件**不是插座（`["VIDEO", {}]`
  这种是插座）；③ 输出里有 IMAGE/VIDEO/AUDIO；④ **自己不吃素材**。于是 `LoadImageMask`（只出
  MASK）、`GetVideoComponents`（吃 VIDEO 吐 IMAGE）、`Image Save`（`output_path` 也是控件）都被
  排除 —— 它们不是素材来源，认错了会顺着连线把上游节点号或保存路径当成文件名。不写类名白名单。
- **不许再出现的东西**：`MEDIA_LOADERS` / `MEDIA_LOADER_FIELDS` / `MEDIA_TYPES` / `ROLE_RULES` 里的
  loader 名单、`AUTOGROW_SLOTS` 这种「只认一个节点类」的上限表（2026-12-08 审计：六份拷贝互不一致，
  autogrow 只认 `MiniMaxH3ReferenceToVideo`，换 `MiniMaxH3UnifiedToVideo` 就少一半槽位）。
- **落点吃什么也归它**：`node_meta.input_types(class, field)` 决定视频槽要不要先拆帧
  （H3 的 `ref_videos` 声明 IMAGE → 拆帧；Wan / LTX 声明 VIDEO → 直连），不再一律插
  `GetVideoComponents`。

### 15.2 放置规则

随仓库分发的只有变量目录 `workflows/_spec/*.json`；模板一律来自用户上传（`imported/*.json` + 同名 `.config.json`）。
不随仓库：`ui/`、`comfyui/`、`custom/*.source.json`、根目录实验件、`imported/`。文件名用**中性英文**（剧名/集数/角色名进画布标题）。

### 15.3 占位符化怎么落地

```bat
python scripts\placeholderize_workflows.py          :: 预览：列出映射与将改写的文件数
python scripts\placeholderize_workflows.py --apply  :: 真改写，并打印 .env 片段
```

脚本保证三件事（手工替换容易漏）：① **同一真实文件名全局一个占位符**（`.json` 与同名 `.config.json` 一起换，否则 `locked` 校验会判定模板被改过）；
② **保留原扩展名**（有的 loader 按后缀决定加载方式）；③ **输出 `SIMPLE_MODEL_MAP` 片段**。优先沿用 §4.4 三个既有名字，其余按角色编号。

### 15.4 工作流互通中心（`/workflow-exchange`）

**一个页面 × 两条方向 × 两种模式**（引导 / 专家只改显隐，`state.*` 都留着，切换不重新请求、不清空表单）——
别做成两个页面，这是双模式成立的前提。

| 端点 | 作用 |
| --- | --- |
| `GET /sources` | 三类导出来源（模型目录 / `workflows/` 文件 / 节点 `workflowInline`+`customModel`）+ `bind_targets`（所有能接产物的生成节点），两侧清单不混用 |
| `POST /analyze` | 两份读法：`summary`（结论/产物/可调项/素材/风险）与 `expert`（节点表/归属层/映射/契约） |
| `POST /params` | 导出侧可选参数清单（语义名 + `resolution` 下拉 + 高级参数，带 `available/target/current/reason`） |
| `POST /export` | API 格式 JSON + 可选 `.config.json`/`.params.json` + `param_report` + `selfcheck` |
| `POST /import` · `/validate-contract` · `/bind` | 专家导入（自带契约 / 一步绑画布）/ 只校验 / 写 `customModel`（patch 式只传 `nodes`，带 `base_updated_at`） |

边界（别"修"）：**导出只产 API 格式**（UI 格式带坐标颜色反推不回来，硬造一个打不开的文件）；**占位符默认换成本机真实模型名**；
**规范化参数只在两处存**（值写进 API JSON 真实节点 inputs，声明放 `.params.json`/`ui_params`，别往 API JSON 顶层塞自定义键）；
**导出顺序** `normalized_params`/`freeze_params` 必须在 `nodes` 裁剪之前（否则静默「0 个参数生效」）；
**回导自检**（导出 JSON 再喂一次 `analyze()`）；**绑定只收视频模型**（非视频 400 并指向应用页），绑定失败不回滚已落盘的导入；
自定义契约必须先过 `workflow_spec.parse`。**只有一份模型管理实现**：`/workflow-hub`、`/models` 一律 302 到 `/workflow-exchange#models`，
新增功能只加在 `workflow-exchange` / `workflow-models`。

### 15.5 参数面板设计器（`/param-panel`）

`/param-panel?source=model|<id>`（也认 `workflow|<name>`、`canvas_node|...`）。两个端点：
`POST /panel`（→ `fields` 每项当前值/类型/建议处置/真实落点 + 节点图 + 契约 + `stats`）、`POST /panel/save`（编译契约；有同名 `.config.json` 就原子写盘，否则只回 `contract_json`）。

**三态语义（别合并）**：`open` → 能映射标准变量就进 `standard`，否则进 `custom`（id `c_` 开头）；
`fixed` → 进 `locked`、`reason` 必填（运行期 `enforce_locked` 每次写回）；`hidden` → 三层都不写，
**不能写成 locked**（动态内容会被冻进契约，剧本一变就漂移）。

边界：配额是产品约束（标准槽 24、自定义默认 2、硬上限 6），超配额降级 `fixed` 并在 `warnings` 点名，不静默丢；
空 `design.fields` = 没意见（保留基线契约），要清空必须显式设 `hidden`；同一标准变量只挂一处，第二处降级；
固定值用 `raw_value`、展示用 `value`（截断 42 字），混用会把半句提示词写进契约；`CORE_ORDER`（prompt / negative_prompt /
resolution / seed / steps / cfg）固定排最前，`ui.order` 只决定其余。

**滚动要看得见**：固定视口设计器（`body{overflow:hidden}`，滚动只在两栏内部），`#ppGraph`/`.pp-list`/`.pp-preview` 各自
10px 滚动条 + `.pp-fade` 底部渐隐；**改布局模型没用**（左图必须与右栏同时可见才能做字段联动）。用例 `c172`。
## 16. 画布节点标准（node spec v1）

**开发手册（端到端主线，人 + AI 先读）**：`docs/node-dev/INDEX.md`；接「开发新节点/插件」任务先读
`docs/node-dev/AI_CONTRACT.md`，按 `examples/node-kit/` 脚手架复制，`python scripts/node_kit_check.py <manifest>` 自检。
**标准文本** `workflows/_spec/NODE_STANDARD.md`（权威）、**机器可读** `workflows/_spec/node_types.json`。

一句话：**类型描述只用来「认识」节点，不用来「裁剪」节点。** 没声明的字段原样保留、认不出的类型也不丢数据 —— 兼容性全靠这两条兜底。

### 16.1 三套标准的分工

| 标准 | 回答什么 | 真相源 | 代码 |
| --- | --- | --- | --- |
| 画布节点 | 有哪些类型、卡片长什么样、能接什么 | `node_types.json` | `app/node_spec.py` |
| 插件包 | 怎么装、能拿什么权限、界面放哪 | manifest v2 | `app/plugin_spec.py` / `plugin_v2.py` |
| 工作流参数 | 对外暴露哪些参数、单位怎么统一 | `standard_vars.json` | `app/workflow_spec.py` |

插件可声明节点（manifest `nodes`），节点可绑工作流（`workflow` / `customModel`），工作流参数走参数契约 —— 同一条链三层，别各写一套命名。

### 16.2 四类来源与命名空间

| 来源 | 位置 | id 规则 | 生效范围 |
| --- | --- | --- | --- |
| 内置 | `node_types.json` | 不含点 | 全局，**不可覆盖** |
| 本机扩展 | `<SIMPLE_HOME>/data/canvas-node-types/*.json` | 必须含点 | 全局 |
| 插件 | manifest 的 `nodes` | 以 `<appid>.` 开头 | 随插件启停进出 |
| 文档内嵌 | 画布文件 `nodeTypes` | 任意非内置 id | **仅本进程内存** |

冲突优先级：内置 > 本机扩展 > 插件 > 文档；低优先级冲突进 `problems`，不静默覆盖。

### 16.3 红线（新增行为必须守）

- **导入的类型定义不落盘、不执行**（`register_document()` 只写进程内字典；别人发来的画布不该顺带改变本机能力）。
- **不许改 `h3-canvas.js` 渲染扩展节点**（R3）：补丁层只能在 `.h3-node` 内部装饰（加角标、换 `.h3-media` 内容）；
  命中框、端口、缩放柄、连线锚点一律沿用基线算出的，别另算一套坐标（缩放/平移后必错位）。
- **内置 id 是保留字**；**导出只带非内置类型**（把内置语义写进历史文件 = 把今天的默认值钉死给三年后的用户）。
- **`format` 不改名**（R4，`storyboard-canvas` 与 `infinite-canvas` 都算契约），`version` 才是加法位。
- **三条导出、五条导入必须同口径**：新增导出通道要带 `nodeTypes`，新增导入通道要先 `register_document()` 再落盘；
  画布页导出按钮由补丁层接管（`canvas-ext-nodes.js::buildDoc()`），改字段两边一起改。

### 16.4 加一种节点类型，走哪条路

| 场景 | 做法 |
| --- | --- |
| 自带常用节点（基线菜单五项 `image`/`minimax`/`voice`/`prompt`/`output`） | 改 `node_types.json`，且要在 `h3-canvas.js` 加菜单项与创建函数（基线，需两仓库同步） |
| 自带但不是那五项 | 只改 `node_types.json`（补丁层会放进「自定义」组，不用碰基线） |
| 本机试作 / 纯展示节点 | 「添加节点 → 上传节点类型…」丢一个 JSON（等价 `<SIMPLE_HOME>/data/canvas-node-types/`），刷新生效；纯展示不写 `runtime`，用 `x-render` |
| 插件自带 | manifest 加 `nodes`，id 用 `<appid>.` 前缀 |

### 16.5 接口与用例

```
GET  /api/canvas/node-types            目录 + problems（?ids=a,b 只取这些，另报 missing；单 id 未定义返 external 而不是 404）
POST /api/canvas/node-types/validate   第三方自查，通过回归一化结果
GET  /api/canvas/node-type-pack        本机扩展装了哪些
GET  /export  POST /install  POST /register  DELETE /<id>   打包 / 装（校验后写盘）/ 只登记内存 / 卸载（内置 id 拒）
```

**`x-` 扩展键一路带到前端**（`validate()` 只挡拼错的正式字段名）：`x-render`（`markdown` 认）、`x-icon`、`x-size`、`x-sample`、
`x-empty`、`x-menu:false`、`x-nodekind`。**菜单与卡片由补丁层接管**（`canvas-ext-nodes.js` 往 `.h3-createmenu` 追加「自定义」组，
建节点走 `window.__h3`；卡片只换 `.h3-media` 内容，标题栏/端口/缩放柄仍是基线的）。
**纯展示节点不能标 `nodeKind:'asset'`**（`isAssetCard()` 会整块藏起来、面板又被收回 → 正文无处可写），建节点时按 `gen` 落地。
用例 `tests/test_core.py::NodeStandardTests`（10 项）。
## 17. 画布资源模型（resource spec v1）

**标准文本** `workflows/_spec/RESOURCE_MODEL.md`（权威）、**机器可读** `resource_model.json`、**代码** `app/resource_spec.py`。
§16 说「节点长什么样」，本节说「节点此刻在干什么、产出算什么」；类型描述里的 `resource` 指向本节定义的类。

**一句话：模式由输入推导，不落盘。** 有参考图就是编辑、没参考图就是文生图 —— 这条必须是数据里的规则，不是散在各处的 `if`。

**三层**：基类 `resource`（槽位：身份/位置/参数/输入/产物/运行态/来源）→ 子类 `media`（`image`/`video`/`audio`/`custom`，
槽位从哪个字段读）→ 实例（画布节点，字段扁平、不改结构）。**槽位是语义、字段是存储**：调用方只认 `versions`/`final`/`refs`，
不认 `images` 还是 `segments`；**新加媒体类型只补一行映射**，不许在 Python/JS 里再写 `if type == 'video'` 的字段名判断。

### 17.3 模式规则 / 17.4 冲突

`modes` **有序**，第一个命中的即当前模式，最后一条 `when:{}` 兜底。`when` 只支持字面量与 `{gte|lte|eq|in|exists}`，
**故意不支持表达式**（前后端各求一次值，表达式必漂）。`refs.images` 数**连线**、`refs.ready.images` 数**已有产物**：
前者定模式，后者定 `requires`（连了还没出图的上游 → 仍是「编辑 · 等底图」，**不能退回文生图**）。缺 `requires` 只报缺口、**不降级换模式**。

冲突码不许静默：`refs_ignored` / `refs_required`（error）/ `refs_pending` / `lipsync_needs_audio` / `tool_mode_unsupported`。
`error` = 点了也跑不了，`warn` = 能跑但结果可能不是你要的。判断在资源层：前端只画角标、执行器提交前读同一结果，
`runImage` 不许再自己判「选了编辑模型但没底图就 throw」。

### 17.5 自定义节点（ComfyUI / 外部 API / 插件）

继承 `custom`，只声明两样、**不带可执行代码**：`ui`（`sections` 只决定分组与顺序，控件类型来自字段 `type`；
要任意界面用 `ui.frame = "plugin://<appid>/<page>"`）+ `runtime`（`driver` ∈ `comfyui`/`http`/`plugin`，
`bind` 把 `params.*`/`refs.*` 映射到工作流输入或请求体，`outputs` 把结果映射回槽位）。
`bind` 的键必须以 `params.`/`refs.` 开头；缺 `node`/`input`、`outputs` 为空、`driver` 不认识 → **校验期就拒**。

### 17.6 红线

- **`mode` 不写进画布**（换模型、删连线后它就该变）；**槽位映射写在数据里**，不写进代码。
- **不许留本地副本**：工具清单、面板档位、节点号、请求体拼装，代码里一律不留「接口挂了就用内置这份」的兜底 ——
  副本会在某天悄悄和真数据分叉，然后把错埋进结果。拉不到就报错。
- **自定义节点不带脚本**（代码要么在 ComfyUI 工作流里，要么在插件宿主里）。
- **不因为资源模型改基线渲染**（R3：角标走伪元素）；**冲突不静默**（宁可多一条 warn）。

### 17.7 接口与用例

```
GET  /api/canvas/resources             类目录（继承已展开）
GET  /api/canvas/resources/ui          面板档位（画幅/清晰度/长边/张数/时长/槽上限/seed 上限/默认工具/分类/布局预设/接续模板）
GET  /api/canvas/resources/<class>     单个类（未知类 404 + available）
POST /api/canvas/resources/resolve     {canvas_id} 或 {nodes, connections}，纯函数
POST /api/canvas/resources/tools       {node_id, canvas_id|nodes} 或 {class, mode}
POST /api/canvas/resources/compose     {class, tool, node, values, refs} → 请求体
POST /api/canvas/resources/validate    {ui, runtime} 自定义节点自查
```

`ui` 是固定路径，**必须声明在 `{class_id}` 参数路由之前**（否则被当 `class_id="ui"` 吃掉报 `bad_class`）。
用例 `ResourceModelTests`（12 项）。

### 17.8 工具绑定（节点拿什么跑）

模式回答「在干什么」，工具回答「拿什么干」。绑定声明在资源类 `tools` 段：`image`→`imageModel`、`video`→`workflow`、
`audio`→`voiceModel`（实际常写在 `workflow`，两个都认）、`custom`→`runtime`。

- **三种键都能解析**：目录 id / `aliases` 短名（`krea2` → `img/krea2-t2i`）/ 工作流文件名反查。**没有别名就等于查不到**（报 `tool_unknown`）。
- **能力从事实推，顺序是「声明过的动作 → endpoint → inputs」**（2026-12-10 修）：
  `modes` 是手写声明，优先；没有就看 `capabilities.ops`（契约 / 能力画像 / 插件 / 用户写下的都算，
  `_OPS_MODES` 一张表把动作折成资源层模式）；最后才按 `endpoint` 与 `inputs` 推。统一标 `modes_source`。
  **只看 `inputs` 会误判**：一个声明了 `文生图 + 图生图 + 参考生图`、能吃 10 张参考图的云端模型，
  `inputs.images.max > 0` 会被推成「只会编辑」，画布上的文生图节点当场红角标「该工具不支持「文生图」」。
  所以图片的 `t2i/text` 与 `edit/i2i` 两个模式族**以动作为准**（参考生图 `image.r2i` 落 `edit` 族：
  资源层只按「有没有上游图」分两档）；视频的 `t2v/i2v/ref2v` 是**叠加**关系，按 `inputs` 补出来的照留。
- **错配是 error**：主字段查不到或工具不支持当前模式 → `error`；备选字段（`customModel`）查不到只 `warn`。
- **候选清单只有一份，画布不留副本**：`/resources/tools` 按模式排好序，前端换工具读它；启动时**首帧之前** `await syncImageTools()`
  把 `class=image` 候选原地 `splice` 进 `IMAGE_MODELS`，dock 读同一份。拉不到就 toast 报错并停下 —— **不退回内置副本**。
- **参数落点也归声明**：目录条目 `request` 说 `prompt` 落 `1.text`、`steps` 是常量、`scale_by` 取节点字段；前端只递
  `prompt/width/height/seed/source` 与 `refs`，由 `/resources/compose` 组装 —— 四条执行链（`runImage`/`runVideo`/`runVoice`/放大）
  都走这一个出口，代码里不再按 `model.key` 或文件名分支拼请求体。
- **参考素材与基座同样归声明**：`refs` 槽位（`id_base`/`via` 拆帧/`drive` 口型/`direct`/`clear_refs`）与 `base_lora` 落点
  都写在 `gen_catalog`，`build_request()` 照装。口型那条 `index: 0` 是合法槽位，别用 `or -1` 吃掉。
- **面板档位也不是代码**：画幅/清晰度/长边/张数/时长上下限/槽上限/seed 上限/默认工具/分类/布局预设/接续模板
  全由 `canvas_ui.json` 声明，`GET /resources/ui` 吐、前端 `loadUiSpec`/`applyUiSpec` 注入。

**门禁**：`hardcode_audit.py --check` 扫 `workflow`/`node_id`/`node_id_py`/`model_list`/`py_table`/
`loader_table`/`autogrow_table`/`endpoint` 八类「本该是数据却写成代码」的写法
（基线 `hardcode_baseline.json` 当前 0 处，**只减不增**）；纯数据与界面形态文件头注释豁免
`# hardcode-audit: data-layer` / `ui-form`。用例 `ResourceToolTests`（25 项）+ `HardcodeGateTests`
+ `WorkflowGeneralityTests`（13 项）。

**「门禁绿」不等于「没有内置逻辑」**：2026-12-08 审计的七处问题里，六处一个字面值都没写死
（drive 序号恒 0、视频槽一律拆帧、autogrow 只认一个类、loader 白名单、`params.source` 只认两个变量名），
旧门禁全绿、真机却少槽位 / 素材进错口。所以判据是两条一起看：

1. 字面量（上面八类）—— `node_id_py` 专门盯「散在逻辑里的节点号」（`.get("136")` / `["900"]`），
   这类比落表更难查，表现是「时长补偿静默跳过、快照记错种子」，不报错；
2. **语义假设** —— 「同一份知识抄了几份、其中一份落后」由 `loader_table` / `autogrow_table` 抓；
   剩下的（「一律加某节点」「只认某个变量名」）靠 `WorkflowGeneralityTests` 的用例形态约束：
   **每条内置假设都要有一条用例说明它成立的范围**（例如「声明 IMAGE 才拆帧」而不是「视频槽都拆帧」）。

### 17.9 自定义节点的运行时

三步、每步一件事：① **映射** `build_runtime_request(decl, node, refs)`（缺值进 `missing`，不静默丢）；
② **提交**：`comfyui` → `canvas-comfy-tasks`（复用基线通道），`http` → 直接打 `endpoint`，`plugin` → 只回 `handler`；
③ **回写**：`outputs[].kind` 决定取哪种产物，**产物为空按失败处理**（不该有「成功但什么都没有」）。
前端 `canvas-custom-node.js` 按 `ui.sections` 渲染、值实时写 `node.params`、捕获阶段只接管带 `runtime` 的节点生成按钮；
`upload: true` 的绑定执行前先把素材传进 ComfyUI（执行细节，不写进声明）。

### 17.10 卡片说的话必须和资源层一致

模型能干什么、节点此刻在干什么、缺什么，是三件事；前端**只复述服务端算出的后两件**，不许按模型类型猜
（写成 `isEditModel(...) ? '待编辑 · 需一张底图' : '待生成图片'` 就是三处说法两个真相）。
`resolvedOf(n)` 读 `window.__nodeStd.resourceOf(n.id)`（补丁层 600ms 去抖），`imageEmptyHint(n)` 按
「能不能跑 → 缺什么 → 下一步做什么」出文案（典型：工具只做编辑 → **「先接一张底图 · 该模型只做编辑」**）。
节点标题仍按模型给（名字不是状态）。配套：**上传参考后宿主卡要重绘**（`ingestFor` 连完线调 `__h3.render()` 再 `__ndWake(3)`）；
**权重必须真存在**（占位符全绿只证明「配了」，跑到 ComfyUI 才回 `Value not in list`）。

### 17.11 模型映射守卫 / 17.12 模型名兼容

`comfy.file_options()` 取 `object_info` 所有文件型枚举并集（只回答「这个名字 ComfyUI 认不认」）；
`workflow_models.ensure_known()` 在 `tasks._execute` 里列出「哪个值、哪条占位符、最接近的候选」，拉不到就跳过；
`scripts/check_model_map.py` 一次看全部（目录里的工具缺文件才算挡路）。接错时最典型的是
`文件名里混进了 U+FFFD`（Windows 重定向写 `.env` 常把非 ASCII 写坏）→ **用编辑器「UTF-8 无 BOM」重存**。

- **模型名以用户工作流原值为准（17.13，优先级高于上面两条前置拦截）**：提交前不改名、不预判对错；
  `SIMPLE_MODEL_GUARD` 默认关。真错的名字 ComfyUI 提交时当场带候选（`value_not_in_list`），按那份改同名文件一次，
  挑不出唯一就保持原样报错 —— 不换权重、不连环猜。
- 第三方导入（`imported/`）**原样直通不裁节点**，素材改在原链 loader 上；`meta["spec"]` 记 passthrough 与保留默认槽。
  与 ComfyUI 编辑器双向互通的完整契约见 `docs/history/2026-12.md`「归档 12 #17.12-15」。
## 18. 任务、并发与流水线

### 18.1 提交即入队：客户端不排队（2026-12-08 拍板）

- **队列只有一份，在 ComfyUI 里**。`_run` 不再抢本地执行位：选好执行端就直接提交，拿到 `prompt_id` 就落盘，
  排队位置由 `progress.queue_position` 如实转述。理由是三件看得见的事：
  ① 本地干等时 ComfyUI 队列里看不到这条任务，用户以为没提交；
  ② 排在自家队列里的任务不能在 ComfyUI 那边调整 / 取消，也不能跟着 ComfyUI 一起被看见；
  ③ **服务一重启它就没了**（旧报错原文「任务没跑到 ComfyUI 就中断了（服务重启 / 进程退出）」）。
- **删干净**：`gen_concurrency` 模块与 `data/gen_concurrency.json`、`/api/gen-concurrency`（GET/PUT/reset）、`exec-pool.js` 的「生成并发」控件、
  画布执行源弹层里的「单发（串行）/ 并发 N 条」。别留一个「怎么调都不影响提交」的旋钮。
- **执行池（`exec_pool`）只做「挑哪台」**：`select()` 按策略（默认 `least_queue`）选端点，选中即签发 `Lease`，
  **不再等每台上限**；`concurrency` / `per_endpoint` / `max_workers` / `queue_timeout` 留在数据里作展示与调度权重
  （`queue_timeout` 是历史字段，调度链路不看它）。
- `tasks.queue_stats()`（`/api/status` 的 `gen_queue`）只报在途条数与池占用，`waiting` 恒 0、`mode` 恒 `direct`；
  老键保留，老前端不会读到 undefined。
- **深队列的补偿**：轮询 deadline 在 `comfy.queue_state == 'queued'` 时顺延（每 `LOST_CHECK_EVERY` 15s 一次）。
  客户端不排队之后一次压十几条是常态，按提交时刻起算的固定 deadline 会把还没轮到的任务误判成「渲染超时」。
- 代价（明知故犯）：一次点 20 个节点「全部生成」就是 20 条一起进 ComfyUI 队列；要撤只能逐条
  `POST /queue delete`（`comfy.cancel_prompt` 已经这么干）。**别再为了「少压几条」把闸门加回来** —— 要控的是
  执行端自己的队列，不是客户端。

### 18.2 流水线：状态机在后端，落节点在前端

- 状态机必须在后端（剧本成片十几分钟，用户必然切走窗口）；纯后端也不行（节点树是前端内存对象，直接写会覆盖未保存改动）。
  切分点是**「落节点」**：编排与生成在后端，建节点由前端 apply。
- **单步与整跑是同一套逻辑**（`app/pipeline_runs.py`）：整跑 = 起 0 终不设，跑一段 = 起 i 终 j，只跑一步 = 起 i 终 i。
  多写一个 `run_one` 分支，停止条件迟早长歪。
- `resume()` **必须清 `stop_after`**（那是上一次指令的边界，不清会「走一步又停一次」）。
- 状态分两层：`step.status` 只说执行到哪（pending/running/done/failed/skipped/stale），`step.waiting` 只说在等谁（空/params/result）。
- 确认点**两个方向都要**：`before`（还没花钱先确认参数）与 `after`（出了东西确认要不要留）；内部两个布尔，`when` 只是简写。
- **stale 语义**：重跑第 i 步，i+1.. 里已 done 的标 stale、没跑过的不标；stale 不自动重跑，停在 `awaiting` 等人表态（`keep`/`rerun`）。
- 三个「界面说在跑、其实死了」的坑：`confirm(auto_resume=False)` 不许先置 `running` 却不启线程；
  服务重启后 `recover_interrupted()` 在 `main.py` 启动时收成 `failed` + 「服务重启，执行中断」；线程异常必须自己兜住并落 `failed`。

### 18.3 媒体操作只有一份实现

- 旋转/翻转/裁剪/截帧/插帧/放大六类只在 `__mt`（`canvas-media-tools.js`）与 `h3-canvas` 实现一份，`canvas-agent.js::runTool` 只做校验与转发。
  产物一律 = 新派生节点 + 连线，**原素材一个字节不动**（R2）。
- **插帧没有 UI 入口**（`interpolate()` 只留给 MCP/助手，不许从界面加回来）。
- `media.op`（仅图片）/ `media.crop`（`rect` 换算收敛进 `__mt.bakeImage`）/ `media.frame`（`time` 必带 seconds，仅视频）/
  `media.interpolate`（multiplier 只认 2/3，**越界落 2 不是夹到 3**）/ `media.upscale`（scale 只认 2/3，越界落 2）。
- **图片/视频放大都支持，默认 kandinsky**（2026-12-09 用户拍板）：`image.upscale` 默认 `builtin/upscale-kandinsky-sr2`（倍数档 x2/x4），
  `video.upscale` 默认 `builtin/vsr-kandinsky-sr2-x2`（视频超分，音轨原样带过去）；x4 那条在设置里换绑。
  kandinsky 视频超分依赖 ComfyUI 的 `kandinsky6-sr` 节点包与三件套权重（DiT/KVAE/LatentUpscaler，约 17GB），
  没装的机器要把这条入口关掉（写空串），别留假入口。`up/*` 旧 id 已删，不许再引用。
- **出图链路里没有放大这一步**（`runImage` 出图就是成品）：旧画布残留的 `upscale: true` 会把上一轮产物当底图接回来，每轮 ×2 → 必 OOM。
  放大只剩右键手动入口（`upscalePick`），旧字段 `n.upscale` **不迁移、不清理、没有代码再读**（`NoAutoUpscaleTests` 锁）。
- **入口背后用哪个应用归「画布工具」配置**（§18.4）：菜单不写死 id，档位 × 应用都从绑定读，提交走 `__toolLinks.run` → `/api/gen/tasks`。
  agent 的 `media.upscale` 也读同一份绑定（按素材类型选 `image.upscale` / `video.upscale`），倍数档传 `x2`/`x4`、长边档传像素，
  不再硬编码任何应用 id。
- **两种放大提交路径并存**：右键工具入口走 `__toolLinks.run → /api/gen/tasks`（占位卡 + 进度 + 落新节点）；
  agent / 旧右键菜单的 `submitVosr2` 走 `/api/canvas-comfy-tasks` + `finishVosr2` 收尾（同上 pending 兜底）。两者都从绑定读应用。
- 提交后必须后台 `finishVosr2` 收尾（等任务 → 落新节点 → 清 pending，`localStorage` 兜底、刷新由 `resumeVosr2Pending` 接回），
  否则 agent 提交的任务 succeeded 后产物永远不落画布。

### 18.4 工具联动：入口 → 应用，看得见也换得掉

- **清单只有一处**：`workflows/_spec/tool_links.json`（`schema: tool-links/v1`），一个槽位一行
  （`id/label/entry/accept/kinds/needs/default/tiers`）。槽位现状：`image.upscale.fast`、`image.upscale`、`video.upscale`、
  `image.inpaint`、`image.remove`、`image.outpaint`。加入口只改这里。
- **用户覆盖**在 `<数据目录>/tool_links.json`（只存被改过的）：选回出厂 = **删键**，关掉某条入口 = 写空串。
- **候选不另抄名单**：`app/tool_links.py::options()` 直接问目录（kind 在 `kinds` 里且真声明了对应输入槽）；当前绑定即使不再满足也列出来并标 `unavailable`。
- **API**：`GET /api/tool-links`（槽位 + 当前绑定 + 候选 + 运行配方）、`POST /api/tool-links {slot, app}`（`""` = 关掉）；校验如实 400 并说清原因。
- **运行配方由后端给**：`ref_slot`（优先契约 `roles.source`）、`tiers`（应用真声明了 `tiers.param` 才给 —— 执行器对未知参数是 400 不是忽略）。
- **前端三处读同一份绑定**（`tool-links.js` / `canvas-img-context.js` / `canvas-mask-studio.js` / `canvas-media-tools.js`），
  运行时**不许再出现应用 id 字面量**。配置入口：设置 →「画布工具」。`ToolLinksTests` 锁。

## 19. AI 助手

### 19.1 全局助手：能停、能换人、出错说人话

- **停止键**走 `AbortController`；**标记必须写在 abort 之前**（Chrome 中断 SSE 时 `reader.read()` 常正常 resolve 成 `{done:true}`，
  只靠 catch 判 `AbortError` 会没有任何「已停止」痕迹）。
- `finish()` 里 `if (msg.stopped) return;` —— 喊停之后不许再回喂执行剩下的工具步骤。
- **换助手**：下拉来自 `/api/agents/state`；切换 = `POST /api/agents/bind` → 清 `messages/threads` → `applyModels()` → `loadThreads(true)`；
  **失败必须回滚** `state.agentId` + 重画下拉（否则界面说 A、请求发 B）。
- 面板显示的助手与请求实际发的必须是同一个（不带就会用服务端默认，表现是 400 `supported API model names are …`）。

### 19.1.1 画布助手面板的形态与信息层级（用户口径「像正常聊天工具那样」，2026-12-09）

- **默认贴右停靠，不浮在画布上**：`state.edge`（默认 true）+ `body.ag-docked` +
  `--ag-dock-w`。停靠时画布要真的让位（`.h3-main` padding-right），
  **不是「面板盖上去、用户自己挪」**。切浮窗仍可用（标题栏 ⧉/⇥ 一键切，`uiV=4` 起老 rect 作废）。
- 停靠宽度是 `state.edgeW`（默认 380），浮窗几何是 `state.rect.w` —— **两个数分开记**，
  否则调宽停靠面板会把浮窗尺寸改掉。
- 让位必须补一次 `window.dispatchEvent(new Event('resize'))`：画布把自身矩形缓存在 JS 里
  （`invalidateBoardRect` 只挂 window.resize），不补的话 fitView 与坐标换算还按旧宽度算。
- **主任务是说话，不是配置**：标题栏不放会变的名字（固定「AI 助手」，助手名落副标题）；
  副标题行只留「画布 / 自动」两个开关；贴边吸附只在浮窗形态出现；空态任务 chip 输入非空即收起；
  按键提示挂 title 不占行。**别把后端旋钮平铺到界面**——那是这个面板最早难用的根因。
- 等待态必须带阶段与计时（`启动本机 CLI / 正在连接模型` → `等待首字 · Ns`），字一到就消失；
  否则首字那几秒屏幕上没有任何变化，用户只能判断「它死了没有」。

### 19.2 本机 CLI 当大脑：工具仍然在画布这一侧

2026-12-08：运行方式从一种（内置本地代理）变成两种，第二种是**本机命令行 agent**
（`type=cli-agent`，实现与实测见 `docs/CLI-AGENT.md`）。四条要点：

- **不给它工具**：`--disallowedTools` 禁掉内置工具，且**不用** `--dangerously-skip-permissions`
  （R6 不放宽）。画布工具必须在浏览器内存里执行，子进程改了用户看不到；它只按
  `agent-tool` 围栏输出，工具循环 / 审批卡 / step 事件沿用原链路，前端执行器一行没改。
- **卡片是数据**：`agent_vendors._local_cli_card()` 一条，前端靠 `agent_type` 渲染。
  `local` 字段仍专指已拆除的外部助理接法，**不要**复用它来标记本机 CLI（否则 12-07 那条
  契约测试会红，而它红得有道理）。
- **成功的唯一信号是正文**：未登录时 text 模式把认证错误写进 stderr 且**退出码 0**；
  json 模式会回 `{"is_error":false,"result":""}` 的**假成功**。所以
  `cli_agent.failure_message()` 是唯一出口，别在别处写「exit code == 0 就算成功」。
- **拉起 npm shim 不许用 `cmd /c`**（2026-12-09 修正）：cmd 在**换行**处断行，多行的
  `--append-system-prompt` 被截成第一行，后面的用户 prompt 整条丢失（双流皆空、退出码 0，
  看着像「没反应」）。`_node_entry()` 从 shim 取 node 脚本直接跑；看不出入口才退回 cmd
  并把换行折成单行。同时 `exe_path()` 必须 `normpath`（which 回正斜杠时 cmd 把 `/` 当开关）。
  回归用例：`tests/test_cli_agent.py::NpmShimTests`。
- **登录无法代做**：CLI 的登录态与桌面端不通用，必须用户本人在终端 `/login`；
  在这之前「测试连接」应稳定给出那句引导，而不是空回复。
- **首次使用要有指引，测试不许替用户挑型号**（2026-12-10，用户截图原话「本机 CLI 这个需要增加指引」）：
  ① `cli_agent.guide()` 给登录命令 / 安装命令 / 三步说明，由路由层作为 `modes[].guide` 下发
  （厂商表保持纯数据），表单里在「模型」框之外单独摆一块 `#smAgCliGuide`；② 列表行按 `type=cli-agent`
  认回「本机 CLI · 免积分 · 用 X / CLI 默认档」，**不许**再套「OpenAI 接口 · 需积分 ·（未填地址）」；
  ③ **测试型号**：CLI 只测 `models[0]`（用户钉的那个），留空就走 CLI 默认档。以前和接口接法共用
  「取 `model_options` 第一个」，那是 `--help` 的排序（本机 v2.190 第一个是 `auto`），一测就 429
  「额度已用尽」，界面报红色「最近测试失败」，而同一助手留空直接回「正常」——挑一个用户没选过的型号
  去测，等于替他选模型（§13.7 同理）。④ 429 由 `cli_output.failure_message` 单独翻成
  「型号留空 / 换一个还有额度的」，别照着原文「购买加量包」让用户去充钱。用例 `c286`。
- **宿主会话变量会把已经登录的 CLI 弄成「未登录」**（2026-12-09 实测，最容易误判的一条）：
  宿主给子进程注入了 `CODEBUDDY_CREDENTIALS_IN_MEMORY=1` 等一整套 `CODEBUDDY_*`，CLI 于是
  **不读盘上的登录态**，一律回 `Authentication required` —— 用户明明刚登录成功。所以拉起 CLI
  时用 `cli_agent._child_env()`：**剥掉全部 `CODEBUDDY_*`，只留 `CODEBUDDY_CONFIG_DIR`**
  （那是用户换配置目录的明确意图），并关 `DISABLE_AUTOUPDATER`。
- **模型清单读 CLI 自己的，不写在代码里**（2026-12-09）：`app/agent_providers/cli_models.py`
  从 `--help` 里 `--model` 那行 `Currently supported: (…)` 取清单（实测 v2.190.0 有 26 个，
  含账号自建的 `custom-local:*`），按「exe 路径 + mtime」缓存 12 小时 —— CLI 升级换了 mtime
  就自动重问。包里的 `product*.json` 只用来把 id 换成显示名，读不到就显示 id。
  **`~/.codebuddy/models.json` 一概不读**（那份是用户自建模型，带 apiKey）。
  分派在 `providers.MODEL_LISTS`（加一种进程型接法加一行），`providers.model_options()`
  是候选清单的唯一来源，前端一律读 `model_options`。
- **`agent.models` 是「用户钉的那个」，不是候选清单**：`_with_model_options` 只对「没有默认档」
  的接法把 `models` 补成候选（接口型），本机 CLI 这类**不覆盖** —— 覆盖了就等于替用户选了
  一个他没选过的模型。`model_default_label` 对 CLI 是「钉的那个，否则 CLI 默认模型」，
  面板第一项写 `自动 · <它>`。
- **模型选不了要能解释**：账号没开通时会回 400（`model [x] is not allowed` /
  `service info not found`）。`failure_message()` 会把 CLI 打出的可用清单翻成
  「把助手的『模型』改成这些之一」；设置页的「模型」是带 datalist 的输入框（留空=默认），
  候选就是同一份清单。**别把某个模型名写成默认值** —— 可用与否取决于账号（§13.7 同理）。
- **常驻会话是默认路径**（2026-12-09，`cli_session.py` + `providers.stream(session=画布id)`）：
  每轮新起进程要付 3.8s 固定开销（2.2s 加载 CLI 包 + 1.6s 鉴权），工具循环每回传一步再付一次
  —— 3 步 ≈ 40s。改用 `--input-format stream-json` 常驻后实测同会话第二轮 **1.4s**（冷启动轮仍 9.5s）。
  四条约定，改之前先读 `cli_session.py` 头注释：
  ① 一个 `(画布 × 助手 × 模型 × 系统提示指纹)` 一个进程，**不同画布不能共用**（否则历史会串），
  同进程同时只跑一轮（串行锁），超时/退出**自己退池**（超时那轮的 result 还压在管道里，
  留给下一轮就会串话）；
  ② 系统提示在进程启动时定死，所以**画布上下文走每轮的用户消息**（`cli_prompt.warm_text`），
  首轮补历史、之后不重喂；拼装提示词只在 `cli_prompt.py` 一处，别再往 `cli_agent` 里加第二份；
  ③ 空闲 10 分钟回收、最多常驻 4 个，每进程实测约 **320MB**；
  ④ `TINGYIN_CLI_AGENT_WARM=0` 回落「每轮一进程」老路径，两条路径输出格式一致（只是慢），
  进程级用例 `tests/test_cli_agent_proc.py` 锁的是老路径的 argv，常驻协议由 `tests/test_cli_session.py` 锁。
- **一次冷启动约 10 秒**（进程启动 + 模型侧一轮）；轮询/超时按这个量级设，
  别拿接口型的几百毫秒去套。换「快模型」实测只省 2s 且不稳定（8.1~18.8s 都有），别当优化手段。
- **预热：把冷启动挪到用户打字期间**（2026-12-09，`cli_warm.py` + `POST /api/agents/prewarm`）：
  实测新进程首字 **9.82s**、同进程第二轮 **1.33s** —— 慢的不是模型，是那 10 秒恰好落在
  用户最在意的第一次交互上。打开助手面板（画布面板 / 任务台都算）就发一次预热，服务端
  用一次极小的模型调用把那轮跑掉：实测**首字 7.49s → 1.94s**。三条约定：
  ① 只有真跑一轮才算热（进程启动只占 3.8s，会话初始化 + 首答才是大头）；
  ② **预热不许吃掉首轮的历史额度**（`Session.history_sent` 与 `turns` 分开记），
  否则接着那条带历史的提问会丢历史；
  ③ 只对进程型接法有意义，接口型助手由后端回 `skipped`；`TINGYIN_CLI_AGENT_PREWARM=0` 可关
  （它毕竟花掉一次极小调用）。
- **输出是真流式**（2026-12-09）：常驻命令带 `--include-partial-messages`，
  `Session.turn_stream()` 把 `content_block_delta/text_delta` 逐块吐出，SSE 原样转发到前端。
  两条纪律：只认 `text_delta`（`thinking_delta` 混进来会把内部草稿打成正文）；
  收尾时用 `_tail()` 按公共前缀补差，**不能整段重发**（会看到答复重复一遍）。
  实测 344 字回答分 88 块、首字 2.64s；短答只有 1 块（本来就没几块，别当没生效）。
- **不许只靠 PATH 找它**（2026-12-09）：npm 全局装的命令只在「装它的那个 node 的 bin 目录」
  里，那个目录**不一定在用户终端的 PATH 上**（自带 node 的宿主尤其如此，表现是用户敲
  `codebuddy` 报「无法识别」，但文件就在那儿）。`exe_path()` 的顺序是
  显式路径（`agent.exec` / `TINGYIN_CLI_AGENT`）→ PATH → `_bin_dirs()`（`TINGYIN_CLI_AGENT_DIRS`
  + npm 全局 bin 常见落点，`sysenv.split_paths` 解析）。**宿主目录这种机器相关的值只进
  `.env`，不进代码**（R13）。
- **状态是这台机器的事，不污染厂商表**：`providers.describe(agent_type)` 只查文件不启进程，
  `routes_agent.list_agent_vendors()` 把它补成 `modes[].status`，设置页在接法小字里显示
  「已检测到 / 未检测到 + 安装命令」。别把路径写进 `agent_vendors` 的数据（那份表要能单独断言）。
- **不打包分发那个 CLI**：它是第三方闭源包且要 Node 运行时，进不了 R5 依赖白名单与 §4.1
  发布集。要做的是「一条命令装 + 自动找到 + 界面说清状态」，不是把它塞进仓库。

## 20. 桌面壳（Tauri）

### 20.1 窗口大小：档位由用户定，默认只生效一次

开窗优先级：`window-prefs.json` → **`window-default.stamp` 不存在则按 1280×800 开一次并写标记** → `window-state.json` → `fit_to_monitor()`。
`stamp` 与 `prefs` **同目录**（`app_config_dir`），不新开配置路径；`window_size::save()` 顺手打标记。
常量 `DEFAULT_W/DEFAULT_H` 与 `lib.rs` 的 `.inner_size()` 必须同值。三层缺一层就是「点了没反应」或「下次不生效」：
页面（`windowSizeHtml`，无壳时整块 hidden、不给假入口）+ 桥（`desktop-bridge.js::windowSize`）+ 壳（`window_size.rs`）；
`desktop/capabilities.json` 要同步登记。尺寸表在 `docs/DESKTOP.md` 第五节。

### 20.2 重打包：`app/` 或 `static/` 改过就不许 `--skip-backend`

`--skip-backend` 会复用**上一份**冻结产物（装完跑的还是旧后端）。判据只有一个：
**`resources/backend/tingyin-canvas-backend.exe` 的 mtime 早于修复提交时间** 就说明没带后端（别用安装包时间戳判断）。
顺序：升版本 → 内置工作流全量真跑（§6.3）→ 完整四步打包 → 冻结后端冒烟（临时 HOME + 独立端口真发一次）→ `dist_check.py --write --upload`。
升级不许改安装路径与配置路径（`%APPDATA%\com.tingyin.canvas\` 与 `TingyinCanvasData`）。

### 6.3 打包前把内置工作流逐条真跑

`scripts/live_all_check.py`：按 `builtin_apps.json` 把 14 条内置模板（图 8 / 视频 5 / 音频 1）逐条提交真 ComfyUI，
判过标准是 **status=success 且有目标类型产物**（不是「请求组装成功」）。素材自造；视频模板的驱动音频与接续源由前一条成片回灌。
`--quick` 只跑 4 条代表（约 5 分钟），全量约 8 分钟，报告 `data/tmp/live-all-<ts>/report.json`。
**`release_check.py --full` 会跑它**；ComfyUI 离线时该项 FAIL 不是 skip。三层分工：`wf_matrix_test.py`（组装对不对，离线秒级）/
`live_comfy_check.py` 默认档（装得齐不齐，5 秒）/ 这一层（真能出产物，占 GPU）。

### 20.3 改窗口不许在 IPC 线程直接调窗口 API

「程序崩溃」先按 **UI 线程被卡死**（AppHang）查：事件日志只有 `WER 1001 AppHangTransient`、没有 `Application Error 1000/1002` 就是这类。
成因：tao 在非主线程执行 `set_size`/`center` 会 post 消息**并同步等待**主线程，而主线程还在 WebView2 点击回调栈里 → 互等。
**窗口操作一律 `run_on_main_thread` 派发，命令侧用 async。**

### 20.4 壳里点外链没反应：壳侧统一接管 `on_new_window`

成因在 wry 的 WebView2 后端：`NewWindowRequested` 没设处理器时 `args.SetHandled(true)` —— **请求被直接吞掉**（浏览器里正常、桌面版全是死链）。
**壳侧统一接管**（`on_new_window` → `open_external` 走系统浏览器），不是「每页各自调桥接」。新增外链照常写 `target="_blank"`。
## 20.5 版本更新与公告服务（hub）

服务端是独立仓库 `tingyin-admin`（部署 oneops.top/hub）；画布侧只做消费：`/api/update`
（`app/update_check.py`）、`/api/notices`（`app/notices.py`，失败静默空列表）、`/api/dist`
网盘兜底，前端入口 `static/js/side-dist.js` 与消息中心铃铛。公开接口、管理后台鉴权、
发版上传步骤、强制更新语义等完整契约见本机私有日志 **归档 12 #20.5**
（`docs/history/2026-12.md`，不入库）。

## 21. 代码地图


| 路径 | 作用 |
| --- | --- |
| `app/main.py` | 装配、静态缓存、页面、剪贴板、未实现接口的 501、状态（只做编排） |
| `app/routes_canvas.py` | 画布 CRUD / 回收站 / 命名版本 / 导入导出 / 全量 zip / 节点追加 |
| `app/routes_media.py` | 素材访问（Range）/ `/api/view` / 缩略图 / 尺寸 / 上传 |
| `app/routes_imports.py` | 导入任务：提交、进度、列表、删记录 |
| `app/routes_assets.py` | 资产库：列表 / 分面 / 详情 / 编辑 / 回收站 / `POST /api/hooks/capture` |
| `app/routes_gen.py` | 生成：`/api/gen/*`、旧契约 `/api/canvas-comfy-tasks`、工作流列表与 spec、快照 |
| `app/gen_api.py` | 提交编排（两种格式 → 同一任务），不碰 HTTP |
| `app/gen_catalog.py` | provider / 模型 / 参数声明（三层来源合并） |
| `app/comfy.py` | ComfyUI 执行端的 HTTP 客户端（上传、提交、轮询、取产物） |
| `app/comfy_result.py` | ComfyUI 结果判定（pending/failed/unavailable…）与产物路径清洗（见 §26，原 4.17） |
| `app/tasks.py` / `app/tasks_external.py` / `app/tasks_provider.py` / `app/task_outputs.py` | 任务表、外部 REST / 模型接入（协议 v2）两条执行器、产物落盘 |
| `app/snapshots.py` | 跑片快照：可复现记录、指纹、重跑 |
| `app/workflows.py` / `workflow_*.py` | 模板读取、三层 spec、变量与自定义参数、模型占位符、契约反推 |
| `app/inline_compose.py` | 节点自带内嵌工作流、目录里又没有这份模板时，按**图自己的连线**组装入参（素材→加载节点、提示词→文本节点、种子、时长；宽高写死列进 `baked`，见 §12 开头那条） |
| `app/workflow_health.py` / `health_advice.py` | 工作流可用性体检：逐项核节点/模型/必填/占位符，产出报告与「复制给 AI」的修复说明（§12.4）；文案单独放 `health_advice.py` |
| `app/workflow_ui.py` | ComfyUI UI 格式（nodes/links）→ API 格式；变量对/旁路/Reroute 穿透 |
| `app/workflow_import.py` | 导入一条工作流成模型：命名、落盘、反推契约、登记 `gen_catalog`、撤下 |
| `app/canvas_store.py` | 画布 JSON：原子写、备份（30 份）、回收站（30 天）、命名版本、409、导入导出 |
| `app/node_spec.py` + `workflows/_spec/node_types.json` | 画布节点类型标准：目录、校验、注册表、导出内嵌、导入登记（见第 12 节） |
| `app/media.py` / `transfer.py` / `imports.py` / `clipboard_store.py` | 素材解析、全量 zip、导入任务、剪贴板副本 |
| `app/assets.py` / `asset_db.py` / `asset_query.py` / `asset_taxonomy.py` | 资产库门面、索引、查询、类目 |
| `app/config.py` / `sysenv.py` / `procutil.py` / `diag.py` | 配置与路径、跨平台、进程端口、降级记录 |
| `app/asset_version.py` | 静态资源版本戳：读 `static/` 最新 mtime，出 HTML 时统一注入 `?v=` 与 `__ASSET_V__`（见 §8.1） |
| `app/provider_store.py` / `secrets_store.py` | 厂商三张表（连接 / 模型 / 凭据引用）与密钥仓库（见 §13.4） |
| `app/model_protocol.py` / `provider_policies.py` / `http_guard.py` | 协议 v2 校验与执行、接线策略表、对外 HTTP 八条防坑 |
| `app/update_check.py` / `routes_update.py` | 版本更新检查（只查不装）、`/api/comfy/free` 显存释放（见 §26，原 4.17） |
| `app/messages.py` / `app/routes_messages.py` | 统一消息收件箱：任务通知 + 公告去重物化、已读 / 软删、`/api/messages*`（见 §9.10） |
| `static/js/message-bell.js` | 全局右上角铃铛：出口注入、未读徽标、最近消息面板（嵌入模式不挂） |
| `static/messages.html` + `static/js/messages.js` + `static/css/messages.css` | 消息管理页：筛选 / 分页 / 批量已读 / 删除 / 公告刷新 |
| `app/routes_provider.py` | `/api/model-providers`、`/api/model-protocol` 门面（Key 只进不出） |
| `static/h3.html` + `static/js/h3-canvas.js` + `static/css/h3-canvas.css` | 画布基线（与完整版同源） |
| `static/css/canvas-*.css`、`static/js/canvas-*.js` | 画布补丁层（第 4 节登记） |
| `static/canvas-list.*` / `static/asset-manager.*` | 画布管理页 / 资产管理页 |
| `static/js/settings-modal.js` + `static/css/settings.css` | 设置浮层：左栏六分类 + 右栏内容；接入分类用 iframe 载入原页面（见 §9.3 / 4.36） |
| `static/settings.html` | 设置落地页：只剩壳，负责把浮层叫起来（书签 / 深链 / 刷新不 404） |
| `static/model-providers.html` + `static/js/model-providers.js` + `static/css/model-providers.css` | 模型接入页：连接 / 模型 / 协议 v2 的界面入口（见 §26，原 4.19） |
| `app/vendor_catalog.py` + `workflows/_spec/vendors.json` | 内置厂商预设：地址 / 认证 / 策略 / 邀请链接 / 预设型号的唯一来源（见 §13.6） |
| `static/js/provider-wizard.js` + `static/css/provider-wizard.css` + `app/routes_provider_wizard.py` | 「新建连接」向导：选厂商 → 填 Key → 勾型号，一次落盘（见 §13.5 / 4.59） |
| `app/live_spec.py` | 实况工具表（**唯一来源**）：21 个工具的 schema / 描述 / 是否服务端本地执行 |
| `app/live_bridge.py` | 实况桥会话：页面连接、tool_call 分派、超时、令牌、断线回收 |
| `app/routes_live.py` | 实况桥门面：`/api/live/events`(SSE) / `state` / `result` / `tool` / `status` |
| `static/js/canvas-live-bridge.js` | 实况桥页面侧：SSE 客户端 + 在内存 state 上执行工具 |
| `app/skill_packs.py` + `app/routes_skill_packs.py` | 技能包：装 / 卸 / 列文件 / 分页读原文 / 上下文索引（见 §27） |
| `tests/test_skill_packs.py` | 技能包离线用例（20 条） |
| `scripts/live_tools.py` | 实况工具的 MCP / CLI 入口（打本机 `/api/live/tool`，自带令牌解析） |
| `scripts/open_source_check.py` | 开源发布检查（第 2 节规则的实现） |
| `scripts/cdp_shot.py` | 无依赖 UI 验收：标准库直连 CDP 截图 / 体检 / `--flow` 多步断言（见 §26，原 4.5） |
| `scripts/provider_cli.py` | 厂商命令行：add / key / model / preview（不联网）/ run / balance / migrate |
| `scripts/placeholderize_workflows.py` | 工作流模型名 → 占位符迁移（第 6.3 节，默认只预览） |
| `tests/fake_comfy.py` | 假 ComfyUI，给 e2e 用，别在生产路径引用 |

---

## 22. 不变量


1. **画布 JSON 是唯一真相**：`data/canvases/<id>.json`，不要引入第二套存储。
2. **素材文件是唯一真相**：`assets/` 下的文件；`data/library.db` 只是索引，删库不删文件。
3. **资产库只收显式保存**：不写目录扫描、文件监视、轮询与保存画布时的后台同步；
   生成产物也不自动入库。
4. **保存前备份**：走 `canvas_store.save_canvas`，别绕过它直接写文件。
5. **冲突不覆盖**：`PUT /api/canvases/{id}` 带 `base_updated_at`，落后返回 409（`detail` 是对象），
   新代码不得写「409 就自动重试覆盖」。
6. **版本两套别混**：`_backups/` 是撤销手滑（30 份轮转），`_versions/` 是命名留档（永久）。
7. **导入逐项落盘**：每导入一台画布立即写盘，中断只丢未处理的部分。
8. **提交必留快照**：任何新增的生成入口都要经过 `tasks.submit`，不许绕过快照直接打 ComfyUI。
9. **未实现的接口要明说**：501 + 中文原因（列表类返回空数组），不要用 404 让人以为是路径写错。
10. **单进程假设**：见第 3 节，别加 worker。
11. **导入的模型只按契约传参**：参数名走 `vars`、节点号才是补丁；新加工作流先反推契约
    （第 5.1 节），不要为某个模板在前端或后端写死节点号。
12. **核心不认厂商与型号名**（2026-12-11 拍板）：`app/` 与 `static/` 里不许拿「这个型号叫什么」
    参与任何判定——分类、排序、推荐、参数、价格、能力全都不行。判定只读声明：插件写的
    `kinds` / `capabilities.ops` / `tier` / `family` / `cost_estimate`、上游目录自报的端点类型
    （`ops.ENDPOINTS`）、连接声明的领域、策略分组。加一家厂商、改某个型号的行为，**只改插件包**
    （`examples/plugins/vendor-*` 与 `data/plugins/*/manifest.json` 里可以写死，那是数据）；
    为它往主代码加分支、词表、正则就算违规，`hardcode_audit` 与用例会拦。
    判据：`capability.guess_capability` 连型号名参数都不收（`test_names_are_never_interpreted`）。
    厂商差异该待的地方是**数据**：插件包的 `models[]`（含 `tier` / `family` / `description` /
    `context_window`）、上游目录自报字段、以及 `workflows/_spec/*.json` 这类清单（例如助手窗口表
    `model_windows.json`——它原来是一串硬编码在 `agent_context.py` 里的型号名）。表在数据里，
    加一家厂商 = 编辑一行，不动代码；`tests/test_agent_windows.py` 锁「app/ 里没有型号名字面量」。

---

## 23. 已知坑


- **AI 助手/IDE 默认把脚本丢在仓库根目录**：让它验证个接口，它会新建 `tmp_import_check.py`
  然后忘了删。约定是先 `cd <SIMPLE_HOME>/tmp`，或直接写成 `tests/` 用例；
  收尾跑一遍 `python scripts/open_source_check.py` 确认根目录没多东西。
- **改前端不用重启，改路由必须重启**：`/static` 是 `StaticFiles` 读磁盘；`@app.get` 是启动时注册的。
  页面入口别写死新路由，跳转目标优先 `/static/xxx.html`。
- **`os.replace` 会因 PermissionError 失败**：tmp 名必须唯一（`uuid4` 后缀）并带重试。
- **删除失败要吞 `BaseException`**：安全钩子拦删除时抛的是 `SystemExit`，只捕 `OSError` 会打成 500。
- **`[hidden]` 会被 `display:flex` 覆盖**：`static/css/shell.css` 有全局 `[hidden]{display:none!important}`，
  新页面务必引入。
- **视频缩略图依赖 ffmpeg**：没有 ffmpeg 时 `/api/media-preview` 返回 415，这是预期行为。
- **卡片清晰度按「屏幕像素」吸附档位，不再硬分远景/近景**：基线
  `thumbTierForCard(cssW, s)` = `卡片 CSS 宽 × 画布缩放 × min(DPR, 2)` 吸附到
  `THUMB_TIERS = 96/200/400/800/1600`（`h3-canvas.js` 顶部，改档位只改这一行）。
  332px 的卡在 2 倍屏近景自然落到 800 档（49KB），整幅概览 33px 落到 96 档（1.4KB）；
  改前是「远景 96 / 近景 `w=auto`」，4K 源会要 4096 档、单张 396KB，差 8 倍。
  四档交给对象存储实时变换（`x-oss-process`），按「显示宽 × DPR」吸附，源站不生成缩略图。
  `canvas-img-quality.js` 默认档 `fit` 不再改 src（只同步 `data-thumb-lg`），
  仅手动档（1K/2K/4K/省流/原图）覆盖；远景降档由 `canvas-far-media.js` 按
  **src 当前档位**（`downsize`）判断，**不要**再靠「有没有 `data-thumb-lg`」推断：
  近景档位与高清值相同，那枚属性根本不会输出。
- **本机回环被拦时测试都跑不起来**：安全软件按进程拦入站时 `TestClient` 会卡住；
  给该解释器加一条仅 127.0.0.1 的入站放行，不是改代码。
- **`TestClient` 默认 Host 是 `testserver`**：服务的 Host 闸只认回环名，会直接 421。
  测试里写 `TestClient(app, base_url="http://127.0.0.1")`。
- **首次打开会自动整理布局并落盘**：`h3-canvas.js` 在 `canvas.settings.h3Tidy` 未设时对已有节点跑
  `tidyLayout()`；示例画布要保住坐标就写 `{"h3Tidy": true}`。
- **`with sqlite3.connect(...) as conn` 只提交、不关闭**：资产库统一走 `asset_db.session()`。
- **工作流模板里出现真实模型名 = 泄露私有权重线索**：见第 2.4 / 6.3 节。
- **UI 格式导入依赖控件顺序**：老版导出的 `widgets_values` 没有名字，必须靠
  `object_info.input_order` 对齐；`seed` 后面还有一个 `control_after_generate` 值要跳过，
  漏跳会让后面所有控件整体错位（`steps` 读成 `"fixed"`）。ComfyUI 离线且没有
  `widgets_values_named` 时导入会明确报错，别改成"猜"。
- **素材节点兜底语义**：`semantic_of` 只认素材类变量，别让它命中 `width` 这类尺寸变量——
  `LoadImage → GetImageSize+ → 节点.width` 那条链会把动态连线改成固定标量。
- **`seed = -1` 不是「随机」，是「非法」**：ComfyUI 的 KSampler seed 声明 `min=0`，
  提交 -1 直接 `Value -1 smaller than min of 0` 整单拒单。三处都要守住：
  模板里别留 -1；请求里 `-1/0/空` 只算随机语义不算
  「显式给定」（`workflows._fixed_seed` 只认正数）；`_randomize_seeds` 的 frozen
  只冻结正数，负数一律换随机——契约 `locked` 里锁着 -1 的模板（`krea2*`）同样要换。
- **不落盘的节点也可能自称输出节点**：ComfyUI 把 object_info 里 `output_node: true`
  的节点全当交付物，而 Easy-Use 把 `easy imageSizeByLongerSide` 这类计算节点也标了 ——
  模板会只执行到尺寸计算就「成功」收工，零产物，SaveImage 没跑。
  `comfy.submit()` 按 `SAVE_NODE_TYPES` 白名单显式传 `partial_execution_targets`；
  认不出落盘节点时（用户导入的自定义保存节点）不传，退回 ComfyUI 自己的判定。
- **导入目录别搬**：`workflows/imported/` 与 `data/gen_catalog.json` 都是运行数据，
  要备份就整目录复制；把导入结果手工挪进 `canvas/` 会让目录登记指向不存在的文件。
- **占位符没配就提交**：会报「占位符没有映射」而不是 ComfyUI 的 `Value not in list`，这是刻意的。
- **PowerShell 内联 JSON 中文化**：`Invoke-RestMethod -Body` 默认编码会把中文弄成 `?`，
  自检脚本用 Python 发请求。

---

- **新 HTML 配旧 JS**：改了页面结构（删了 `#externalModal` 之类），JS 里还在
  `$('#id').addEventListener(...)` —— 元素不存在抛 TypeError，`init()` 就此断掉，后面的绑定全没跑。
  表现是「按钮集体没反应」，而静态资源没错、服务端没报错、截图看着正常。判据：
  `scripts/cache_bust_check.py`（资源 mtime 晚于引用它的页面就是漏了）。
- **`exec_pool.load()` 没配置必须走 `defaults()`**：`normalize({})` 不报错，但会把 endpoints
  洗成空数组，于是 `/api/app-exec/options` 返回 `total=0`、「默认自动勾选」直接失效。
- **后端写完不等于接线完成**：新模块要 `include_router`、静态文件要真的存在、页面要引脚本、
  按钮要指向新组件，四处缺一处就是「代码在库里，线上等于没有」。写完先点一遍。
- **预设数据 ≠ 已验证**：配置文件里的模型清单只是候选，来源字段不许写成 `remote`。

## 24. 与完整版 `storyboard-canvas` 的关系

共用画布 JSON 结构与素材 URL 规则（可互导）；后端独立实现、数据目录与端口（3200）不同。
「只留按钮不接后端 = 点了报 501」等完整对照见 **归档 12 #24**（`docs/history/2026-12.md`）。

## 25. 许可与来源

**核心 Apache-2.0，`examples/` MIT**——判定只有一条：文件在 `examples/` 下就是 MIT，
其余一律 Apache-2.0；新增目录不许发明第三种许可。分层表、选型理由、依赖准入
（MIT/BSD/Apache-2.0/ISC）见 `LICENSING.md`；完整理由与红线（别改回非商业条款、
别加许可头、三处同许可）见 **归档 12 #25**（`docs/history/2026-12.md`）。

---

## 26. 工作日志与旧编号索引

**日志不在这份文件里。** 按批次的实战记录（现场 / 根因 / 修法 / 门禁数字）写到本机私有的 `docs/history/2026-11.md`、
`docs/history/2026-12.md`（**不进版本库、不随开源发布、默认只存本地**），本文件只留「下次动手前必须知道的」。

**实现细节的原文也在 history。** 2026-12-08 做过一次瘦身：各章的「逐字段清单 / 事故复盘 / 实测数字」整段搬进
`docs/history/2026-12.md`，标题是 **`## 归档 N …（原文从 AGENTS.md 搬出）`**（如「归档 13.1」「归档 17」）；
本文件保留**节号与判据句**（代码注释里的 `AGENTS N.M` 靠节号定位，节号不许改）。要查某个规矩的来历、边界或踩坑细节，
去 history 按 `归档 N` 找同名标题。**一份资料只有一个真相源**：判据在 AGENTS、来历在 history，两边别对抄。原文件 10888 行里 85% 是日志，开头那句「改代码前先读完」在 800KB 面前是空话——作为项目上下文注入会被截断，契约部分等于靠运气被读到。

- **新写一笔日志**：加到本机私有日志 `docs/history/2026-11.md` 顶部（按日期倒序），格式照旧 ——
  现场、根因、修法、边界、门禁用例号。**如果结论改变了某条规矩，同时改本文件对应小节**，
  别只写日志。日志里别贴用户原话、内网地址或网盘链接。
- **R3 说的「改共用基线要登记」**，登记处从原 §4.4 改成 `docs/history/`（同上）。
- 下面这张表是**旧编号 → 新位置**：代码注释、issue、历史提交里引用的旧号都能查到。标「归档 4.x」的表示该条已进本机私有 history，去那里按同名标题找。

```text
0→1             0.1→2           1→3             2→4             2.1→4.1         2.2→4.2         2.3→4.3         2.4→4.4         2.5→4.5         2.6→4.6
2.7→4.7         2.8→5           3→6             4→7             4.1→7.1         4.2→7.2         4.3→7.3         4.5→7.4         4.6→11.1        4.7→26#4.7
4.8→11.2        4.9→13.1        4.10→13.2       4.11→13.3       4.12→14         4.16→13.4       4.21→23         4.22→8.1        4.23→9.7        4.24→9.3
4.25→9.4        4.26→10.1       4.27→9.6        4.28→10.2       4.29→10.3       4.30→13.5       4.31→9.5        4.32→9.9        4.34→15.5       4.36→9.4
4.55→18.3       4.59→13.6       4.60→13.7       4.61→20.1       4.62→19.1       4.63→20.2       4.64→20.3       4.65→20.4       4.66→20.2       5→12
5.1→12.1        5.2→12.2        5.3→15.4        5.4→15.5        6→15            6.1→15.1        6.2→15.2        6.3→15.3        7→21            8→22
9→23            10→24           11→25           12.1→16.1       12.2→16.2       12.3→16.3       12.4→16.4       12.5→16.5       13.1→17.1       13.2→17.2
13.3→17.3       13.4→17.4       13.5→17.5       13.6→17.6       13.7→17.7       13.8→17.8       13.9→17.9       13.10→17.10     13.11→17.11     13.12→9.1
13.13→9.8       13.15→10.4      13.16→8.2       13.17→8.3       13.19→9.2       13.40→18.1      13.42→18.2
```

纯归档条目（只进本机私有 `docs/history/`，现行小节里没有的）不逐条列表了：原号 4.4、4.13–4.15、4.17–4.20、4.33、4.35、4.37–4.54、4.56–4.58、12、12.6+、13.14、13.18、13.20–13.61 —— 去 history 按同名标题找（如 `4.4→26#4.4`）。

---

## 27. 技能包（外部规则库进运行数据）

一套创作规则库动辄上百 KB，而技能正文进上下文的预算只有 `agent_pipelines.SKILL_IN_CONTEXT`（几百字）：
整段拼进去会被截成残稿，模型照着残段自由发挥，比没有技能更糟。所以技能包与「提示词技能」是**两层**，别混：

| 层 | 位置 | 进不进上下文 |
| --- | --- | --- |
| 提示词技能 `prompt_skills.py` | `data/prompt-skills/*.md`，单份 SKILL.md，正文有 `MAX_BODY` 上限 | 进（整段） |
| 技能包 `skill_packs.py` | `data/prompt-skills/packs/<pack_id>/`，多文件规则库 | **只进索引**，正文按页现读 |

七条规矩：

1. **只装文本**：`.md` / `.txt` / `.json`；包里的脚本一律不装、不执行（R6）。第三方可执行代码不进运行数据，
   装进来也只是「看起来能跑」的假入口 —— 需要机检就走我们自己的 `h3.lint`，不跑包内脚本。
2. **只读原文，不做摘要**：`read_page` 只切页，一字不改。摘要会漂移，漂移的摘要排在原文之前比没有更糟。
3. **游标绑内容指纹**：`<offset>:<sha256 前 12 位>`，文件改过立刻 409，不会把两版内容拼成一页。
4. **路径安全**：`..`、绝对路径、盘符、符号链接越界、非白名单扩展名一律拒并给能照着改的中文原因；
   zip 复用 `import_guard._safe_member`，**非法路径直接拒绝**而不是静默跳过（与导入沙箱同口径）。
5. **只增不毁**：卸载 = 移进 `.trash/`；覆盖安装时旧包也进回收站；同名已装且没带 `replace` 回 409（R2）。
6. **上限**：600 个文件 / 16 MB / 单文件 1 MB；单文件超上限不整读（R8）。
7. **入口技能 = 该技能目录下文件最多者**（总控通常最重）；索引每包只占一行、**整行取舍**，
   宁可少一个包也不把一行切成半句（上限 `MAX_INDEX_CHARS`）。

接口与接线：

- HTTP 六条：`GET /api/prompt-skills/packs`、`POST /api/prompt-skills/packs`（`{source_dir, pack_id?, replace?}`）、
  `POST …/upload`（zip，解压丢 `run_in_threadpool`，R7）、`DELETE …/{id}`、`GET …/{id}/files`、
  `POST …/{id}/read`（`{path, cursor?, limit?}` → `content/offset/chars/complete/next_cursor/sha256`）。
- 协议工具两个：`skill.files` / `skill.read`，登记在 `agent_protocol`（LABELS / CANVAS_TOOLS / TOOL_ARGS / TOOL_USAGE）、
  `agent_store.TOOL_GROUPS`（都是 `read`）、`canvas-agent.js` 的 `runTool` 与 `global-agent.js`。
  **走协议工具、不进服务端工具表** —— 不扩大 MCP 对外暴露面（§9.7）。
- 索引注入：`routes_agent._with_skill_packs()` 把 `index_doc()` 拼进上下文，读盘放 `asyncio.to_thread`（R7）；
  判重靠 `skill_packs.INDEX_HEAD`，这个字符串**只定义一处**（两边各写一份必然失配，失配的表现是这段被拼两遍）。
- 包在 `data/` 下，**不入库**（R1）；装包不写仓库、不改 `.env`、不碰画布数据。

用例：`tests/test_skill_packs.py`（20 条：只装文本不装脚本、frontmatter、分页拼回一字不差、游标失效、
路径穿越 / 绝对路径 / 盘符 / 符号链接 / 脚本扩展名被拒、zip 文本过滤与穿越拒绝、索引不给正文、卸载进回收站）。

### 27.1 源目录与换包

- **源目录约定 `<SIMPLE_HOME>/skill-sources/<名字>/`**（`skill_packs.source_root()`）：上游规则库 clone 在这里，能 `git pull`、能自己改。
  已装包是**只读快照**，别手改（手改内容会随下一次覆盖进回收站，且说不清装的是哪一版）。
  `SIMPLE_HOME` 未设时它落在仓库根，所以 `skill-sources/` 与 `data/` 同类：**进 `.gitignore`、进根目录白名单、不入库**（§4.8）。
- **源只给下拉**：`GET /api/prompt-skills/packs` 回 `packs` + `source_root` + `sources`（源目录下的子目录）。
  界面不许让人手打本机路径 —— `source_dir` 能读本机任意目录的文本，路径由后端枚举更安全。
- **换包两条路，语义一样**：`POST /api/prompt-skills/packs`（`{source_dir, pack_id?, replace?}`）与
  `POST /api/prompt-skills/packs/upload`（multipart：`file` + `pack_id` + `replace`）。同名未带 `replace` 一律 409；
  带了就覆盖，旧版整包进 `.trash`。zip 的 `pack_id` 留空时取 zip 顶层目录名。
- **生效时机**：索引每次对话现读，**新会话**立刻看到新包；进行中的会话上下文里那段索引不刷新（`INDEX_HEAD` 判重），
  正在分页读的文件换包后旧游标 409（指纹变了）。换完包建议新开会话。
- **回滚**：`packs/.trash/<id>.<时间戳>/` 搬回 `packs/<id>/` 即可（还没有恢复接口）。

### 27.2 只收标准技能包（Agent Skills）

**判定 != 安装**：规则在 `app/skill_standard.py`，`skill_packs._install` 先判后写 —— 不合格的包**一个字节都不落盘**。
两件事分开是为了不让「装包方便」慢慢放宽判据。

判定口径（与开放标准一致，别再自己发明）：

1. **技能 = 一个目录**，目录里必须有 `SKILL.md`；**包根目录直接放 `SKILL.md` 不算技能**。
2. **目录名 = frontmatter 的 `name`**：1–64 字符，只用小写字母、数字、连字符；不能以连字符开头或结尾，不能连写两个。
3. **`description` 必填**，非空、≤1024 字符；`compatibility` 给了就 ≤500。
4. 正文（frontmatter 之后）不能为空；同一包里 `name` 不能重复，`name` / `description` 不能写两遍。
5. **未知顶层字段一律忽略**（标准要求向前兼容，各家扩展字段与嵌套 `metadata:` 不许判死）。

三条不许破的：① **不改写包内任何文件** —— 装进来的目录与源目录逐字节一致，这是「拷给别的 AI 也能用」的前提；
② 不合规回 **422** 并一次列全问题（`PROBLEM_LIMIT=6`，其余折叠成计数），**别只报第一条**；
③ 拒了就**不许留半成品**目录（先判定，后落盘）。

示例在 `examples/skill-packs/`（`minimal/` 单技能、`suite/` 总控 + 子技能、`README.md` 写清口径）。
**示例自己必须合规**：`ExamplesTests` 每次都把示例当包判一遍、真装一遍 —— 示例腐烂比没有示例更糟。
本机 `skill-sources/` 里的真包也进用例（`test_real_upstream_packs_are_standard`），改判定前先想清楚会不会把真包拦在门外。

