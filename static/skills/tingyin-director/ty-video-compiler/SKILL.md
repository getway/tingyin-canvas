---
name: ty-video-compiler
version: "1.0.0"
license: Apache-2.0
author: tingyin-canvas
description: 听音多模型视频提示词编译器：按目标模型把分镜精准编译为 H3 六段式/三段式英文稿或通用自然语言动作稿，落实正向描述、氛围三件套、物理支撑与槽位对齐，输出可直连预检与拆批生成的 tingyin-batch 数组。
---

# 多模型视频提示词编译器（Video Compiler）

## 一、轨道与执行形态分流（禁止混写）

先按**目标模型**定格式，再按 **`shot_mode`** 定镜头规则：

- **轨道 A · H3 多参考（Ref2VA 六段式）**：有角色/场景/道具/音视频参考时优先，固定顺序 6 字段：
  `subject_definitions:` → `summary:` → `retention_analysis:` → `detailed_description:` → `overall_soundscape:` → `non_diegetic_music:`
- **轨道 A2 · H3 基础（T2VA / I2VA / FL2VA / L2VA 三段式）**：零参考图或仅首/尾帧时使用，固定顺序 3 字段：
  `integrated_multimodal_description:` → `overall_soundscape:` → `non_diegetic_music:`
- **轨道 B · 通用视频模型（图生 / 首尾帧 / 口型 / 复刻自然语言）**：按时间轴顺写场景、主体、起势→接触→落点动作流、单条清晰运镜与同步声，不使用 H3 专属标签。

**四种 `shot_mode` 编译差异（后端 Preflight 会按此字段专项把关）**：
1. **`multi-shot`（多参切镜头，默认）**：允许多个 `[Shot N] At MM:SS.mmm, the camera cuts to ...`，按固定图槽 `P1`–`P9` 绑定；
2. **`one-take`（一镜到底）**：全段只写 `[Shot 1]`，**严禁出现 `[Shot 2]` 或任何 `cuts to / transitions to / switches to` 切镜词**；用一条平滑连续的相机物理轨迹（跟移/缓推/横摇/焦移）推进全段动作；
3. **`lipsync`（数字人口型）**：`ref_slots` 必须包含音频槽（如 `["P1", "A1"]`）；正文锁定稳机位正面中近景，无遮嘴、无切镜、无大幅背身；
4. **`replica`（视频复刻 / 动作迁移）**：`ref_slots` 必须包含源视频槽（如 `["P1", "P2", "V1"]`）；剥离源人物外貌，声明从 `<Video 1>` 继承动作与运镜节奏。

## 二、轨道 A（H3）编写铁律（听音后端开跑前会自动跑 h3.lint 预检）

1. **语言与台词**：全部字段正文用自然英文；原语言台词放在 `<d>[Chinese] 原台词</d>` 内；说话人固定编号 `(S1)`, `(S2)` 且按出场顺排；同段多位同性别说话人必须给明显音色/语速反差（如低沉缓慢 vs 清亮急促），否则拆段。
2. **时间戳与切镜**：
   - 首镜 `[Shot 1]` 不带时间戳，且必须出现具名主体；
   - 后续切镜另起行：`[Shot 2] At 00:03.500, the camera cuts to ...`，时间严格递增且小于段时长（4–15 秒）；
   - 镜行用 ASCII 分号 `;` 分隔「景别机位运镜头」与「可见动作正文」，不写中文切镜动词、不写叠化。
3. **纯正向写法（禁否定与抽象词）**：
   - 不写否定词（不用 no / never / don't / without 表达约束），正文分号后不出现 `line` / `axis` / `frame` 等机位元描述词；空间轴线改写正向陈述（如 `The camera remains on the same side; she stands on the left, he stands on the right.`）；
   - 情绪不写结论词（angry / nervous / sad），写成眉、眼、嘴、下颌与手指的可见细节动作；
   - 推拉运镜带物理距离与时长（如 `sliding forward 12 cm over two seconds on a rail`）；单镜正文严格控制在 35–70 词，一镜一个主角动作；需要尾帧承接时，末镜句尾加 1 秒定格句（`the movement stops and the picture holds still for the last second`）。
4. **物理稳定与防穿帮**：
   - 道具首次出现必须交代物理支撑面（`resting on the wooden table` / `held in her right hand`）；
   - 门窗在本段有开合变化时，`retention_analysis` 中对应场景标 `partially_preserved`，未开门前显式保持 `the door stays closed`；人物不直接穿过门框线；
   - 同框人数控制在 ≤2 人为主，未发生明确走位时同一角色依托物与左右位置保持不变；
   - 画外人声用标准闭口写法：`says in an off-screen voiceover: <d>[Chinese] ...</d> while his lips stay closed.`，敲门等门外动作不写进画面正文，只写门震动结果并将敲门声放进 `overall_soundscape:`。
5. **三层分工与氛围三件套**：
   - 外形与固定家具由参考图承担，不重复堆砌长外貌清单、不写复数扩建词；
   - 氛围层（**主光位置与色温 + 空气介质如尘/雪/雾/汽 + 前景虚化遮挡与景深**）写在 `[Shot 1]` 之前或段首，用具体可拍名词替代空洞形容词。
6. **图槽严格对齐**：`subject_definitions` 中用 `<Subject N> from <Picture N>:` 声明主体并在 `detailed_description` 中逐一引用，只挂本段实际出镜的 `ref_slots` 槽位，不留未引用空槽。

## 三、流水线拆批输出（强制）

输出末尾提供标准 `tingyin-batch` JSON 数组，后端将逐条执行 `h3.lint` 预检、按 `ref_slots` 自动挂载上游资产图并批量提交视频任务：

```tingyin-batch
[
  {
    "id": "g01",
    "name": "G01 客栈闻侠名",
    "shot_mode": "multi-shot",
    "duration": 10,
    "aspect": "9:16",
    "ref_slots": ["P1", "P4"],
    "prompt": "subject_definitions:\n..."
  }
]
```
