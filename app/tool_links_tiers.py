# -*- coding: utf-8 -*-
"""槽位的两样「语义派生」：菜单分组 与 档位取值（AGENTS §18.4）。

为什么单独一份：`app/tool_links.py` 是解析内核，加了渠道与自定义槽位之后已经贴着
R11 的 400 行上限；这两段是纯函数（只读槽位行 + 应用参数声明，不碰文件、不碰锁），
放这里两边都不超，也方便单独验算。

档位有两种形态，区别只在「值怎么递给应用」：

  - 长边档（``long_side``）：值是像素整数（2048 / 4096 / 6144）。
  - 倍数档（``factor``）：值**原样**递给应用，多半是 ``x2`` / ``x4`` 这种字符串枚举。
    这里绝不做 int() 转换 —— 转了就把枚举变成数字，节点直接报错。
"""
from __future__ import annotations


def default_group(slot_row: dict) -> str:
    """清单里没写 group 的老条目按 id 推一个，别让入口掉进「我的工具」里找不着。"""
    slot_id = str(slot_row.get("id") or "")
    if slot_id.startswith("video."):
        return "video.tools"
    if "upscale" in slot_id:
        return "image.upscale"
    if slot_id in ("image.inpaint", "image.remove", "image.outpaint"):
        return "image.mask"
    return "image.tools"


def tiers_of(slot_row: dict, params: dict) -> tuple[str, str, list]:
    """(档位形态, 落点参数, 档位值)。应用没声明那个参数就一律不给。

    「没声明就不给」是硬规矩：执行器对未知参数是 400，不是忽略。
    """
    tiers = slot_row.get("tiers") if isinstance(slot_row.get("tiers"), dict) else {}
    param = str(tiers.get("param") or "")
    kind = "factor" if str(tiers.get("kind") or "") == "factor" else "long_side"
    if not param or param not in params:
        return kind, "", []
    if kind == "factor":
        return kind, param, [str(v) for v in (tiers.get("values") or []) if str(v)]
    return kind, param, [int(x) for x in (tiers.get("sides") or []) if str(x).isdigit()]
