# -*- coding: utf-8 -*-
"""把 ComfyUI / 网络层的原始报错翻译成「下一步该做什么」。

为什么要有这一层：
  任务失败时前端展示的是异常原文。`CUDA out of memory` 对用户是一句英文噪声，
  他真正需要的是「去清理显存 / 调小分辨率」；`Value not in list` 不带文件名，
  他不知道是哪条映射配错了。这里按模式给一条**可行动**的指引，拼在原文后面
  ——原文保留（排障要靠它），指引只加一句，不替换。

模式库是排障知识不是配置：用户不会新增「一种新的错误」，
所以放代码里是对的，不进数据层。
"""
from __future__ import annotations

import re

# (匹配模式, 指引)。顺序即优先级：一条报错命中多条时只取第一条，
# 两句指引拼一起等于没说重点。
_RULES: list[tuple[re.Pattern, str]] = [
    # 显存不足是最常见的「跑了但跑不动」，指引要含具体动作
    (re.compile(r"out\s*of\s*memory|outofmemoryerror|allocation on device|"
                r"not enough memory", re.I),
     "显存不够：先在系统面板「清理显存」，或调小分辨率 / 时长，"
     "别同时压多条任务（ComfyUI 会一条条跑，但模型换进换出更吃显存）。"),
    (re.compile(r"sageattention", re.I),
     "缺少 SageAttention 运行库（部分视频工作流必需）："
     "安装运行库后重启 ComfyUI 再试。"),
    (re.compile(r"value not in list", re.I),
     "工作流里写的模型名这台执行端没有：在 ComfyUI 里把这个节点改选本机已有的文件，"
     "或把同名权重放到对应 models 子目录后再试。批量核对可跑 "
     "python scripts/check_model_map.py。"),
    (re.compile(r"cannot execute because node|node['\"]? .+ not found|"
                r"class_type[^\n]*not found", re.I),
     "缺少自定义节点：装齐对应节点包后重启 ComfyUI 再试。"),
    # 2026-12-27 现场：H3 锚点模板（WF-16 / h3-lipsync-anchor）执行到 H3AnchorContext 时，
    # H3-Myang 发现 PackedLayout.__init__ 已被别的插件包过一层（Banzhang 全家桶的
    # csglide_cast / 导演台关键帧网格自愈），拒绝叠放 → 锚点段整条失败。
    # 只能重启 ComfyUI 让它按干净顺序重新加载（或停用其中一个插件），重试同一任务没用。
    (re.compile(r"PackedLayout\s*已被未知插件修改|拒绝叠放|H3-Myang", re.I),
     "ComfyUI 里两个插件在抢 H3 的布局钩子（H3-Myang 锚点节点与 Banzhang 全家桶的"
     "导演台关键帧自愈）：重启 ComfyUI 让它按干净顺序重新加载后再试；若仍报同样错，"
     "在 ComfyUI Manager 里停用其中一个插件（或把本段换成非锚点模板）。"),
    (re.compile(r"(shape|size|dimension).*(mismatch|not match)|"
                r"mat1 and mat2", re.I),
     "节点间尺寸 / 通道不匹配：多为模型与模板版本不配套，"
     "换回配套的模型或模板再试。"),
    (re.compile(r"503|service unavailable|实例.*启动中|实例.*启动", re.I),
     "这台执行端暂时不可用（云端实例多半正在启动）：等它就绪再提交；"
     "不想等就在「设置 → 执行端」把它停用，任务会落到在线的机器上。"),
    # 写超时和读超时是两件事：写超时说明连接建起来了、body 推不出去，跟「执行端
    # 没启动」无关。它的高频场景是参考素材太大 + 链路/代理卡住，必须单独给指引，
    # 否则用户会去查 ComfyUI 端口，方向全错。
    (re.compile(r"write\s*timeout|writeerror|write operation timed out", re.I),
     "请求体没发完就断了（连接是通的，只是推不出去）：多为参考素材太大或本机代理"
     "读不动大文件，换小一点的图 / 加 NO_PROXY 后重试；这一步在提交之前，"
     "重跑不会重复扣费。"),
    (re.compile(r"connection refused|connection reset|name or service not known|"
                r"timed?\s?out", re.I),
     "执行端没有应答：确认 ComfyUI 已启动、地址端口没改、防火墙没拦。"),
]


_OOM_RX = _RULES[0][0]  # 第一条就是显存规则；重试前判断「要不要先释放显存」用它

# 「还没提交就失败」的几类：映射没配、映射写错、节点没装、必填素材缺失、契约与模板不匹配。
# 它们的共同点是**改配置/换模板就能修**，重试没有意义；而且此时没有 ComfyUI 报文可看，
# 前端只说「这条执行链路没有留痕报文」等于把人劝退。单独标出来，让失败面板换成
# 「这是配置问题，按提示改完再点一次」。
_CONFIG_RX = re.compile(
    r"占位符没有映射到真实文件名|模型文件名 ComfyUI 不认|工作流用到的节点在|"
    r"缺少必填素材|工作流契约与模板不匹配|缺少必填参数", re.I)


def stage_of(text: str) -> str:
    """失败发生在哪一段：`config`（没提交，改配置）/ 空串（跑过了，看报文）。"""
    return "config" if _CONFIG_RX.search(str(text or "")) else ""


def is_oom(text: str) -> bool:
    """这条报错是不是显存不足。tasks 的重试循环用它决定要不要先 /free。"""
    return bool(_OOM_RX.search(str(text or "")))


def hint_for(text: str) -> str:
    """返回第一条命中的指引；没命中返回空串。"""
    blob = str(text or "")
    for pattern, hint in _RULES:
        if pattern.search(blob):
            return hint
    return ""


def with_hint(text: str) -> str:
    """原文 + 指引。原文已含同样意思（如 ensure_known 的长报错）时不重复加。"""
    message = str(text or "").strip()
    hint = hint_for(message)
    if not hint or hint[:12] in message:
        return message
    return f"{message}（建议：{hint}）"
