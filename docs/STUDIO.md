# AI 创作台（Studio）规划与一期实现说明

> 状态：一期 MVP + 二期（资产回填/批量队列/题材助手/类型包/合成）+ 集层（多集长篇，§9）+ 短剧配音（§10）+ 短剧后期字幕/BGM（§11）已落地。本文既是规划，也是实现契约：
> 改创作台前先读这里，阶段名 / 锁字段 / skill id 改了要同步本文与测试。

## 1. 产品定位：同一项目，两个视图

| 视图 | 定位 | 擅长 |
| --- | --- | --- |
| **AI 创作台** `/studio` | 标准化流水线 | 从想法/小说/剧本出发，按阶段产出资产与分镜，每步可改、可重跑、可自动化 |
| **无限画布** `/h3` | 自由精修 | 节点级编排、参考图连线、单镜重跑、版本对比、跑片快照 |

两者不是两个产品：创作台项目绑定一张画布，资产/分镜一键同步为画布节点；
画布里改出的产物状态可回读到创作台。用户随时双向跳转，跳转带定位
（项目 → 画布并定位节点；画布顶栏/节点 → 回创作台对应阶段）。

全程 AI 助手持续协助：创作台页面带全局助手入口，打开时注入当前项目 +
当前阶段 + 锁设定作为上下文，助手知道「我们在做哪一步」，而不是从零聊天。

## 2. 流水线阶段

```
立项锁 → 剧本 → 资产 → 分镜 → 生成 → 质检/合成
 lock     script  asset  board  generate  qc
```

| 阶段 | 输入 | 产物（可单独编辑/重跑） | 执行方式 |
| --- | --- | --- | --- |
| 立项锁 `lock` | 想法/小说/剧本原文 | 锁台账：素材来源、题材、画幅、风格锁、目标模型、段缝衔接、时长 | 人工确认（硬门，不许跳过） |
| 剧本 `script` | 原文 + 锁 | 分集/分场剧本（场号、地点、人物、动作、台词） | skill 文本生成 |
| 资产 `asset` | 剧本 + 风格锁 | 角色/场景/道具清单，每项带生图提示词与一致性锚点 | skill 文本生成 → 可逐项生图 |
| 分镜 `board` | 剧本 + 资产 | 镜头表（镜号、景别、运镜、动作、台词、时长、引用资产） | skill 文本生成 |
| 生成 `generate` | 分镜 + 资产图 | 每镜图片/视频任务与产物链接 | 现有 gen 管线（模板/渠道） |
| 质检/合成 `qc` | 产物 + 分镜 | 机检清单结果、合成顺序表 | 规则检查 + 人工确认 |

阶段状态机：`empty → draft → running → done / failed`，另有 `confirmed`
（用户确认锁定）。上游重跑不自动清空下游，只把下游标 `stale`（待复核），
用户决定是否跟着重跑——标准化不等于一改全毁。

### 生成前确认（硬门）

借鉴老李包「五道锁 + I 画风锁」的核心思想并适配听音：**生成前必须确认
整体风格与具体设定**。立项锁未确认时，剧本/资产/分镜/生成阶段一律拒绝
执行并给出缺哪把锁；确认页把题材、画幅、风格、模型、段缝、时长摆在一张
卡上逐项勾选，不提供「一键默认跳过」的暗道（可以有推荐值，但必须用户点确认）。

### 自动化模式

- **逐步确认**（默认）：每阶段跑完停下，用户改完再下一步。
- **全自动**：锁确认后依次跑剧本→资产→分镜→生成，任一阶段失败停在该阶段并报错。
- **单步**：任意阶段单独重跑（改提示词、换 skill、换模型后只跑这一步）。

## 3. 数据模型

项目存运行数据 `data/studio-projects.json`（原子写，软删）：

```json
{
  "id": "…", "title": "…", "source_kind": "idea|novel|script",
  "source_text": "原文", "canvas_id": "绑定的画布 id 或空",
  "locks": {"source": "original", "genre": "", "aspect": "16:9",
            "style": "", "style_prompt": "", "model": "h3",
            "seam": "tail-frame", "duration_s": 60, "confirmed": false},
  "auto_mode": "step|auto",
  "stages": {"script": {"status": "empty|draft|running|done|failed|stale",
                        "content": "产物正文", "items": [], "error": "",
                        "skill_id": "", "updated_at": 0}, "…": {}},
  "created_at": 0, "updated_at": 0, "deleted_at": 0
}
```

资产/分镜阶段的 `items` 是结构化条目（资产：`{id,kind,name,desc,prompt,
image_url,node_id}`；分镜：`{id,no,shot,camera,action,dialogue,duration_s,
asset_ids,prompt,task_id,output_url,node_id}`），正文 `content` 保留模型原文，
条目由解析器从正文提取，用户改条目不回写正文（两份口径以条目为准生成）。

## 4. 与画布同步

- **同步到画布**：资产条目 → 图片生成节点（提示词=资产提示词+风格锁，
  已有图则挂参考图）；分镜条目 → 视频生成节点（提示词经模型适配层组装），
  分镜引用的资产节点连线到镜头节点。节点上写 `studioRef: {project_id,
  stage, item_id, order, no, project_title}` 做映射，重复同步更新已有节点
  而不是复制一排。**长视频默认分节点分组**（2026-12-22）：一个项目一个
  画布分组（`settings.canvasGroups`，确定性 id `grp_studio_<project_id>`），
  同步落位按项目分块（资产一列 + 分镜段序网格，新项目整块落在已有内容
  下方），增量新段只进自己组、已有节点不挪，手动解组后不自动重建；
  排版模板（分类/网格/网络/阵列/区域）收尾按项目分块或收段，
  不把段节点排到其他长视频节点下（`app/studio_canvas_layout.py` +
  `canvas-layout-tidy.js` 长视频分块）。画布上创建长视频（longform）节点
  时对话框可填提示词并可选 AI 辅助扩写/拆段（`app/longform_prompt.py`），
  未配置 AI 给快速配置入口（设置 → AI 助手），不阻断手动创建。
- **回读**：按 `studioRef` 扫画布节点，把节点产物 URL / 任务状态回写条目。
- **同步目标可选**（2026-12-22）：「同步到画布」先弹目标选择——当前
  绑定画布 / 新建画布 / 已有画布列表（`POST .../sync-canvas` 带
  `target_canvas_id` 或 `create_new`，都不带走旧口径）。选已有画布
  即双项目同画布：本项目整块排在已有内容下方、单独成组，重复同步
  幂等更新；同步后项目改绑到所选画布，旧画布节点保留。目标画布
  不存在回 404，不静默新建。
- **互跳**：创作台「在画布打开」→ `/h3?id=<canvas_id>&node=<node_id>`；
  画布顶栏「返回创作台」chip（`canvas-studio-return.js`，判据
  `GET /api/studio/by-canvas/<id>`，普通画布 404 不显示）→
  `/studio?project=<id>`，创作台按深链打开项目。双项目同画布时
  接口 `projects` 列全部项目，chip 点开菜单逐个选，当前选中节点
  所属项目标「当前选中节点」排前面。

## 5. Skills 注册表（后台可配置）

全流程关键点都是可配置 skill：阶段 → skill（提示词模板 + 输出格式要求）。
内置一期 skills 落在代码注册表，用户覆盖存 `data/studio-skills.json`
（启停、编辑模板、恢复默认），设置弹窗「创作台 Skills」栏与创作台内
Skills 面板共用同一份实现（iframe 载入，守 R20）。

一期内置：`novel-to-script`（小说/想法转剧本）、`script-to-board`
（剧本转分镜）、`asset-extract`（资产提取与生图提示词）、`style-lock`
（文生图风格锁组装）、`prompt-adapt`（分镜转模型提示词）、`qc-checklist`
（质检清单）。模板变量：`{source} {locks} {style} {upstream} {item}`，
未知变量原样保留并在保存时提示，不静默吞。

### 提示词适配层

同一镜头描述按目标模型组装，规则写死在适配器并可测：

| 模型 | 组装口径 |
| --- | --- |
| MiniMax H3 | 英文六段式（`subject_definitions` 起），提交前过 `h3_lint`，FAIL 不入队。只走 `builtin/h3-full-single` |
| Seedance | 七段式【主体/动作/场景/光影/运镜/台词/一致性】。不落到 H3 模板；渠道目录没有对应视频模型就拦截 |
| 即梦 | 自然语言长句 + 景别运镜 + 参考图顺序，单段不超过 15 秒 |
| 豆包 | 短句锁定：主体 / 动作 / 景别运镜 / 参考图顺序 |
| Krea2 / Qwen2.1 / MOSS | 生图短句，不跟视频方言混用。生图模型由 `locks.image_model` 决定，默认 Qwen2.1 |

## 6. 一个提示词框

创作台顶部常驻统一提示词框：图片 / 视频 / 音频三模式切换，参考素材挂载
（URL 或已同步资产），参数胶囊（比例、时长、模型），提交走现有
`/api/gen/tasks` 管线。模式切换只换参数面，不丢已输入文本与参考素材。

## 7. 老李 skills 筛选表

来源：`lixiaoxiao9888-create` 的公开仓库（2026-12-18 调研）。原则：
只引入 MIT 许可的；无 license 的只借鉴思路、不抄文本；引入规则做适配改造
（老李包面向 Seedance 投喂且不持有图，听音落到自有模板与画布资产体系），
出处与 MIT 声明记在 `NOTICE`。

| 来源 | 许可 | 处置 | 理由/落点 |
| --- | --- | --- | --- |
| manju-laoli-skill 总控（五道锁+I 画风锁） | MIT | **引入改造** | 立项锁 + 生成前确认硬门（§2） |
| sd-script-engine | MIT | **引入改造** | `novel-to-script` 模板骨架 |
| sd-storyboard-engine | MIT | **引入改造** | `script-to-board`（文武节奏/一镜一动作等判据精简） |
| sd-asset-engine | MIT | **引入改造** | `asset-extract`（角色/场景资产格式、一致性锚点） |
| sd-feed-engine（七段式） | MIT | **引入改造** | Seedance 适配器；H3 用六段式变体 |
| sd-qc-engine（机检 C1~C41） | MIT | **借鉴精简** | `qc-checklist` 只留与听音产物相关的检查项 |
| sd-decision / sd-recon | MIT | **引入改造** | 二期 `topic-advisor` 题材/对标助手 |
| sd-combat / sd-xuanhuan / sd-real | MIT | **引入改造** | 二期类型包 genre-combat/xuanhuan/real |
| forest-laoli-h3 | MIT | **引入改造** | H3 六段式与 H3 全流程口径 |
| short-drama-factory | MIT | 借鉴 | 小说→多集剧本的集结构，二期长篇模式 |
| manju-laoli-custom-packs | MIT | 借鉴 | 定制画风包形态，二期风格包市场 |
| stickman-qcomic-factory | MIT | 不用 | 条漫形态与听音视频定位不符 |
| short-drama-teardown 等无 license 仓库 | 无 | **不用文本** | 只借鉴「拆解爆款」的产品思路 |

注意：老李包的机检脚本（Python）不进听音运行数据（R6：第三方可执行代码
不入库）；只吸收规则文本并改写为听音自己的模板与检查项。

## 8. 分期与验收

**一期（本分支）**：项目 CRUD、立项锁确认、剧本/资产/分镜三阶段文本生成
（走现有助手通道，无模型明确报错）、skills 注册表与后台配置、提示词适配层、
同步画布+回读、一个提示词框、生成阶段逐镜提交、质检清单、助手阶段上下文。
验收：建项目→填想法→确认锁→mock 模型跑通剧本/分镜→同步画布出节点；
无模型时每阶段报错人话且不假成功；单测覆盖状态机/注册表/适配组装。

**二期（已落地，分支 `feat/studio-phase2`）**：
- 资产逐个生图回填：资产卡一键生图/重生（风格锁+类型包规则进提示词，
  模型按立项锁选模板），产物回填缩略图，同步画布节点带图。
- 生成批量队列：项目级队列（`app/studio_queue.py`，状态持久化在项目
  `queue`），资产/分镜共用，并发上限可配默认 1，等待/提交中/生成中/
  完成/失败可见，失败单条重试，全部结束走仙宫云通知渠道 + 前端 toast。
  推进防重复（2026-12-22）：per-project 锁串行化推进，提交前 job 先
  `waiting→claiming` 落盘、提交成功才 `running`，崩溃残留 `claiming`
  不自动重提（记失败指路核对后重试）；队列接口只 kick 后台推进并短等，
  远程慢提交不阻塞接口。
- 画布顶栏回创作台入口（见 §4 互跳）。
- 题材/对标助手 `topic-advisor`：想法/对标 → 题材/受众/卖点/风险，
  写入立项锁草稿，不自动确认（硬门不放松）。
- 类型包 skills：genre-combat/xuanhuan/real 注册进注册表，立项锁
  `genre_pack` 选中后规则自动进文本阶段与生成提示词，停用即不生效。
- 合成：质检阶段合成清单（顺序/时长合计/缺失标记）+ 文本/JSON 导出；
  一键合成接现有 canvas compose（ffmpeg），缺片段或非本地文件如实报错。
未尽：风格包市场、多集长篇（三期）。

**尾帧无缝衔接（2026-12-22，`app/studio_seam.py`）**：立项锁
`seam=tail-frame` 时分镜队列按段序执行——上一段完成后自动抽尾帧落
`assets/output/studio/<项目id>/tail-*.png` 并记录来源段/产物/时间，
下一段等上段尾帧就绪才放行，优先走模板原生 anchor
（`builtin/h3-anchor`，`refs.context`=上段视频，尾部帧钉 latent），
anchor 提交被拒或模型不支持时回落尾帧图占参考图首位+提示词标注续接；
首段正常走资产参考。上段失败则下游如实记失败并写清先重跑上段，
无关段不受阻塞；单段重跑换产物后下游标 `seam_stale`，分镜卡显示
衔接状态（尾帧已挂/待上段/已过期），合成清单带接缝检查提示。
资产生图入队只要求立项锁确认+资产条目，不再要求先完成分镜。

**执行层硬门（2026-12-18 重构）**：skills 模板是规则文本，验收在
`app/studio_gates.py` 机器执行——角色资产必出四视图（正/侧/背全身+
面部特写，场景全景+细节，道具单体），未齐不许进分镜生成；分镜
结构化字段（景别/运镜/站位/动作起止/段缝/资产/台词/时长）逐项
校验，台词按 4.5 字/秒折算，镜数/总时长不超立项锁，不合格打回
模型重写最多 2 次仍不过停在本阶段；质检前置到生成队列入队判据，
生成后 qc 阶段保留复查；剧本成稿自检打回；立项锁非法值明确报错、
题材助手与锁冲突以锁为准并明示；队列提交连接类错误自动重试 2 次，
进度百分比可见。先出 15s 核心人物 demo 确认效果再跑全集。

**三期**：多集长篇模式（集层已落地，见 §9）、团队协作批注、skills
市场（装第三方包走现有 skill_packs 通道）、生成成本预估与预算闸。

## 9. 集层（多集长篇）

一个项目 = 一部剧：立项锁与资产全剧共享，剧本/分镜/生成/质检按集走。
借鉴多集流水线的集结构思路自研（不抄第三方代码）。

### 数据模型

```json
{
  "source_text": "整本原文（全剧）",
  "active_episode_id": "当前集 id",
  "episodes": [{
    "id": "…", "no": 1, "title": "第1集",
    "source_text": "本集原文", "duration_target_s": 60,
    "status": "empty|draft|running|done|failed|stale（派生）",
    "created_at": 0, "updated_at": 0,
    "stages": {"script": {}, "board": {}, "generate": {}, "qc": {}}
  }],
  "stages": {"lock": {}, "asset": {},
             "script": "镜像当前集", "board": "…", "generate": "…", "qc": "…"}
}
```

- canonical 是 `episodes[].stages`；`project.stages` 的
  script/board/generate/qc 镜像当前集（旧 API/旧代码兼容），每次
  mutate 后同步镜像。lock/asset 保持 `project.stages` 项目级共享。
- 集 `status`/`progress` 由集 stages 派生
  （`studio_store.episode_progress`），generate 按分镜产物折算。
- 队列 job 带 `episode_id`：分镜 job 归属某一集，资产 job
  `episode_id=""` 共享。尾帧依赖、harvest 回填、合成清单/导出/拼接
  都只在同集内；画布节点 `studioRef` 带 `episode_id`，节点匹配含集
  防跨集覆盖，分组仍项目级一个组（旧节点无 episode_id 归第一集）。
- 阶段执行按集判上游：script 用集原文，board 用集剧本，qc 用集分镜，
  asset 用当前集（或指定集）剧本提取共享资产；单集时长目标
  `duration_target_s` 进分镜镜数/总时长硬门（仍继承旧锁时长的集随
  立项锁时长走，单独改过的集不动）。
- 上游重跑标 stale 按集隔离：改一集剧本只标该集下游（+共享资产
  待复核），改锁影响全剧，改资产影响各集分镜起。

### 旧项目迁移（幂等）

无 `episodes` 的旧项目在 get/list/mutate 入口自动建第 1 集：
script/board/generate/qc 从旧 `project.stages` 深拷贝，集原文 = 项目
原文，`duration_target_s = locks.duration_s`；queue jobs 缺
`episode_id` 补第 1 集（资产 job 补 `""`）。迁移落盘保证集 id 稳定，
重复进入不重复建集。新建项目自带第 1 集；只有一集时整本原文与该集
原文双向同步，多集后分开维护。

### API

| 接口 | 说明 |
| --- | --- |
| `GET /api/studio/projects/{id}/episodes` | 集列表（含派生 progress）+ 当前集 |
| `POST /api/studio/projects/{id}/episodes` | 新建集（title/source_text/duration_target_s），不自动切换 |
| `PUT /api/studio/projects/{id}/episodes/{eid}` | 改集题/集原文/单集时长 |
| `DELETE /api/studio/projects/{id}/episodes/{eid}?confirm=true` | 删集（需 confirm，最后一集拒绝，删当前集切第一集，该集 queue jobs 一并移除） |
| `POST /api/studio/projects/{id}/episodes/reorder` | `{order:[ids]}` 重排并重编 no 1..n，集合不一致报错 |
| `POST /api/studio/projects/{id}/episodes/{eid}/activate` | 切当前集（镜像随之切换） |
| `POST /api/studio/projects/{id}/source/split` | 整本原文规则切分，见下 |

既有阶段 PUT/run、auto、queue POST、compose-list/export/run、
sync-canvas、readback、shots submit、script/draft 接受 `episode_id`
（payload 或 query），缺省当前集；指定不存在的集回 404。
项目列表带 `episode_count` 与当前集号 `active_episode_no`。

原文切分 `split_source`：`mode=marker` 按行首标记切（`marker` 为空
默认识别「第X集/EP X/Episode X」行，标记行作集题，前言并入第一集）；
`mode=paragraph` 按空行段落、每集 `paragraphs_per_episode` 段
（默认 20）。`append=true` 追加新集不动现有集；`append=false` 仅当
只有一集且该集无剧本/分镜产物时整体替换，否则报错防丢数据。
切不出多段明确报错，不假成功。

### 后续接口预留

字幕/BGM/成本等后续能力挂在集层上，不再改数据模型骨架
（配音已落地，见 §10：音色项目级共享、对白状态挂分镜条目、
job 带 `episode_id` 按集隔离）：

- **集 stages 是挂点**：字幕/BGM 作为新的集级阶段加入
  `episodes[].stages`（如 `subtitle`/`bgm`），与
  script/board 同口径按集隔离、派生进度、标 stale；全剧共享的
  BGM 库放项目级（同 asset 口径）。
- **queue job `episode_id` 是挂点**：新生成类任务（配音、字幕烧录、
  BGM 生成）入队带 `episode_id` 归属集，共享类带 `""`；harvest/
  依赖/重试沿用同集隔离，成本统计按 job 的 episode_id 分集汇总、
  按项目总账，预算闸在入队判据处加。
- 合成按集出片已通，整剧合集导出在 compose 之上按集序串联即可。

## 10. 短剧配音（角色音色绑定 + 对白配音 + 混音）

实现 `app/studio_voice.py`（拆条/绑定/清单/入队计划）+ 队列
`kind="dialogue"`（`app/studio_queue.py`）+ 合成混音
（`app/studio_compose.py`）。借鉴多集流水线「角色音色绑定→逐句配音→
按镜混音」的思路自研，不抄第三方代码。

### 数据模型

```json
{
  "narration_voice": {"ref_audio": "…", "template": "builtin/audio-voiceclone-qwen3", "params": {}},
  "stages": {"asset": {"items": [{"id": "…", "kind": "角色", "name": "林晚",
             "voice": {"ref_audio": "…", "template": "…", "params": {}}}]}},
  "episodes": [{"stages": {"board": {"items": [{"id": "…", "no": 1,
             "dialogue": "林晚「你来了。」",
             "dialogue_audio": {"0": {"speaker": "林晚", "line": "你来了。",
             "url": "…", "status": "done", "error": "", "updated_at": 0}}}]}}}],
  "queue": {"jobs": [{"kind": "dialogue", "episode_id": "…", "item_id": "…",
             "dialogue_idx": 0, "speaker": "林晚", "line": "你来了。",
             "shot_no": 1, "status": "waiting|claiming|running|done|failed"}]}
}
```

- 音色全剧共享（同资产口径）：角色存资产条目 `voice`，旁白是特殊
  角色存项目 `narration_voice`；`ref_audio` 空=解绑（删字段）。
- 配音状态只写分镜条目 `dialogue_audio[idx]`，**不覆盖分镜
  `gen_status`**（视频状态）；台词改过后旧条目与新台词对不上，
  清单按未配处理、混音不取旧音频，提交前核对不一致的 job 明确失败。
- 旧项目无 `voice`/`narration_voice`/`dialogue_audio` 时按未绑/未配
  兼容，不迁移、不报错。

### 对白拆条与估时

分镜 `dialogue` 逐镜拆条，支持 `角色「台词」`、`角色：台词`、
`旁白：…`、一镜多句多说话人（换行/分号分隔、引号+冒号混合）；
纯引号/纯文本台词说话人为空。无台词镜（空/无/无台词）跳过。
时长按约 4 字/秒估算（`est_s`）；一镜台词估时超过镜时长时该句
`over=true` 并给 warning 建议拆镜或精简台词。

### API

| 接口 | 说明 |
| --- | --- |
| `PUT /api/studio/projects/{id}/assets/{asset_id}/voice` | body `{ref_audio,template,params}`；`asset_id="narration"` 为旁白；`ref_audio` 空=解绑，`template` 缺省 `builtin/audio-voiceclone-qwen3`；资产不存在 404、非角色资产拒绝、`ref_audio` 非空须像 URL/媒体路径 |
| `GET /api/studio/projects/{id}/dialogue?episode_id=` | `{episode_id,episode_no,lines:[{item_id,shot_no,idx,speaker,line,est_s,shot_duration_s,over,voice_bound,audio_url,status,error}],unbound:[说话人],warnings:[…],total,done}`（另带 `shot_start_s/start_s/voice_asset_id`，见字幕预留） |
| `POST /api/studio/projects/{id}/dialogue/enqueue` | body `{episode_id,item_ids?,force?}`，返回 queue_status 形态 + `created`；未绑音色说话人列名拦截（不静默默认声）、无对白报错、已 done 非 force 跳过、force 或指定 `item_ids` 重生、活跃任务去重 |
| `POST /api/studio/projects/{id}/compose-run` | body 增加 `audio_policy: keep\|duck\|mute`（缺省 `duck`，非法值报错） |

配音 job 走现有队列 claim/防重复/回收：提交 payload
`{model_id: voice.template, prompt: line, refs: {audios: [ref_audio]},
params: voice.params}`（提交时按当前绑定组装，提交前解绑明确失败）；
harvest 产物优先取 `audios`；失败单条走队列 retry（force 该条，
同镜其它句不动）。旧入口 `POST .../queue {kind:"dialogue"}` 转发
新接口。

### 混音策略

`compose-run` 先按旧链路拼接，再把已配对白（done 且台词未改）用
ffmpeg `adelay` 排到镜起始时间（各镜 `duration_s` 累计，镜内多句
按 `est_s` 顺序）后 `amix` 混入：

| `audio_policy` | 行为 |
| --- | --- |
| `keep` | 原声全量 + 对白 |
| `duck`（缺省） | 原声 `volume=0.25` + 对白 |
| `mute` | 只对白 |

无对白音频时不走混音、行为与旧版一致；对白音频或拼接产物不是
本机文件时明确报错。混音产物落 media output 目录，`compose_url`
记录混音后成片（返回另带 `base_url/audio_policy/dialogue_tracks`）。

### 字幕时间轴预留

`lines` 每条带 `shot_start_s`（镜起始，由各镜 `duration_s` 累计）
与 `start_s`（镜起始 + 镜内前句 `est_s` 累计）及 `est_s`，后续
字幕生成直接复用这条时间轴（`start_s` 起、`est_s` 长、文本
`line`），不再改数据模型骨架。

## 视频工坊

在创作台顶部展开「视频工坊」。没有助手模型时，点「本地组装指令」预览并复制，素材留在当前浏览器。从「分镜与视频分段」开始，填写时长、画幅和剧情，生成文字草稿。检查场次时码，再点「作为下一步素材」，改选「站位草图与首尾帧」或「通用视频自然语言稿」。只把单个目标镜头的正文填入上方提示词框。生成图片、音频或视频需另行提交。

- 工坊有 14 个可独立启停、编辑和恢复的技能。创作台 Skills 面板选择「视频工坊」即可管理。工坊不会充当其他阶段停用后的备用模板，不改变已确认的项目或任务。
- 出稿走创作台的文字模型通道，可能产生费用。只传规则和工坊输入文字。总控会包含启用的子模板。不会自动带入当前项目、历史、画幅、秒数或参考素材链接。选择「带入上方文字」可显式复制提示词。出现常见凭据或个人目录特征时停止出稿，手动核对仍然必要。
- 在设置的技能包栏，从源目录选择「视频工坊（内置）」并安装。新开助手会话，输入 `/` 选技能。助手按页读取独立快照，卸载进入回收站。请勿覆盖有本地修改的同名包。
- 画布提示词框直接提供三个生图配方和三个视频配方。「通用视频自然语言稿」输出纯文本。「视频提示词精修」沿用原稿类型。「H3 分镜编译」按模式选择三段或六段。带参考素材且未说明模式时按全参考处理，需要首帧、尾帧或首尾帧模式请在额外说明中写清。只有明确选中时才使用，不写入全局默认。用户已安装的同名配方优先。各入口共用出厂文本，创作台个人编辑不影响公开包和其他入口。
- 公开规则和虚构示例在 `app/film_lab.py` 中维护。助手包从固定内容构建，不从用户目录收集素材。分发前仅选用审核过的文本，排除本机配置、聊天记录、项目库和诊断文件。规则适用仓库核心许可，使用者提供的素材需单独核对授权。

## 11. 短剧后期（字幕 + BGM）

实现 `app/studio_post.py`（字幕 cues/SRT/ASS、BGM 模型、统一后期
ffmpeg 命令构造）+ 合成入口 `app/studio_compose.py:run_post/compose_run`。
借鉴多集流水线「字幕轨/BGM 轨」的思路自研，不抄第三方代码。

### 字幕

- 时间轴复用 §10 对白 `lines`（`start_s` 起、`est_s` 长、文本
  `line`）；单条最小显示 1.2s、与下一条不重叠；单行最长 18 字
  自动断行（优先标点后断）、单条最多 2 行、超出拆条顺延。
- 说话人前缀可选（`speaker_prefix`，形如「林晚：台词」）。
- 导出 SRT/ASS；ASS 样式预设 `vertical`（1080×1920、底部安全区
  MarginV 220、白字黑描边）/`vertical-large`/`horizontal`
  （1920×1080），字体 Noto Sans CJK SC，字号按 PlayRes 缩放。
- 无对白集导出/烧入明确报错，不产空字幕文件、不静默出无字幕版；
  烧入失败（ffmpeg 非零/无产物）明确报错。烧入走 ASS filter +
  libx264 重编码；不烧只导出时合成行为不变。

### BGM

- 集级 `episode.bgm={file,volume,loop,fade_in,fade_out}`，file 只收
  上传/资产库音频路径（不支持 URL），空=清除；volume 0–1 缺省
  0.25，loop 缺省开，fade_in/out 0–10s 缺省 1/2。
- 合成统一混音入口一趟 ffmpeg：原声策略（§10）+ 对白轨 + BGM
  （`-stream_loop -1` 循环补齐、`atrim` 到成片时长、volume、
  afade 淡入淡出）+ 可选字幕烧入。
- Ducking 简单可测版：有对白轨时对白混音 `asplit` 一路做侧链，
  `sidechaincompress=threshold=0.02:ratio=8:attack=20:release=300`
  自动压低 BGM；无对白不压。BGM 非本机文件在拼接前拦截报错。
- 无 BGM/无对白音频/不烧字幕时行为与旧版一致（不走后期）。

### API

| 接口 | 说明 |
| --- | --- |
| `POST /api/studio/projects/{id}/subtitle-export` | body `{format:srt\|ass,episode_id,speaker_prefix,style}`，返回 `{filename,content,cues}`；无对白报错 |
| `PUT /api/studio/projects/{id}/episodes/{eid}/bgm` | body `{file,volume,loop,fade_in,fade_out}`，file 空清除；URL 拒绝 |
| `POST /api/studio/projects/{id}/compose-run` | body 增加 `subtitle_burn/subtitle_style/speaker_prefix`；集上 BGM 自动混入；返回另带 `subtitle_burned/subtitle_cues/bgm` |

### 后续接口预留

成本清单按集统计 queue job（shot/dialogue）+ 合成后期参数；
封面挂集 `compose_url` 抽帧 + 标题字（3:4 候选）。
