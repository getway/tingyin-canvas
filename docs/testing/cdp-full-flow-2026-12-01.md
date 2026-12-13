# CDP 全流程测试报告 · 2026-12-01

- 版本：v0.2.41（仓库 dev，HEAD `bfb66bc` 之前的工作区 + 本次新增探针）
- 方式：`scripts/cdp_full_flow.py`，隔离 HOME + 随机端口 + 假执行器，CDP 真开 Chromium
- 结果：**46/46 PASS，0 FAIL，0 SKIP**
- 原始证据：`data/tmp/cdp-full-flow-20261201-022018/`（report.json / report.md / 4 张截图）

## 覆盖范围

| 分组 | 项数 | 内容 |
|---|---|---|
| 页面可达 | 19 | 18 个页面逐个打开，验标题、正文、无 console error / JS 异常 |
| 画布全流程 | 17 | 首页 → 新建画布 → 工具栏/双击建节点 → 默认模型 → pill → 参数三胶囊 → 模型菜单 → 生成 → 产物落节点 → 保存刷新 → 双击菜单 |
| 周边能力 | 10 | 导出导入接口、设置关于、主题切换、任务中心/渠道/应用/模型目录接口 |

## 关键结论

1. **最近修复没有回退**：新节点默认模型是 `qwen21-turbo-t2i`（目录默认），底栏 pill 显示
   「Qwen2.1 Turbo 九步｜生图」，模型菜单选中后 `imageModel` + `workflow` 一起写回。
2. **比例修复生效**：参数弹层九个比例档齐全，点 `16:9` 后节点 `aspectRatio` 同步为 `16:9`；
   数量点 `2` 后 `imgCount=2`。
3. **生成闭环通**：提交 payload 带 `type=builtin/qwen21-turbo-t2i` 与 `workflow_json`，
   产物回到节点，保存刷新后节点数/参数/提示词都在。
4. **无 JS 异常**：全流程 console_errors 与 exceptions 均为空。

## 甄别过的 4 个“假 FAIL”（不是产品 bug）

第一次跑到 43/46，3 个 FAIL；第二轮修断言后 45/46，最后 1 个也是探针问题。逐条复现确认：

| 现象 | 真因 | 处理 |
|---|---|---|
| 参数弹层超时打不开 | 探针直接改 `state.nodes` 删临时节点，绕过 `canvas_store`，dock 的 `ndState.host` 指向已删节点 | 探针把双击建节点移到最后，不再中途改数组；产品无问题 |
| 生成 payload 断言 `model_id=None` | 画布走旧契约，模板名在 `type`，本来就没有 `model_id`（见 `gen_api.submit` 注释） | 断言改查 `type` / `workflow_json` |
| 关于页找不到安装包区块 | 区块在 `#smDist`，不在 `#smAbout`；隔离 HOME 用仓库占位配置，没有 latest 版本 | 断言改查 `#smDist`，验结构不验版本 |
| 任务中心接口 404 | 真实路径是 `/api/task-center/tasks` | 断言改对路径 |

这四个坑已写进 `AGENTS.md` §6.2，以后写 CDP 探针不用再踩。

## 本次未覆盖（下次补）

- 真 ComfyUI 出图（本探针用假执行器，由 `live_comfy_check.py --gen` 覆盖）
- 视频/音频节点的生成闭环与锚点接续
- 右键菜单两级结构、滑动对比、扩图拖拽（已有单点脚本 `cdp_img_menu_check.py` 等，未并入全流程）
- 真实 LLM 的技能扩写、剧本产线（计费，按需单独跑）
- UI 导入导出（本次只验接口；e2e 已覆盖 UI 路径）

## 后续测试注意

1. **FAIL 先分两类**：产品 bug vs 探针过时。单独复现该步骤能过 = 探针问题；单独也挂 = 产品问题。
2. **别直接改 `state.nodes`**：删节点走真实路径，否则 dock host 失联，假 FAIL 一堆。
3. **点击是 toggle**：点 pill 前先确认弹层是关的。
4. **断言查真实契约**：画布旧契约 vs 应用窄接口字段不同；接口路径以路由声明为准。
5. **隔离环境**：临时 HOME + 随机端口 + 假执行器；不碰用户画布，不连真 ComfyUI，不计费。
6. **每次前端改动后**跑 `cdp_full_flow.py`；动模板/目录/权重再跑 `live_comfy_check.py --gen`。
