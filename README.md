<div align="center">

# 听音 Canvas

**面向 AI 视频创作的开源无限画布**

[**下载 Windows 版**](https://pan.quark.cn/s/14fcc3710ebd?pwd=9wnH)（提取码 `9wnH`） · [**云端体验**](https://www.xiangongyun.com/image/detail/bde10520-b973-44de-bdad-e49d3581f662?r=F5ITKQ) · [**源码运行**](#源码运行) · [**使用文档**](docs/README.md)

<img src="docs/images/hero-v030.webp" width="640" alt="听音画布 v0.3.0，长视频导演台、音色生成与动作迁移">

</div>

## AI 能做什么

生图、生视频、对口型、配音、修图，都在同一张画布上完成：

<table>
  <tr>
    <td width="50%">
      <img src="docs/images/canvas-v030.webp" alt="分镜台上参考图连线到镜头，节点上直接出图">
      <br><b>生图</b> —— 文生图、参考图生图、多图编辑、局部重绘、元素移除、扩图。
    </td>
    <td width="50%">
      <img src="docs/images/demo-gen-progress.gif" alt="节点上显示排队、采样进度与预览">
      <br><b>生视频</b> —— 文生视频、图生视频，单镜最长 15 秒自带音轨，最多挂 9 张参考图。
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/director-v030.webp" alt="长视频导演台分段预览与合片">
      <br><b>对口型</b> —— 数字人按音频对嘴，唱段、对白都行；长片按段接续，导演台调节奏、预览衔接、合片。
    </td>
    <td width="50%">
      <img src="docs/images/voice-design-v030.webp" alt="用文字描述声线生成音色">
      <br><b>配音</b> —— 文字设计音色，对白、自白、旁白分开标注。
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/voice-clone-v030.webp" alt="用参考音频克隆音色">
      <br><b>声音克隆</b> —— 传一段授权录音，克隆出同款音色，换台词照样念。
    </td>
    <td width="50%">
      <img src="docs/images/demo-ai-focus.gif" alt="AI 助手把画布定位到指定镜头">
      <br><b>AI 助手</b> —— 侧栏说一句话，画布跳到对应镜头，也能帮你建分镜、连素材。
    </td>
  </tr>
</table>

**动作迁移与修图放大** —— 用参考视频指定动作、角色图指定人物；超分、高清修复右键即用，结果落在新节点上，原图不动。

## 平台优势

| 核心能力 | 创作时怎么用 |
| --- | --- |
| **长视频分段制作** | 按显存和模型时长限制分段生成。连续动作沿用上一镜尾帧，换景时独立切镜。锁定满意的镜头，补齐其余段落后合片。 |
| **角色与素材复用** | 同一张角色图可以连到多场戏。沿连线找回参考图、配音和视频，把常用素材存进资产库，下一集继续用。 |
| **角色配音与表演** | 用文字设计音色，或用授权录音克隆声音。分镜里可区分对白、自白和旁白，也能用配音驱动数字人对口型。 |
| **动作迁移与超分** | 用参考视频指定动作，用角色图指定人物。选好镜头后，再对选中的视频做高清放大。 |
| **本地与云端混用** | 在同一张画布上用本地 ComfyUI 出图、云端 API 生成视频。也可以按需部署云端 GPU，设置定时销毁。 |
| **版本对比与重跑** | 逐镜对比新旧版本。本地任务有快照时，可沿用当时的工作流、素材和随机种子重跑。云端任务可按留存参数重新提交。 |
| **项目本地保存** | 本地部署无需注册账号。画布和素材可整包导出，换机器后导入继续做。使用云端模型时，相关输入会发送给所选服务商。 |
| **开放接入** | 导入自己的 [ComfyUI 工作流](docs/MODELS.md)，在画布上直接调用。外部 AI 助手也能通过 [MCP](docs/MCP.md) 建节点、连素材、提交任务。 |

[试听音色设计](static/demo/audio/voicedesign-sample.mp3) · [试听声音克隆](static/demo/audio/voiceclone-sample.mp3) · [查看画布与导演台用法](docs/CANVAS.md)

<details>
<summary><b>更多界面</b> · 工作台、画布全景、主题与云端 GPU</summary>

[工作台](docs/images/home-v030.webp) · [画布全景](docs/images/canvas-overview-v030.webp) · [外观设置](docs/images/theme-v030.webp) · [主题切换演示](docs/images/demo-theme-flow.gif) · [云端 GPU](docs/images/cloud-gpu-v030.webp)

</details>

## 快速开始

- **Windows**　在[网盘](https://pan.quark.cn/s/14fcc3710ebd?pwd=9wnH)中打开 `听音画布-版本专用/windows安装包`，选择最新版本安装。[安装与升级](docs/DESKTOP.md)
- **云端 GPU**　打开[仙宫云镜像](https://www.xiangongyun.com/image/detail/bde10520-b973-44de-bdad-e49d3581f662?r=F5ITKQ)，选择 GPU 并部署。首次启动按向导设置管理员和持久化存储。实例按量计费，用完请确认已销毁。

### 源码运行

使用 Python 3.10+，建议在虚拟环境中运行。

```bash
git clone https://github.com/getway/tingyin-canvas.git
cd tingyin-canvas
python -m pip install -r requirements.txt
python run.py
```

启动后打开 [本地画布](http://127.0.0.1:3200/)。整理分镜和素材无需显卡。源码启动时，数据默认保存在仓库目录，可用 [`SIMPLE_HOME`](docs/CONFIG.md) 指定数据目录。

**第一次生成**　仓库不含模型权重。使用 ComfyUI 时，按[依赖指南](docs/DEPENDENCIES.md)配置节点和权重映射。没有本地显卡时，可在「设置 → 模型接入」添加[云端 API](docs/MODELS.md)，或在「云端 GPU」部署远程 ComfyUI。

生成失败时，先用 `python run.py --check` 自检，再查[常见问题](docs/FAQ.md)。

## 文档与贡献

[快速上手](docs/QUICKSTART.md) · [画布与导演台](docs/CANVAS.md) · [工作流模板](docs/default-templates.md) · [MCP 接入](docs/MCP.md) · [开发指南](docs/DEVELOPMENT.md) · [贡献约定](AGENTS.md)

© 2026 沈听音（抖音同名） · [核心 Apache License 2.0](LICENSE) · [示例 MIT](examples/LICENSE) · [许可说明](LICENSING.md) · [隐私说明](PRIVACY.md) · [第三方声明](NOTICE)
