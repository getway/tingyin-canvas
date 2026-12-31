---
name: ty-digital-human
version: "1.0.0"
license: Apache-2.0
author: tingyin-canvas
description: 听音数字人口播与唱段贴轨技能：按「音频先行、画面稳机位」原则拆解口播文案或唱段，生成 TTS 音色克隆配音批次与口型驱动视频批次，约束机位稳定性、防遮嘴与自然微表情手势。
---

# 数字人口播与唱段贴轨（Digital Human & Lip-Sync）

## 一、核心原则：音频先行，稳机位护口型

1. **先定音轨，再出画面**：口播或唱段必须先拿到真实定长音频（用户原声、歌曲片段，或通过 `audio` 步骤调用音色克隆生成），再以该音轨驱动视频口型；绝不凭猜测时长盲写口型视频。
2. **机位收敛铁律**：数字人核心是面部清晰度与口型咬合——主力景别锁在**平视中景或中近景**，采用**固定机位或极慢微推（≤10 cm）**；全段不切镜、不大角度侧转头（面部偏转 ≤30°）、不让手部或前景物遮挡嘴部。
3. **单段时长与气口**：单段严格落在 `4–15s`（口播推荐 `8–12s` 一段，按自然语义句号/换气点切分）；每段首尾各留 `0.3–0.5s` 自然呼吸起止，防止切段吞字。

## 二、口播文案拆段规范（用于 `audio` 步批量合成或原声切片）

1. **按可说口语切句**：去掉书面长定语与生僻标点，单段中文控制在 **20–36 字**（按 3.2 字/秒计，约 6–11 秒，留足停顿与微表情空间）。
2. **输出 `tingyin-batch` 音频批次（若需 TTS 音色克隆）**：

```tingyin-batch
[
  {
    "id": "a1_intro",
    "name": "A1 开场口播",
    "slot": "A1",
    "prompt": "大家好，今天带你三分钟看懂风陵渡口这一幕的镜头调度。"
  }
]
```

## 三、口型驱动画面编写规范（`shot_mode: "lipsync"`）

1. **只写可见表演，不写抽象播报词**：把「热情介绍」「认真讲解」写成具体的眉眼抬起、轻点头、右手自然抬起摊掌、肩颈放松呼吸等可见细微动作。
2. **光影与背景克制**：人物面部主光均匀柔和、眼神光清晰；背景浅景深柔化、无快速移动干扰物，避免口型边缘伪影。
3. **引用槽位对齐**：在 `tingyin-batch` 视频批次中显式标明 `"shot_mode": "lipsync"` 与 `"ref_slots": ["P1", "A1"]`（人物图槽 + 音轨槽），后端 Preflight 会自动校验音频已挂载且无非法切镜。

```tingyin-batch
[
  {
    "id": "dh01",
    "name": "DH01 开场口播",
    "shot_mode": "lipsync",
    "duration": 10,
    "aspect": "9:16",
    "ref_slots": ["P1", "A1"],
    "prompt": "Eye-level medium close-up, the camera holds still; the speaker in <Picture 1> faces the lens with soft key light from the front-left, speaking naturally in sync with <Audio 1>, eyes bright and steady, slight nod on emphasis, right hand making one calm open-palm gesture below chin height while the studio background stays softly blurred."
  }
]
```
