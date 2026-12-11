# -*- coding: utf-8 -*-
"""声明式旁路：节点缺必需输入时，把下游改接它的上游，节点本身从图里摘掉。

模板里总有一类节点只服务一种素材 —— `MiniMaxH3AudioLock` 没有源音频就无从锁起，
`MiniMaxH3AudioDrive` 没有驱动音频同样跑不了。可 ComfyUI 校验的是**整张图**：
把这种节点留在图上、只是没接线，提交立刻 400（required input is missing），
用户看到的是「生成失败」，而真正的原因在几十个节点之前。

把「缺了就绕过去」写成数据，而不是在组装代码里按模板名/节点号开分支：

    "_bypass": {
        "when_missing": "audio",            # 这个输入缺失即旁路
        "when_value": {"input": "mode", "in": ["off"]},   # 这个输入取到这些值也旁路
        "requires_node": "SomeNodeType",    # 这个节点类本机没有也旁路（可选）
        "outputs": {"0": "av_latent"},      # 输出序号 → 用哪个输入的连线顶替
        "defaults": {"1": ["121", 0]}       # 没有可顶替的同名输入时，回落到这条线
    }

`when_value` 是给「这个节点有一档等于不用它」的场景用的：参数面上写着
「参考音色 / 锁定原声」，而节点自己只认后者的取值 —— 选前者时不该把那个
取值硬塞进节点（ComfyUI 会判非法），应该整条支路绕过去，让上游按普通行为跑。
判定读的是**参数写入之后**的节点值，所以模板只要声明取值，组装侧不用认模板名。

`requires_node` 是给「靠第三方节点包才成立的能力」用的：模板装的是增强支路，
本机没装那个包时退化成上游的普通行为，而不是整张图 400。判断交给调用方
（`available` 回调），这里只认结果：True / False / None（问不到 = 不知道，不旁路）。

不认节点类型、不认模板名、不认角色：任何节点都能这么声明，任何工作流都能跑。
没有 `_bypass` 的节点一律不碰。

约束（与 workflow_slots 同一条规矩）：只改「确定指向本节点」的引用，
不推测、不按名字猜；声明写错时（顶替源也不存在）宁可留着节点让它报错，
也不静默接一条错的线 —— 那会把「少传了音频」变成「出了个没声音的视频」。
"""
from __future__ import annotations

from typing import Any, Callable, Optional

BYPASS_KEY = "_bypass"


def _inputs(node: Any) -> dict:
    value = (node or {}).get("inputs") if isinstance(node, dict) else None
    return value if isinstance(value, dict) else {}


def _present(value: Any) -> bool:
    """这条输入算不算「在」：连线是二元列表，文件名是非空字符串。"""
    if value is None or value == "":
        return False
    if isinstance(value, list):
        return len(value) == 2 and bool(value[0])
    if isinstance(value, dict):          # autogrow 写成真嵌套 dict 的旧图
        return any(_present(v) for v in value.values())
    return True


def _link_of(value: Any) -> list | None:
    if isinstance(value, list) and len(value) == 2 and bool(value[0]):
        return [str(value[0]), value[1]]
    return None


def _rewire_bucket(bucket: dict, node_id: str, out_idx: int, target: list) -> int:
    hit = 0
    for key, value in list(bucket.items()):
        if isinstance(value, dict):
            hit += _rewire_bucket(value, node_id, out_idx, target)
            continue
        link = _link_of(value)
        if link and link[0] == str(node_id) and link[1] == out_idx:
            bucket[key] = list(target)
            hit += 1
    return hit


def _rewire(workflow: dict, node_id: str, out_idx: int, target: list) -> int:
    """把全图里所有引用 (node_id, out_idx) 的输入改成 target，返回改动处数。"""
    hit = 0
    for node in workflow.values():
        hit += _rewire_bucket(_inputs(node), node_id, out_idx, target)
    return hit


def _value_hit(rule: dict, inputs: dict) -> bool:
    """`when_value` 命中：该输入当前是标量，且落在声明的取值里。

    只看标量。连线（二元列表）说明这个输入由上游决定，与「用户选了哪一档」无关。
    """
    spec = rule.get("when_value")
    if not isinstance(spec, dict):
        return False
    name = str(spec.get("input") or "")
    values = spec.get("in")
    if not name or not isinstance(values, list):
        return False
    current = inputs.get(name)
    if isinstance(current, (list, dict)):
        return False
    return current in values


def _bypass_one(workflow: dict, node_id: str, rule: dict,
                available: Optional[Callable[[str], Optional[bool]]] = None) -> bool:
    inputs = _inputs(workflow.get(node_id))
    # 先看「本机有没有这个节点类」：没有就整条支路没意义，与输入是否接满无关
    need = str(rule.get("requires_node") or "")
    node_missing = bool(need) and available is not None and available(need) is False
    if not node_missing:
        missing = str(rule.get("when_missing") or "")
        missing_hit = bool(missing) and not _present(inputs.get(missing))
        if not missing_hit and not _value_hit(rule, inputs):
            return False
    # 每个输出先找「能顶替的同名输入」，找不到才用声明的默认线
    replacement: dict[int, list] = {}
    for out_idx, src_name in (rule.get("outputs") or {}).items():
        link = _link_of(inputs.get(str(src_name)))
        if link:
            replacement[int(out_idx)] = link
    for out_idx, target in (rule.get("defaults") or {}).items():
        idx = int(out_idx)
        if idx in replacement:
            continue
        link = _link_of(target)
        if link:
            replacement[idx] = link
    for out_idx, target in replacement.items():
        _rewire(workflow, node_id, out_idx, target)
    workflow.pop(node_id, None)
    return True


def apply(workflow: dict, available: Optional[Callable[[str], Optional[bool]]] = None) -> list[str]:
    """执行所有声明过的旁路，返回被摘掉的节点号（按摘除顺序）。

    反复扫到没有新变化为止：一个节点被摘掉后，它下游那个「只吃它输出」的节点
    可能也缺了输入（模板里这种串联存在），第二轮照样能自洽。
    """
    if not isinstance(workflow, dict):
        return []
    dropped: list[str] = []
    for _round in range(4):
        changed = False
        for node_id in list(workflow):
            node = workflow.get(node_id)
            if not isinstance(node, dict):
                continue
            rule = node.get(BYPASS_KEY)
            if not isinstance(rule, dict):
                continue
            if _bypass_one(workflow, str(node_id), rule, available):
                dropped.append(str(node_id))
                changed = True
        if not changed:
            break
    # 声明字段不参与提交：ComfyUI 只读 class_type/inputs，留着只会混进快照与导出
    for node in workflow.values():
        if isinstance(node, dict):
            node.pop(BYPASS_KEY, None)
    return dropped
