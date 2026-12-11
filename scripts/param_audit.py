# -*- coding: utf-8 -*-
"""参数规范审计：把「应用 / 画布节点」用到的型号声明逐条对一遍。

判定口径（不改数据，只报）：
  A. 白名单键写成了自由文本      —— resolution / output_format / ratio / duration / count 这类
     上游按精确白名单校验的键，声明却是 type:"text"（界面上就是一个空输入框，
     占位符「按模板默认」，用户不知道能填什么，填错就是 400）。
  B. select 没有选项 / 选项值是中文标签 —— 下拉只有一个「按模板默认」。
  C. 插件包声明了参数，采纳进 providers.json 后**一个值都选不到**（options / groups /
     suggest 全空）。档位变少不算——上游支持更少的档位是正常收窄（seedream 5.5 只到
     2K），只要界面上还选得到就报它没意义。
  D. 请求模板里引用了 {{params.X}}，但 X 没声明 —— 提交上去是空。
  E. 声明了 X，请求模板里却没引用 —— 界面上能改，实际不生效。
  F. 分辨率档位的 groups 与 options 不同源（tiers 空 / 比例缺），前端认不出选项。
  G. 能力错配：按 `param_standard.json.scenes` 判——该产物类别的场景里没有的标准字段，
     数据里就不该有（text 只剩 prompt，audio 只有 duration/seed）。判据与参数面板同源，
     不另列黑名单。
  H. 还在用上游字段名（ratio / seconds / n / batch_size / duration_seconds）—— 能跑，
     但和标准名分叉，界面上是两颗叫法不同的同一颗旋钮。迁移：
     `python scripts/param_migrate.py --apply`（连请求体引用一起改）。

用法：python scripts/param_audit.py [--json out.json]
"""
from __future__ import annotations

import argparse
import glob
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import param_panel, param_std  # noqa: E402
PROVIDERS = ROOT / "data" / "providers.json"
PLUGIN_GLOB = str(ROOT / "data" / "plugins" / "official.*" / "manifest.json")

# 上游按精确白名单校验、界面上必须给选项的键
WHITELIST_KEYS = {
    "resolution", "output_format", "ratio", "aspect_ratio", "size", "tier",
    "quality", "voice_id", "sample_rate",
}
# 允许写自由文本的键：`param_std.TYPE_LOCK` 明确放行「时长要字符串」的厂商语义，
# 强行改成 int 会把线上 `"seconds": "5"` 悄悄变成数字 5（严格校验的上游直接 400）。
TEXT_OK_KEYS = {"duration", "seconds", "count", "n", "batch_size"}
# 纯文本类的键，写 text 是正常的
TEXT_KEYS = {"prompt", "negative_prompt", "seed", "text", "system", "style"}

PARAM_REF = re.compile(r"\{\{\s*params\.([A-Za-z0-9_]+)\s*\}\}")


def load_json(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def refs_in(obj, acc=None):
    """递归收集请求模板里所有 {{params.x}}。"""
    acc = set() if acc is None else acc
    if isinstance(obj, str):
        acc.update(PARAM_REF.findall(obj))
    elif isinstance(obj, dict):
        for v in obj.values():
            refs_in(v, acc)
    elif isinstance(obj, list):
        for v in obj:
            refs_in(v, acc)
    return acc


def plugin_params() -> dict[str, dict]:
    """插件包里按型号 id 索引的参数声明（厂商自带的权威声明）。"""
    out = {}
    for path in glob.glob(PLUGIN_GLOB):
        man = load_json(path)
        for entry in man.get("models") or []:
            mid = entry.get("id")
            if mid and entry.get("params"):
                out[mid] = {"where": man.get("id") or path, "params": entry["params"]}
    return out


def option_values(decl):
    vals = []
    for opt in decl.get("options") or []:
        if isinstance(opt, dict):
            vals.append(str(opt.get("value", opt.get("label", ""))))
        else:
            vals.append(str(opt))
    return vals


def _ops_of(m: dict) -> list[str]:
    caps = m.get("capabilities") or {}
    return [str(op) for op in (caps.get("ops") or [])]


def _allowed_facets(cap: str, ops: list[str]) -> set[str]:
    """这类产物允许出现在「通用参数」里的标准字段（与参数面板同源）。"""
    out: set[str] = set()
    for op in ops:
        out |= param_panel._scene_facets(cap, [{"op": op}], op)
    return out


def _facet_key(name: str) -> str:
    """参数名 → 标准 facet id（`aspect_ratio` → `ratio`，`resolution` → `tier`）。"""
    if name == "resolution":
        return "tier"
    return param_std._aliases().get(name, name)


def _reachable(params: dict, facet: str) -> bool:
    """这颗旋钮在采纳后的型号里还选得到值吗。

    允许跨键：像素表（`resolution` 带 `aspect_value`）本身就是「比例 × 清晰度」，
    有它就不必再单独声明 `aspect_ratio`——否则每次都会报一条假的「比例丢了」。
    """
    for name, decl in params.items():
        if not isinstance(decl, dict):
            continue
        usable = bool(option_values(decl) or decl.get("suggest") or decl.get("groups"))
        if not usable:
            continue
        if _facet_key(str(name)) == facet:
            return True
        if str(name) == "resolution" and param_panel._resolution_role(decl) == "size" \
                and facet in ("ratio", "tier", "size"):
            return True
    return False


def audit_model(m: dict, plug: dict | None) -> list[dict]:
    issues = []
    mid = m.get("id")
    params = m.get("params") or {}
    proto = m.get("protocol") or {}
    body = {k: v for k, v in proto.items() if k in ("submit", "poll", "upload", "response")}
    refs = refs_in(body)
    cap = str(m.get("capability") or "")

    for name, decl in params.items():
        if not isinstance(decl, dict):
            continue
        typ = str(decl.get("type") or "")
        if name == "resolution" and decl.get("groups"):
            pass                                   # 有 groups 的声明本身可用
        if typ == "select":
            vals = option_values(decl)
            if not vals:
                issues.append({"code": "B", "key": name, "why": "select 没有任何选项，界面只有一个「按模板默认」"})
            else:
                if len(set(vals)) != len(vals):
                    dup = [v for v in set(vals) if vals.count(v) > 1]
                    issues.append({"code": "B", "key": name, "why": "选项值重复：%s" % dup})
                if any(re.search(r"[\u4e00-\u9fff×·]", v) for v in vals):
                    bad = [v for v in vals if re.search(r"[\u4e00-\u9fff×·]", v)]
                    issues.append({"code": "B", "key": name, "why": "选项值写成了标签文案：%s" % bad[:3]})
        elif typ in ("text", "") and name in WHITELIST_KEYS and name not in TEXT_KEYS:
            if decl.get("options"):
                continue
            if name == "resolution" and decl.get("groups"):
                continue
            if param_std.suggest_values(name, decl):
                # 后端已把 hint 里的白名单值挂成 `suggest`，应用页是「下拉 + 自定义…」
                continue
            issues.append({"code": "A", "key": name,
                           "why": "白名单键写成了自由文本：%s" % (decl.get("hint") or "无 hint")})

        if name == "resolution":
            groups = decl.get("groups") or []
            if groups and decl.get("options"):
                by_ratio = {str(g.get("ratio") or g.get("aspect") or ""): g for g in groups}
                empty = [k for k, g in by_ratio.items() if not (g.get("tiers") or g.get("options"))]
                if empty:
                    issues.append({"code": "F", "key": name, "why": "groups 里这些比例没有档位：%s" % empty[:4]})
                if len(groups) and len(by_ratio) < len(groups):
                    issues.append({"code": "F", "key": name, "why": "groups 有重复比例键"})

        # G. 能力错配：按场景表判「这类产物有没有这颗旋钮」
        if cap in ("text", "audio") and name != "prompt":
            allowed = _allowed_facets(cap, _ops_of(m))
            if _facet_key(name) not in allowed:
                issues.append({"code": "G", "key": name,
                               "why": "%s 产物的场景里没有 %s（像按视频模板批量登记的）"
                                      % (cap, _facet_key(name))})
        if name in ("duration", "seconds") and cap == "image":
            issues.append({"code": "G", "key": name, "why": "图片模型声明了时长参数"})

        # H. 老字段名：包这边已经装不进来了，存量登记还在用
        if name in param_std.LEGACY:
            issues.append({"code": "H", "key": name,
                           "why": "上游字段名，标准名是 %s（scripts/param_migrate.py 连引用一起改）"
                                  % param_std.LEGACY[name]})

    # D/E. 模板引用与声明是否对得上
    declared = set(params.keys())
    # `ratio` 可以由引擎派生：`resolution.send = "tier"` 时 `native_values()` 从用户选中的
    # 那一档补出比例（toapis / zzai 的图片契约都靠这条），不是漏声明。
    res = params.get("resolution") or {}
    derived = set()
    if isinstance(res, dict) and str(res.get("send") or "").lower() == "tier" \
            and res.get("options"):
        derived.add("ratio")
    for ref in sorted(refs - declared - derived):
        issues.append({"code": "D", "key": ref, "why": "请求模板引用了 {{params.%s}}，但没声明" % ref})
    for unused in sorted(declared - refs):
        if unused == "prompt":
            continue
        issues.append({"code": "E", "key": unused, "why": "声明了但请求模板没引用，改了不起作用"})

    # C. 插件声明过、采纳后一个值都选不到（档位收窄不算问题）
    if plug:
        for name, pdecl in (plug.get("params") or {}).items():
            pvals = option_values(pdecl) if isinstance(pdecl, dict) else []
            if not pvals:
                continue
            if not _reachable(params, _facet_key(str(name))):
                issues.append({"code": "C", "key": name,
                               "why": "插件 %s 声明了 %d 个选项，采纳后选不到任何值"
                                      % (plug.get("where"), len(pvals))})
    return issues


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", default="")
    ap.add_argument("--only", default="", help="只看这些错误码，逗号分隔")
    args = ap.parse_args()

    data = load_json(PROVIDERS)
    plugs = plugin_params()
    rows = []
    for m in data.get("models") or []:
        issues = audit_model(m, plugs.get(m.get("id")))
        if args.only:
            keep = {c.strip().upper() for c in args.only.split(",")}
            issues = [i for i in issues if i["code"] in keep]
        if issues:
            rows.append({"id": m.get("id"), "capability": m.get("capability"),
                         "enabled": m.get("enabled"), "issues": issues})

    by_code = defaultdict(int)
    for r in rows:
        for i in r["issues"]:
            by_code[i["code"]] += 1
    print("型号总数 %d，有问题 %d" % (len(data.get("models") or []), len(rows)))
    print("按类别：" + "  ".join("%s=%d" % (k, by_code[k]) for k in sorted(by_code)))
    print()
    for r in rows:
        codes = "".join(sorted({i["code"] for i in r["issues"]}))
        print("[%s] %s (%s)" % (codes, r["id"], r["capability"]))
        for i in r["issues"]:
            print("    %s %-16s %s" % (i["code"], i["key"], i["why"]))
    if args.json:
        Path(args.json).write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
        print("\n写出：%s" % args.json)
    return 0


if __name__ == "__main__":
    sys.exit(main())
