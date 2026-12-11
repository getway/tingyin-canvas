# -*- coding: utf-8 -*-
"""工作流耗时画像：采样跑完之后还要多久，只靠实测，不靠猜。

为什么需要这一层：
  ComfyUI 的采样百分比分母是「步数」，不是「时间」。一条视频任务采样结束之后
  还要做音频解码、视频解码、编码合流，这段占总时长的三到四成——拿百分比反推
  剩余时间，必然偏小；更糟的是百分比停在 100% 之后还会静置很久，用户以为卡死。

  要让 ETA 说得准，必须知道「采样之外那段有多长」。这个比例没法写死：不同模板、
  不同分辨率、不同帧数差几倍。所以这里只做一件事——**每次任务收尾时记一笔实测**，
  按工作流指纹累计成 EMA，供 progress_hub 把采样耗时换算成总耗时。

只存派生量，不存原始样本：这是一份经验值，不是审计日志。
工程约束：懒加载 + mtime 缓存（读路径不碰锁外的 IO）；写盘 tmp + os.replace（R2），
任何异常静默降级——画像写不进去只影响 ETA 精度，绝不能影响任务。
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Optional

from . import config

# 新样本权重：太大会被一次异常任务带偏，太小又跟不上模板变更
ALPHA = 0.35
# 一条签名 ≈ 一套模板的一种负载；几百条够用，超了删最久没更新的
MAX_ENTRIES = 400
# 单笔样本的合理性边界：tail/sample 落在 0~20 倍之外的不进画像
RATIO_MAX = 20.0
# sample_s 太小的样本没有统计意义（取整误差就能把比例放大到几倍）
MIN_SAMPLE_S = 0.3

_LOCK = threading.Lock()
_PATH_OVERRIDE: Optional[Path] = None
# {"path":, "mtime":, "data": {}}；mtime 变了就重读（冻结版升级会覆写这份文件）
_CACHE: dict[str, Any] = {"path": "", "mtime": -1.0, "data": {}}


def path() -> Path:
    """画像文件位置（可被测试改写）。跟 data 走，迁库时整目录搬。"""
    return _PATH_OVERRIDE or (Path(config.DATA_DIR) / "gen_profiles.json")


def signature(workflow: dict, steps: int = 0) -> str:
    """同一条工作流的稳定指纹：节点类型多重集 + 采样总步数。

    刻意不含节点号、seed、文件名：那些每次都变，含进去就一条签名一个样本，
    永远攒不出经验。模板升级（加一个无关节点）会开一条新签名——宁可重新攒两次，
    也不要把两种负载混进同一个 EMA。
    """
    classes = sorted(str(node.get("class_type") or "")
                     for node in (workflow or {}).values() if isinstance(node, dict))
    raw = "|".join(classes) + "#steps=%d" % int(steps or 0)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:12]


def _load() -> dict:
    target = path()
    try:
        mtime = target.stat().st_mtime
    except OSError:
        return {}
    if _CACHE["path"] == str(target) and _CACHE["mtime"] == mtime:
        return _CACHE["data"]
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    entries = raw.get("entries") if isinstance(raw, dict) else None
    data = {str(key): dict(item) for key, item in (entries or {}).items()
            if isinstance(item, dict)}
    _CACHE.update({"path": str(target), "mtime": mtime, "data": data})
    return data


def _save(data: dict) -> None:
    target = path()
    payload = {"version": 1, "entries": data}
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(target.name + f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, target)
        _CACHE.update({"path": str(target), "mtime": target.stat().st_mtime, "data": data})
    except Exception:  # noqa: BLE001 - 画像写不进去只是 ETA 变粗，不影响生成
        pass


def _mix(previous: float, current: float, samples: int) -> float:
    """前两次跳得动（样本少时先跟上），之后固定权重稳住。"""
    alpha = 0.5 if samples <= 0 else ALPHA
    return round(previous + (current - previous) * alpha, 4)


def _trim(data: dict) -> None:
    if len(data) <= MAX_ENTRIES:
        return
    oldest = sorted(data, key=lambda key: float(data[key].get("ts") or 0))
    for key in oldest[:len(data) - MAX_ENTRIES]:
        data.pop(key, None)


def record(sig: str, sample_s: float, tail_s: float) -> bool:
    """记一笔实测：采样耗时 + 采样结束到执行成功的耗时。

    比例（tail/sample）是主数据：它比绝对秒更能迁移——帧数翻倍时两段一起变长，
    比值基本不变；绝对秒换台机器就失效了。
    """
    if not sig:
        return False
    try:
        sample_s, tail_s = float(sample_s), float(tail_s)
    except (TypeError, ValueError):
        return False
    if sample_s < MIN_SAMPLE_S or tail_s < 0:
        return False
    ratio = tail_s / sample_s
    if not (0.0 <= ratio <= RATIO_MAX):
        return False               # 机器被挂起 / 排队夹在中间，这种样本会带偏画像
    with _LOCK:
        data = _load()
        item = dict(data.get(sig) or {})
        samples = int(item.get("n") or 0)
        # 用 in 判断而不是 `or`：tail_ratio 真的可能是 0（尾部几乎不耗时），
        # 被当成假值会让每一次都重新初始化
        previous_ratio = float(item["tail_ratio"]) if "tail_ratio" in item else ratio
        previous_sample = float(item["sample_s"]) if "sample_s" in item else sample_s
        item["tail_ratio"] = _mix(previous_ratio, ratio, samples)
        item["sample_s"] = _mix(previous_sample, sample_s, samples)
        item["n"] = samples + 1
        item["ts"] = time.time()
        data[sig] = item
        _trim(data)
        _save(data)
    return True


def profile(sig: str) -> Optional[dict]:
    """某条工作流的经验值；没攒过就返回 None（调用方据此拒绝编 ETA）。"""
    if not sig:
        return None
    with _LOCK:
        item = dict(_load().get(str(sig)) or {})
    if not item:
        return None
    try:
        ratio = float(item.get("tail_ratio"))
        sample = float(item.get("sample_s"))
    except (TypeError, ValueError):
        return None
    if ratio < 0 or sample <= 0:
        return None
    return {"tail_ratio": ratio, "sample_s": sample, "n": int(item.get("n") or 0)}


def snapshot() -> dict:
    """给体检/测试看一眼：存了几条、文件在哪。"""
    with _LOCK:
        return {"entries": len(_load()), "path": str(path())}


def reset_for_tests(target: Optional[Path] = None) -> None:
    """测试用：清空内存与（可选）换一个文件，不碰真实数据目录。"""
    global _PATH_OVERRIDE
    with _LOCK:
        _PATH_OVERRIDE = target
        _CACHE.update({"path": "", "mtime": -1.0, "data": {}})
