# 听音导演 · 路线与执行形态速查表

## 五大业务路线

| 路线 | 对应子技能链 | 适用引擎 |
| --- | --- | --- |
| **影视短剧** | `ty-script-beat` → `ty-asset-forge` → `ty-storyboard-previs` → `ty-video-compiler` → `ty-critic-review` | H3 多参 / Seedance / H3 接续 |
| **舞蹈 MV / 卡点短片** | `ty-audio-sync` → `ty-asset-forge` → `ty-video-compiler` | H3 多参 / 音轨驱动 / 口型贴轨 |
| **动作迁移（视频复刻）** | `ty-motion-transfer` → `ty-asset-forge` → `ty-video-compiler` | H3 视频复刻 (`h3-replica`) / 多参混用 |
| **数字人口播 / 唱段** | `ty-digital-human` → `audio` 音色克隆 → `ty-digital-human` → 口型视频 | Qwen3-TTS + `h3-lipsync` / `pika-8` |
| **纯图片资产** | `ty-asset-forge` → `image` 批量生图 → `ty-critic-review` | Krea2 人物/场景流 / Qwen2.1 / 云端生图 |

## 四档执行形态（`shot_mode`）

| `shot_mode` | 镜行与参考硬约束 | Preflight 自动拦截项 |
| --- | --- | --- |
| `multi-shot` | 允许单段多 `[Shot N]` 切镜，`P1–P9` 固定槽 | H3 语法/词根/时长/图槽越界 |
| `one-take` | 严禁切镜，仅 `[Shot 1]` 连续物理运镜轨迹 | 检测到 `[Shot 2+]` / `cuts to` / `切镜` 即拦截 |
| `lipsync` | 音频先行（`A1+`），平视中近景稳机位禁遮嘴 | 缺少参考音频或出现段内切镜即拦截 |
| `replica` | 源视频 `V1` 驱运动，目标图 `P1/P2` 换人换景 | 缺少源视频 `V1` 即拦截 |
