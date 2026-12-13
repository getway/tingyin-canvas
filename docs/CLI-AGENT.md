# 本机 CLI agent 接入（规划）

> 状态：**阶段 0 与阶段 1 已实施**（2026-12-08），阶段 2 仍是规划。
> 实测数据来自 2026-12-08 本机 `codebuddy` v2.190.0，未登录态。
> 与 [`MCP.md`](MCP.md) 的关系：MCP 那条是「外面的 AI 连进画布」，本文是「本机 CLI 当对话引擎驱动画布」，
> 两条共用同一批工具，互不依赖。

## 1. 先分清是谁驱动谁

「接入 agent」在本仓库有两个方向，成本差一个数量级：

| 方向 | 谁在说话 | 画布侧要改什么 | 成本 |
|---|---|---|---|
| **A. CLI 在终端，画布是被操作方** | 用户在终端跟 CLI 聊 | 零代码，只登记 MCP | 今天可验 |
| **B. CLI 在画布侧栏，当对话引擎** | 用户在画布侧栏聊 | 新增 provider + 放开前端 type | 约 250 行 |
| **C. 同上，但走 ACP 双向** | 同上，带逐条审批 | 新增 ACP 客户端 | 约 700 行 |

A 不需要仓库认识这个 CLI；B/C 需要。**先做 A，它能独立成立，也是 B/C 的工具通道前提。**

## 2. 已核实的事实（2026-12-08 实测）

| 项 | 结论 |
|---|---|
| 版本 | `codebuddy` v2.190.0 |
| 安装位置 | npm 全局装进了 WorkBuddy 自带 Node 的 bin（`~/.workbuddy/binaries/node/versions/<ver>/`），**可能随宿主升级被清掉** |
| 配置目录 | 默认 `~/.codebuddy`，已被桌面端占用（`codebuddy.db`、`ide-acp/*.json`、`mcp.json` 空表） |
| 隔离 | `CODEBUDDY_CONFIG_DIR` 生效；隔离后 `-p` 直接回 `Authentication required. Please use /login` |
| MCP 登记 | `mcp add -t stdio\|sse\|http`、`-H` 自定义头、`add-json`；`mcp.json` 与 `mcpServers` 格式同构 |
| headless | `-p/--print` + `--output-format text\|json\|stream-json`，`--include-partial-messages` 给真增量 |
| 授权 | `-y/--dangerously-skip-permissions`（HIGH/CRITICAL 仍会问）、`--allowedTools`、`--disallowedTools`、`--permission-mode` |
| 单向注入 | `--append-system-prompt`、`--strict-mcp-config`、`--mcp-config`、`--session-id` |
| 双向 | `--acp`（stdio ndjson）、`--acp-transport streamable-http`、`--serve`（REST + ACP over SSE） |

**登录态是隔离的代价**：桌面端的登录在 `~/.codebuddy` 里，但**桌面端登录与 CLI 登录不通用**——
2026-12-08 实测：不设 `CODEBUDDY_CONFIG_DIR`（即直接共用桌面端那份目录）同样回
`Authentication required`。CLI 必须自己 `/login` 一次，这一步只能用户本人在终端做。

**headless 的三条反直觉行为**（都是实测，不是推测）：

| 情况 | 表现 | 后果 |
|---|---|---|
| 未登录 + `--output-format text` | 认证错误写进 **stderr**，stdout 空，**退出码仍是 0** | 用退出码判成功会误判 |
| 未登录 + `--output-format json` | 回一条 `{"subtype":"success","is_error":false,"result":"","duration_ms":28}` | **假成功**：看起来成功，其实没调模型 |
| 未登录 + 带 `--append-system-prompt` 且经 `cmd /c` | stdout / stderr **双空**，退出码 0 | 连错误原文都没有 |

第三条后来查明了根因，**不是认证被吞，而是参数被 cmd 截断**（2026-12-09）：

> npm 的 `.cmd` 是批处理，`cmd.exe` 在**换行**处断行。`--append-system-prompt` 的值是多行的
> （角色 + 画布上下文 + 工具规则），经 cmd 只剩第一行，**后面的用户 prompt 整条丢失**。
> 一次实测：同样一条命令，单行 system 回认证错误，多行 system 双流皆空。

修法：`cli_agent._node_entry()` 从 shim 里把 node 脚本取出来**直接跑 node**，绕开 cmd
（同时也就绕开 cmd 的引号/`%` 规则）。壳里看不出 node 入口时才退回 cmd，这时把换行折成
单行（`_fold`）并放弃多行格式。顺带修了另一处：`shutil.which` 可能回正斜杠，而 cmd 把 `/`
当开关，混合分隔符会变成「系统找不到指定的文件」—— `exe_path()` 统一 `normpath`。

无登录态也能验的部分（2026-12-09 用桩进程真跑）：拼参数 → 起进程 → 解析 → 流式 →
SSE 正文 / `step` 事件 → 回传 `tool_results` 续跑出结论，七项全过。

所以 `cli_agent.py` 用 `text` 格式，并把失败判断集中在 `failure_message()`：
先认认证错误，再看有没有 stderr 原文，最后一条兜底也要说出下一步（去 `/login`）。

## 3. 阶段 0：终端直连（零代码）

画布本来就是一台 MCP 服务器（`app/mcp_server.py`，34 个工具：13 磁盘 + 21 实况），
并且 `scripts/listening_bridge.py config` 打出来的就是 `mcpServers` JSON —— 与 `mcp.json` 同构，键都不用改。

1. `npm install -g @tencent-ai/codebuddy-code`（需 Node 18.20+）。
2. 设置 → 常规 → MCP 服务：确认已开启、允许写、复制令牌。
3. 把 `python scripts\listening_bridge.py config` 的输出并进 `~/.codebuddy/mcp.json`；
   HTTP 那条要么用 `mcp add -t http -H "Authorization: Bearer <令牌>" canvas <地址>`，要么直接写 JSON。
4. 终端跑 `codebuddy`，说「读一下当前画布有几个节点，把三个分镜改成竖屏」。

- 实况工具会推给**正开着的那一屏**，改完立刻在屏幕上看见；没开页面就明确报「没有已连接的画布页面」，
  不会退回去改文件假装成功（见 [`MCP.md`](MCP.md)）。
- 画布这边**不知道也不关心**这个客户端是谁，所以不触碰 2026-12-07「助手运行方式只留内置本地代理」那条拍板。

验收：终端一条指令 → 屏幕上节点真的多了/变了。**接口 200 ≠ 效果对**，必须看屏幕。

## 4. 阶段 1：侧栏选它当引擎（已实施，2026-12-08）

### 4.1 落点

- `app/agent_providers/cli_agent.py`（新增）：命令拼装 + 输出解析 + 失败话术 + 超时。
- `app/agent_providers/__init__.py`：`PROVIDERS` 加 `cli-agent` / `cli_agent` 两条，
  `stream()` 与 `test()` 各加一个分支，未知类型的报错文案跟着更新。
- `app/agent_vendors.py`：`_local_cli_card()` 一条数据（`agent_type: "cli-agent"`），
  前端靠 `agent_type` 自动渲染，**没有一个地方按厂商 id 写分支**。
- `static/js/settings-modal.js`：新增 `AG_MODE_CLI`，`collectAgentForm` 加一个 cli 分支
  （不提交地址 / Key / 模型名）；`agGuessPick` 按 `type === 'cli-agent'` 认回那张卡。
- `static/js/canvas-agent.js`：`isCliKind()` + 回落逻辑放行 `cli-agent`，表单按运行方式
  切换文案并隐藏地址块（CLI 没有地址可填）。
- 这三处正是 2026-12-07「运行方式只留内置本地代理」的实现，本次放开是有意的：
  **运行方式从一种变成两种**，登记在 AGENTS §19。

### 4.2 命令形态（已实现）

```text
codebuddy -p --output-format text
  --tools ""            ← 工具定义都不下发（2026-12-12 加，见 §4.6.2）
  --disallowedTools Bash,BashOutput,KillShell,Read,Write,Edit,MultiEdit,NotebookEdit,Glob,Grep,WebFetch,WebSearch,Task,TodoWrite,ExitPlanMode
  --append-system-prompt <角色 + 画布上下文 + 工具规则>
  <历史摘要 + 本轮消息>
```

**关键取舍：不给它工具，也不挂 MCP。** 画布的工具必须在浏览器内存里执行
（见 `routes_agent._event_stream` 的注释），子进程改了用户看不到。所以 CLI 只当大脑，
按现有 `agent-tool` 围栏输出，工具循环、审批卡、step 事件、前端执行器全部沿用原链路。

由此带来两个好处：不需要 `--dangerously-skip-permissions`（R6 完全不用放宽），
也不需要 `--allowedTools` 放行任何东西 —— `--tools ""` 是「它没有手」，
`--disallowedTools` 是把这句话再说明白一遍（双保险：旧版 CLI 不认 `--tools` 时仍有禁用清单）。

- 历史不复用 CLI 会话：每轮独立进程，历史拼进 prompt（与 `agent_threads` 的落盘事实单一来源）。
- 模型名不传：`--model` 塞一个 CLI 目录里没有的名字会直接报错，比「用默认」更糟。
- 输出按固定块长切给前端，复用现有打字机渲染（与 `codex_stream` 同一手法）。

### 4.3 Windows 拉起

npm 装的是 Node 包，入口是 `.cmd` shim，`create_subprocess_exec` 直接拉会 `WinError 193`。

**不要用 `cmd.exe /c <shim>`**（第一版这么写，是错的）：`cmd` 会在换行处断行，多行的
`--append-system-prompt` 会被截成第一行，后面的用户 prompt 整条丢失，表现为双流皆空、
退出码 0。现在的做法是从 shim 里取出 node 脚本**直接跑 node**（`_node_entry`）；
只有看不出入口时才退回 `cmd /c`，并把多行参数折成单行。

另外两处踩过的坑：`shutil.which` 可能回正斜杠，而 cmd 把 `/` 当开关（`exe_path` 统一
`normpath`）；中文 Windows 的 cmd 报错是 GBK，只按 UTF-8 解会变乱码（`_decode` 先 UTF-8
后 GBK）。

### 4.4 找不到命令 ≠ 没装（2026-12-09）

npm 全局装的命令**只落在「装它的那个 node 的 bin 目录」**里。自带 node 的宿主（本项目
当前就是）把这个目录放在自己的私有路径下、**并不写进用户终端的 PATH**，于是出现最难解释的
一种现象：用户在终端敲 `codebuddy` 报「无法识别」，但文件就在磁盘上（实测 2.190.0 就在
`…/node/versions/<ver>/codebuddy.cmd`，用完整路径能正常跑）。

所以 `exe_path()` 不能只靠 `shutil.which`，顺序是：

1. 显式路径：`agent.exec` → `TINGYIN_CLI_AGENT`（配了完整路径就直接用，不再被同名命令抢走）；
2. `shutil.which`（PATH，含 PATHEXT 的 `.cmd`）；
3. `_bin_dirs()`：`TINGYIN_CLI_AGENT_DIRS`（`sysenv.split_paths` 解析）+ npm 全局 bin 的
   常见落点（`%APPDATA%\npm`、`Programs\nodejs`、`~/.npm-global/bin`、`~/.local/bin` …）。

**机器相关的目录只进 `.env`，不进代码**（R13）：宿主自带的 node bin 目录写在本机 `.env`
的 `TINGYIN_CLI_AGENT_DIRS` 里，宿主升级换版本号时改那一行即可。

### 4.5 为什么不把 CLI 打进包里

「装好包即用、不碰终端」听起来是把 CLI 随包分发，但这条路走不通，三条硬约束：

- **许可**：它是第三方闭源包，本仓库要开源分发，无权把它放进发布集（R5 依赖白名单 + §4.1）；
- **运行时**：还要求一个 Node 解释器（几十 MB），与「不加前端构建链 / 不膨胀」（R10/R11）冲突；
- **版本漂移**：它自带自动更新，打进包的版本会和用户真实在用的版本对不上，出问题无法复现。

替代方案就是 4.4：**一条命令装 + 服务自己找得到 + 界面说清状态**。设置页在选择「本机 CLI」
时会把检测结果直接写在小字里（`已检测到可执行文件` / `未检测到：先跑 npm install -g …`），
鼠标悬停能看完整路径 —— 状态来自 `providers.describe()`，补在接口层，厂商数据表保持纯数据。

### 4.6 验收

- 单测 `tests/test_cli_agent.py` 26 条，锁三条契约 —— 不带 `--dangerously-skip-permissions`、
  未登录不能被当成正常正文、**多行 system prompt 必须原样进进程**；
  进程级 `tests/test_cli_agent_proc.py` 3 条，真起子进程把 argv 读回来对账
  （非 Windows / 没装 node 时自动跳过）。
- 桩进程端到端（2026-12-09 已验）：假 CLI 跑通「拼参数 → 起进程 → 解析 → 流式 →
  SSE 正文 / `step` → 回传 `tool_results` 续跑」，7 项全过；`step` 标签是服务端本地化的
  「读取画布统计」，说明复用的是原工具链。
- 画布界面（2026-12-09 已验，真浏览器）：桩助手测通后进助手下拉 → 发一句 → 画布执行
  `canvas.stats` → 步骤卡 1/1 → 结论「这张画布上有 2 个节点」进消息区，零 JS 报错。
  顺带确认一条既有规则：**没测通的助手不进对话下拉**（未登录的真 CLI 只出现在设置里，
  带失败原因），所以界面上不会出现「选得中但注定失败」的助手。
- 真链路（**2026-12-09 用户登录后已打通**）：
  `/api/agents/<id>/test` 回 `{"ok": true, "latency_ms": 10529, "preview": "正常"}`；
  同一助手发一条，SSE 回 `text: "2，画布上有一个图片节点和一个视频节点。"`。
- **画布浮窗闭环（真 CLI，不是桩）**：下拉里选中本机 CLI → 发「先调用 canvas.stats 工具确认，
  再回答画布上有几个节点」→ 步骤卡 `执行过程 1/1 读取画布统计 …已完成` → 结论
  「2 个节点（画布 tmp-upscale-check，另有 1 条连线）」，零 JS 报错。**围栏没被当成正文贴出来**，
  说明真 CLI 的围栏能被画布解析并执行。
- 顺带确认一条既有规则：**没测通的助手不进对话下拉**（未登录的真 CLI 只出现在设置里，
  带失败原因），所以界面上不会出现「选得中但注定失败」的助手。
- 耗时口径：**冷启动一轮约 10 秒**（起一个 CLI 进程 + 模型侧一轮）；轮询与超时按这个量级设。
  常驻会话落地后同会话续轮降到 1.4 秒，见 §4.7。

### 4.7 常驻会话：为什么慢、怎么快的（2026-12-09 实测，已实施）

现象：一条消息要 10 秒上下，带工具循环的一句话要 40 秒。用户问「为什么这么慢」。

**拆账**（同一个问题「只回一个字：好」，同一套命令行）：

| 场景 | 实测 |
| --- | --- |
| `--help`（只起进程、不连模型） | 2.2–2.3s |
| 进程初始化 + 鉴权（无 prompt） | 3.8s |
| 现状一轮（1931 字系统提示） | 9.8 / 10.4s |
| 去掉系统提示 | 9.1s（只省 0.75s） |
| 换「快」模型 | 8.1–12.3s，波动比收益大 |

结论：**不是提示词长，也不是模型慢，而是每轮都新起一个 node 进程**；工具循环每回传一步
再起一个（3 步 ≈ 4 个进程 ≈ 40s）。

**修法**：`--input-format stream-json` 常驻一个进程连续喂多轮（`cli_session.py`）。

```
第 1 轮  9.53s（含启动）
第 2 轮  1.40s ← 同一进程，只剩模型往返
```

约定（改动前先读 `cli_session.py` 的头注释）：

- 一个 `(画布 × 助手 × 模型 × 系统提示指纹)` 一个进程；同进程同时只跑一轮（串行锁）。
- 系统提示在进程启动时定死，所以**画布上下文改走每轮的用户消息**（`cli_prompt.warm_text`）；
  首轮补历史，之后不再重喂（进程自己记着）。
- 超时 / 进程退出 → 自己退池，调用方重建（新进程带历史）并重试一次。
- 空闲 10 分钟回收、最多常驻 4 个；每进程约 320MB（实测 RSS）。
- `TINGYIN_CLI_AGENT_WARM=0` 回落到每轮一进程的老路径（输出格式一致，只是慢）。

### 4.7.1 预热与真流式（2026-12-09 实测，已实施）

**慢的那 10 秒只在第一轮。** 同一进程连跑三轮：

```
第 1 轮  首字 9.82s  收尾 9.97s     ← 进程启动 3.8s + 会话初始化 + 模型首答
第 2 轮  首字 1.33s  收尾 1.48s
第 3 轮  首字 1.43s  收尾 1.77s
```

所以「首字 2~3s」这个设想是错的：硬件与上游都不是瓶颈，**瓶颈是那一次性的会话初始化**。
唯一有效的办法是把它挪到用户打字期间 —— 打开面板时发一次预热（`POST /api/agents/prewarm`
→ `cli_warm.prewarm`，用一次极小的模型调用把那轮跑掉）。经真实服务实测：

```
不预热，第一句：          首字 7.49s  整轮 7.68s
预热之后第一句：          首字 1.94s  整轮 2.11s
紧接着第二句：            首字 2.00s  整轮 2.15s
```

**真流式**：常驻命令加 `--include-partial-messages`，`Session.turn_stream()` 只认
`content_block_delta/text_delta`（思考块 `thinking_delta` 必须丢掉，否则内部草稿会打到正文），
SSE 逐块转发。实测 344 字的回答分 88 块到达、首字 2.64s；短答（一两个字）只有 1 块，
那是模型本来就没吐几块，不是流式没生效。收尾用 `_tail()` 按公共前缀补差，**不要整段重发**。

代价与边界：预热花掉一次极小调用（`TINGYIN_CLI_AGENT_PREWARM=0` 可关）；预热那一轮
**不算「发过历史」**（`Session.history_sent` 单独记），否则用户接着的第一次提问会丢上下文。

### 4.6.1 登录成功后仍报「未登录」的根因（2026-12-09，最易误判）

现象：用户已经在终端 `/login` 成功、CLI 日志里有 `remote config became loadable (first login)`，
但服务侧 `/test` 仍回「命令行 agent 还没登录」。

根因不是登录没生效，而是**服务进程继承了宿主注入的会话变量**：`CODEBUDDY_CREDENTIALS_IN_MEMORY=1`
（宿主给自己 agent 的子进程设置的一整套 `CODEBUDDY_*`），CLI 据此**不读盘上的登录态**。

验证方式很直接：`env -u CODEBUDDY_CREDENTIALS_IN_MEMORY codebuddy -p "…"` 立刻回正文。

修法是 `cli_agent._child_env()`：剥掉全部 `CODEBUDDY_*`，**只留 `CODEBUDDY_CONFIG_DIR`**
（用户换配置目录的明确意图），并保留 `DISABLE_AUTOUPDATER=1`（否则运行中改写 shim，
把正在跑的入口换掉）。单测 `CliSpawnEnvTests` 锁这条。

第二层坑：模型维度。默认模型若账号没开通，CLI 回 400（`model [x] is not allowed for user type` /
`service info not found`），此时它会把可用清单一起打出来。`_model_hint()` 把这句翻成
「把助手的『模型』改成这些之一：…」，设置页的本机 CLI 接法因此有一个「模型」输入框
（**留空 = 用 CLI 默认档**）。**不要把任何模型名写成默认值** —— 可用与否取决于账号。

### 4.6.2 卡死 300 秒：模型走了原生工具分支（2026-12-12，已修）

现象：「测试连接 6 秒通过」，真实对话却一直「正在处理…」，5 分钟后报
`命令行 agent 执行超时（300 秒）`。服务端日志显示请求正常进来，CLI 自己的 trace
显示模型 **4 秒就答完了**——慢的不是模型。

**根因是两层叠加：**

1. **提示词自相矛盾，把原生工具调用引出来了。** 系统提示里的 `TOOL_RULE` 说「你没有
   工具，只输出围栏」，但画布上下文尾部拼的工具协议（`dual=True` 的条件式版本）说
   「若已作为函数（tools）下发，就直接发起函数调用」。CLI 进程里工具**定义**仍在
   （`--disallowedTools` 只禁执行、不禁声明），模型于是真的发了一个原生 `Bash` 调用，
   而不是 `agent-tool` 围栏。
2. **桥接层不认识授权请求。** CLI 的工具执行被禁，调用停在权限检查上，CLI 向宿主发
   `control_request`（`can_use_tool`）等授权；`cli_session.turn_stream()` 只处理
   `result` 与正文增量，不回 `control_response`。CLI 等授权、桥接等 `result`，
   互锁到 300 秒超时。

「测试 6 秒通过」没参考价值：测试发的是空上下文短句，**不注入工具协议**，模型没机会
走原生分支。

**修法（三件事一起，缺一都可能回退）：**

| 改动 | 位置 | 作用 |
|---|---|---|
| `--tools ""` | `cli_agent.command()` / `warm_command()` | 工具**定义**从源头摘掉，围栏是唯一出口 |
| fence-only 协议 | `routes_agent._with_tool_protocol(ctx, canvas_id, agent)` | CLI 接法不再拼「直接发起函数调用」那句，其余接法仍 dual |
| `control_request` 兜底 | `cli_session._deny_control()` | 万一还有路径发出原生调用，回 `denied` 让模型看见拒绝原因继续说正文，并记 diag（`agents.cli_control_denied`） |

**配套修了预热脱节**：预热只在打开面板时触发，之后在下拉里换模型不重触发——warm key
含模型，对话那条等于冷启动（每进程约 320MB，还会同时常驻 3–4 个）。现在换助手 /
换模型都会补一次 `prewarm()`（内部有签名去重）。

回归用例：`tests/fixtures/cli_stream_stub.py` 的 `!perm` 针刺指令（发
`control_request`，收不到 `denied` 回包就报错，与真实 CLI 行为一致）；
`test_cli_session::WarmStreamTests`、`test_cli_agent::CliCommandTests::test_tool_definitions_are_removed_at_source`、
`test_cli_agent::FrontendPrewarmTests`、`test_core::AgentAttachmentTests::test_cli_agent_gets_fence_only_tool_protocol`。

排查同类问题的路径（下次再用）：服务端 `data/logs` 找 `chat.error` 的耗时；
CLI 侧 trace 在 `~/.codebuddy/traces/<pid>/`，会话记录在
`~/.codebuddy/projects/<工程名>/`——**模型发的是围栏还是原生函数调用，会话记录里一眼可见**。

## 5. 阶段 2：ACP 双向（约 700 行）

### 5.1 为什么值得

现在 `app/agent_approval.py` 的三层权限（全局模式 → 能力勾选 → 三按钮审批卡）是给
`openai-http` 的本地工具循环用的。ACP 的 `session/request_permission` 与它语义一一对应，
**映射过去前端零改动**：

```text
CLI session/request_permission
   → agent_approval.new_request(agent_id, tool) + bind_event
   → SSE step 事件（携带 pending_info 的 requestId/tool）
   → 用户点「允许一次 / 本会话允许 / 拒绝」
   → POST /api/agents/approval → decide()
   → 回 ACP response（选中项 id / 取消）
```

`acceptForSession` 正好对上 `agent_approval._GRANTS` 的进程内语义（重启即清空，不写盘）。
`tool_call` / `tool_call_update` 映射成现有 `{"type":"step"}` 事件，工具卡片同样零改动。

这是阶段 2 唯一的、也是足够的理由：**不用新写前端，就能把外部 agent 的每一步做成可审的工具卡**。

### 5.2 协议流程（实测参数名）

`codebuddy --acp` → ndjson over stdio：
`initialize` → `authenticate` → `session/new`（带 `cwd` 与 `mcpServers`）→ `session/prompt`
→ 流式 `session/update`（`agent_message_chunk` / `tool_call` / `tool_call_update` /
`session_info_update` / `available_commands_update` / `config_option_update`）→ `PromptResponse`。

- `session/new` 的 `mcpServers` 按 ACP 标准只支持 stdio → 挂 `python scripts/listening_bridge.py mcp`
  （项目已有这条 stdio server，与 HTTP 共用同一份工具表），不要指望 ACP 里塞 HTTP MCP。
- 未知 `_meta` 必须忽略而不是当协议错误（官方文档明确要求），否则一次扩展字段更新就断流。
- 不要给 ACP 加 `--agent multitask` 或 `--multitask`：入口守卫会直接拒，进程非 0 退出。

### 5.3 模块拆分（R11：≤400 行/模块）

| 模块 | 职责 | 预算 |
|---|---|---|
| `app/agent_providers/acp_transport.py` | ndjson 帧收发、请求 id 配对、超时、进程回收 | ~300 |
| `app/agent_providers/acp_agent.py` | `chat_stream` 适配、`session/update` → text/step 映射、权限回调 | ~300 |
| 审批映射 | 复用 `agent_approval`，只加入参转换 | ~40 |

进程生命周期：**每会话一个常驻子进程**，断开/超时回收；Windows 上要显式 `terminate` + 等退出，
否则会留僵尸（`procutil.*` 已有跨平台封装，R13 要求进程操作走它）。

### 5.4 与 2026-12-07 拍板的关系（必须先说清）

12-07 拆掉的是「桌面端 OpenAPI + Token + **轮询** + 审批回传 + 连接器包 + 安装脚本」。
阶段 2 不是把它加回来：

- 传输从「HTTP 轮询」换成「本地子进程 stdio」，少一条网络面、少一套令牌；
- 不引入连接器包、安装脚本、provider 卡；
- 审批那条不是新写的回传链，而是复用**已经存在**的 `agent_approval` + `/api/agents/approval`。

如果用户要的是「侧栏里看到 WorkBuddy 的每一步并逐条审批」，这是唯一正确形态；
如果只是「能对话、能建节点」，阶段 1 就够，不必付这 700 行。

## 6. 红线对照

| 红线 | 这条接入怎么守 |
|---|---|
| R6 安全面不放宽 | 不用 `-y` 作默认；`--allowedTools` 收窄；不给 `--add-dir`；MCP 仍要 Bearer 令牌 |
| R11 模块 ≤400 行 | 阶段 2 拆三个模块；阶段 1 的驱动挂在 `local_tools.py` 同级新文件 |
| R12 不许改测试变绿 | 新类型要有对应用例（对齐 `tests/test_agent_provider_link.py` 的写法） |
| §4.3 命名中性 | 文档与 UI 写「本机 CLI agent」；`codebuddy` 只作为可执行命令名出现，不写成卖点或出处 |
| §2.7 工作区干净 | 调试脚本写 `<SIMPLE_HOME>/tmp`；隔离配置目录放 `data/cli-agent/`（已在 gitignore） |
| R13 不写死平台 | 进程/端口走 `procutil.*`，路径走 `sysenv.split_paths()` |

## 7. 坑清单

1. **装进宿主的 Node**：全局包落在 WorkBuddy 自带 Node 的 bin 下，宿主升级可能清掉 → 启动失败要报
   「没找到本机 CLI，请重新安装」，不能静默空回复。
2. **共用 `~/.codebuddy`**：桌面端在里面有 `codebuddy.db` 与一堆 `ide-acp` 端口文件，共用会串登录态与会话。
   服务侧统一用 `CODEBUDDY_CONFIG_DIR=data/cli-agent/codebuddy-config`。
3. **自动更新**：默认自动升级会让 `stream-json` 字段随版本漂移 → 服务里设 `DISABLE_AUTOUPDATER=1`，
   解析器对未知事件类型一律跳过而非抛错。
4. **字段未实测**：`stream-json` 的事件名与结构官方文档没给，必须先跑一条留档再写解析器。
5. **登录是人工步骤**：隔离目录下必须用户 `/login`；规划里不能假设有登录态。

## 8. 门禁与顺序

1. 阶段 0 真跑一条（屏幕看结果）。
2. 阶段 1：`test_core` + `tests/test_e2e.py` + `test_link` 真连一次。
3. 阶段 2：ACP 断线重连、超时回收、审批拒绝三条负向用例必须先绿，再谈正向体验。
4. 全流程：`python scripts/open_source_check.py`（P0/P1=0）、`cdp_full_flow`（若动了前端）。
