# H3-03 Pika Flex + Singularity V2 双采模板说明

模板：`workflows/canvas/H3-03_Pika-Singularity_双采.json`（画布 id `builtin/h3-pika-singularity-dual`，`ship=false`，需自备模型，不随安装包分发）。

## 原理

一条 8 步 sigma 阶梯用原生 `SplitSigmas` 切两段：

1. **一采（4 步）**：低清（默认 0.4MP）+ Pika Flex Turbo 融合 LoRA，快速定构图与运动；
2. **放大**：`LTXVSeparateAVLatent` 分离音视频 latent，只放大视频 latent（原生 `LatentUpscaleBy` bicubic，默认 1.3x），音频 latent 不动保同步，再 `LTXVConcatAVLatent` 合并；
3. **二采（4 步）**：低段 sigmas 自带 re-noise，挂 LMS detail LoRA 0.5 + people-realism LoRA 1.0 精修，治塑料脸/补皮肤细节。

步数档位：换一采 LoRA 文件即切档——2 步 draft（迭代构图）、4 步（默认）、8 步 HD（质量上限，sigmas 阶梯需同步改长）。放大倍率 1.0 时近似「单采+精修」，关双采请直接用 H3-02 单采模板。

## 模型清单（占位符 → 真实文件）

工作流里只写占位符，在数据根 `.env` 的 `SIMPLE_MODEL_MAP` 里映射（不要改 `model_map.default.json`）：

```json
{
  "model-h3-singularity-v2.safetensors": "Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors",
  "model-pika-h3-flex-turbo-4step.safetensors": "pika_h3_flex_turbo_4step_ref2va.safetensors",
  "model-h3-lms-detail.safetensors": "minimax_h3_lms_v1.0_r64.safetensors",
  "model-h3-realism-people.safetensors": "h3-realism-people-t2v-i2v-r2v.safetensors"
}
```

| 占位符 | 文件 | 下载 | 放置目录 | 大小 | 许可 |
|---|---|---|---|---|---|
| model-h3-singularity-v2 | Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors（或原仓 v2 int8 31.7GB / bf16 61.7GB） | https://huggingface.co/WarmBloodAban/Minimax-h3_Singularity （pruned 版见 WAS/Minimax-h3_Singularity_v2_pruned、indhic-ai/Minimax-h3_Singularity_v2_pruned） | models/diffusion_models | pruned int8 约 21GB | MiniMax H3 Community License |
| model-pika-h3-flex-turbo-4step | pika_h3_flex_turbo_4step_ref2va.safetensors（另有 2step_draft / 8step_hd / lite_r32 0.31GB） | https://huggingface.co/OxBee/Pika-H3-Flex-Turbo-LoRA | models/loras | 3.9GB（lite 0.31GB） | MiniMax H3 Community License（衍生） |
| model-h3-lms-detail | minimax_h3_lms_v1.0_r64.safetensors | https://huggingface.co/Alissonerdx/Minimax-H3-ComfyUI | models/loras | 见仓库 | 见仓库 |
| model-h3-realism-people | h3-realism-people-t2v-i2v-r2v.safetensors（触发词 r34l1sm，提示词开头） | https://huggingface.co/fal/MiniMax-H3-Realism-People-LoRA | models/loras | 约 125MB | MiniMax H3 Community License |
| model-weights-10（复用） | qwen3vl_32b_minimax_h3_int8_convrot.safetensors | Comfy-Org/MiniMax-H3 | models/text_encoders | 见仓库 | MiniMax H3 Community License |
| model-vae-2 / model-vae-1（复用） | minimax_h3_video_vae_fp16 / minimax_h3_audio_vae_fp32 | Comfy-Org/MiniMax-H3 | models/vae | 见仓库 | MiniMax H3 Community License |

可选升级：latent 放大换训练型 upscaler `h3_upscaler_lms_v0.1.safetensors`（Alissonerdx/Minimax-H3-ComfyUI 的 latent_upscaler 目录，放 models/latent_upscale_models），需装 LBH-123-AI/Comfyui_Minimax_h3_latent_Upscaler 节点包并把 LatentUpscaleBy 换成 MinimaxH3LatentUpscaler3D；默认模板用原生 bicubic，保证无自定义节点可跑。

## 节点依赖

全部原生/镜像已有节点类：MiniMaxH3ReferenceToVideo、SplitSigmas、LTXVSeparateAVLatent、LTXVConcatAVLatent、LatentUpscaleBy、SamplerCustomAdvanced、LoraLoaderModelOnly、ModelAttentionBackend、BlockSparseAttention（与 H3-02 同款）。无新增自定义节点。参考槽：本模板 9 图（模型上限 9 图/3 视频/3 音频；视频/音频槽需要时在 ComfyUI 里手动加）。

## 预期与显存

- 速度：Pika 4 步在 H200 上约 40s/5s 片（848×480）；4090 双采 0.4MP→1.3x 预计 2–4 分钟/5s，约为单采 1.6–2 倍（未实机验证）。
- 显存：pruned int8 底模 21GB + LoRA 约 4GB，4090 24G 需开显存卸载/低显存模式；48G 卡宽裕。
- 效果：Pika 运动风格 + Singularity 质感 + 二采真实感精修；真人镜头记得提示词开头加 `r34l1sm`。

## 上机验证步骤（未实机）

1. 下模型放对应目录，`.env` 配 SIMPLE_MODEL_MAP 四条映射；
2. 画布选「Pika双采」模板，挂 1–9 张参考图，5 秒、9:16 先跑一单；
3. 查 ComfyUI 队列无节点缺失（重点 SplitSigmas / LTXVSeparateAVLatent 版本）、音轨正常、放大后尺寸符合预期；
4. 对比 H3-02 单采同 seed 出片，看运动与皮肤质感。
