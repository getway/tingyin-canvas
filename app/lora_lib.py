# -*- coding: utf-8 -*-
"""LoRA 库：把「配置里的目录」扫成候选，并和 ComfyUI 的清单对齐。

为什么要这一层
--------------
ComfyUI 只认它自己 `object_info` 里枚举到的 lora 文件名（`LoraLoader.lora_name`），
那份清单 = ``<ComfyUI>/models/loras`` + ``extra_model_paths.yaml`` 挂载的目录。
听音这边单方面配一个目录是**加载不了**的：提交时名字对不上清单，ComfyUI 直接报
「lora_name not in list」。所以这里做的不是「让 ComfyUI 认路」，而是两件事：

1. 把用户配的目录扫成**可读的候选清单**（分类 + 中文标签 + 大小），界面才有得挑；
2. 每个候选和 ComfyUI 的枚举**对齐**：对得上的才是 ``loadable``，对不上的照样列出来
   但标灰并说明原因 —— 悄悄藏起来，用户只会遇到「明明有这个文件却说没有」。

数据：``<数据目录>/lora_dirs.json``（tmp + os.replace，R2）。空列表 = 跟随本机
ComfyUI 默认（``config.comfy_model_dirs()`` 下的 ``loras``）。文件没配过时才读
环境变量 ``SIMPLE_LORA_DIRS``（CLI / 服务器部署的口子），多个用系统路径分隔符。

约定见 AGENTS §15（工作流契约）与 §17（资源模型）：这一层只**回答有哪些 LoRA**，
不决定挂到哪个节点 —— 落点是 `app/lora_inject.py` 的事。
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Iterable, Optional

from . import comfy_shell, config, diag, sysenv

NAME = "lora_dirs.json"
# loader 只认这几种权重后缀；其余文件不是 LoRA，扫进来只会制造噪声
EXTS = (".safetensors", ".ckpt", ".pt", ".pth", ".sft")
MAX_FILES = 4000
MAX_DEPTH = 3
_TTL = 60.0

_LOCK = threading.RLock()
_CACHE: dict[str, Any] = {"entries": {}}  # key -> (ts, data)，按渠道/机器分开缓存


def path() -> Path:
    return config.DATA_DIR / NAME


def _atomic(payload: dict) -> None:
    target = path()
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    fd, tmp = tempfile.mkstemp(dir=str(target.parent), prefix=".lora-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _load() -> dict:
    """读配置文件。坏文件按「没配过」处理 —— 一个手改错的 JSON 不该让设置页打不开。"""
    try:
        data = json.loads(path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def default_dirs() -> list[Path]:
    """本机 ComfyUI 的 loras 目录（Desktop 共享库 + 安装目录 + 用户登记的模型根）。

    为什么把 ``COMFY_MODEL_DIRS`` 也算进来：那是用户在 `.env` 里列的「我的模型都在这
    几块盘」，依赖检查与下载落盘都按它算。LoRA 不跟着算，用户会在设置页看到「一个
    LoRA 都没有」——而他明明在别处放了几十个权重。
    """
    out: list[Path] = []
    seen: set[str] = set()

    def add(candidate: Path) -> None:
        key = sysenv.norm_key(candidate)
        if key in seen or not candidate.is_dir():
            return
        seen.add(key)
        out.append(candidate)

    for models in list(config.comfy_model_dirs()) + list(config.COMFY_MODEL_DIRS):
        add(models if models.name.lower() == "loras" else models / "loras")
    return out


def configured() -> dict:
    """当前生效的目录 + 它从哪来。

    优先级：``lora_dirs.json``（界面显式选择） > ``SIMPLE_LORA_DIRS``（部署口子） >
    本机 ComfyUI 默认。文件比环境变量强，理由与 `net_config` 同：桌面版每次启动都
    注入环境变量，环境变量优先的话，用户在设置里改的目录永远不生效。
    """
    data = _load()
    rows = data.get("dirs")
    if isinstance(rows, list) and rows:
        items = [Path(str(item)).expanduser() for item in rows if str(item or "").strip()]
        return {"dirs": items, "source": "file"}
    env_raw = config.env("LORA_DIRS")
    if env_raw:
        return {"dirs": sysenv.split_paths(env_raw), "source": "env"}
    return {"dirs": default_dirs(), "source": "default"}


def save(dirs: Iterable[str]) -> dict:
    """保存目录列表。不校验存在性 —— 外接硬盘没插时也得能保存，界面标灰即可。"""
    clean: list[str] = []
    seen: set[str] = set()
    for item in dirs or []:
        text = str(item or "").strip()
        if not text:
            continue
        key = sysenv.norm_key(Path(text).expanduser())
        if key in seen:
            continue
        seen.add(key)
        clean.append(text)
    if len(clean) > 8:
        raise ValueError("LoRA 目录最多 8 个：再多就不是「挑几个库」而是全盘搜索了")
    _atomic({"dirs": clean, "updated_at": int(time.time() * 1000)})
    invalidate()
    return {"dirs": clean, "source": "file" if clean else "default"}


def invalidate() -> None:
    with _LOCK:
        _CACHE["entries"] = {}


# ------------------------------------------------------------------ 与 ComfyUI 对齐

def _targets_for(channel: str = "") -> list[dict]:
    """这次清单该问哪几台机器：线程绑定（任务执行中）> 指定渠道 > 全局默认/自动调度。

    以前枚举走 comfy.object_info() 无绑定回落插件设置里的本机地址：执行端切到
    远程渠道后清单仍问本机，远程明明有 88 个 LoRA、选择器却为空
    （2026-12-22 全功能测试反馈 2）。现在按渠道展开到执行端逐台问。
    指定了不存在的渠道直接报错，不静默回落本机冒充那台机器的清单。
    """
    try:
        bound = comfy_shell.COMFY.current_target()
    except Exception:  # noqa: BLE001 - comfy 没加载时按未绑定处理
        bound = None
    if isinstance(bound, dict) and bound.get("base"):
        return [bound]
    from . import channels, exec_pool
    cid = str(channel or "").strip()
    if cid and cid not in ("auto", "any"):
        reg = channels.load()
        if not any(c.get("id") == cid for c in reg.get("channels") or []):
            raise ValueError(f"渠道不存在：{cid}（LoRA 清单按渠道枚举，不回落本机）")
    keys = channels.expand(cid)
    out: list[dict] = []
    seen: set[str] = set()
    for key in keys:
        pid, _, eid = str(key).partition(":")
        cfg = exec_pool.load(pid)
        ep = next((e for e in cfg["endpoints"] if str(e.get("id")) == eid), None)
        if ep is None:
            continue
        target = exec_pool.target_of(ep, cfg, pid)
        base = str(target.get("base") or "")
        if base and base not in seen:
            seen.add(base)
            out.append(target)
    return out


def _enum_names(targets: Optional[list[dict]] = None) -> list[str]:
    """ComfyUI 认的 lora 文件名（可多台合并）。拿不到就是空表，调用方按「未知」处理。"""
    out: list[str] = []
    scopes: list[Optional[dict]] = list(targets) if targets else [None]
    for target in scopes:
        try:
            if target is None:
                info = comfy_shell.COMFY.object_info()
            else:
                with comfy_shell.COMFY.target_scope(target):
                    info = comfy_shell.COMFY.object_info()
        except Exception as exc:  # noqa: BLE001 - 离线是常态，不该让清单接口 500
            diag.note("lora_lib._enum_names", exc)
            continue
        for class_type in ("LoraLoader", "LoraLoaderModelOnly"):
            node = info.get(class_type) or {}
            for section in ("required", "optional"):
                raw = ((node.get("input") or {}).get(section) or {}).get("lora_name")
                values = raw[0] if isinstance(raw, list) and raw and isinstance(raw[0], list) else []
                for item in values:
                    text = str(item or "")
                    if text and text not in out:
                        out.append(text)
    return out


def _tag_of(text: str) -> str:
    """按文件名猜业务类别。只用于下拉分组，猜错不影响能不能用。

    匹配的是**词干**不是子串：`action` 会命中的 `refraction`、`move` 会命中的
    `remove`（万物移除 LoRA 一度被分到「动作」里），都是分组错、找不着。
    所以先按「编辑工具」这一类排掉，再匹配动作/角色/风格/画质/加速。
    """
    name = text.lower()
    rules = (
        ("编辑", ("remove", "移除", "inpaint", "outpaint", "扩图", "eraser", "erase",
                 "wash", "clean")),
        ("动作", ("combat", "fight", "battle", "wushu", "motion", "dance", "move_",
                 "speed", "physical", "打斗", "动作", "武术")),
        ("加速", ("turbo", "lightx2v", "lightning", "step", "distill", "acceler", "cfg",
                 "dmad", "lora_4step", "4step", "8step")),
        ("角色", ("identity", "character", "role", "face", "person", "consist")),
        ("风格", ("style", "film", "art", "aesthetic", "color", "colour", "filter",
                 "柔光", "滤镜", "风格", "feverdream", "moody")),
        ("画质", ("upscale", "detail", "sharp", "depth", "hdr", "hq", "relay")),
    )
    for label, keys in rules:
        if any(key in name for key in keys):
            return label
    return "其它"


def _short(name: str) -> str:
    """下拉里显示的名字：去掉目录与后缀，太长的不占满一行。"""
    base = str(name or "").replace("\\", "/").rsplit("/", 1)[-1]
    for ext in EXTS:
        if base.lower().endswith(ext):
            base = base[: -len(ext)]
            break
    return base or str(name or "")


def _walk(root: Path) -> list[Path]:
    """递归找权重文件，限深限量。走 scandir 而不是 rglob：397 个风格的目录下
    rglob 会把每个子目录的 DirEntry 都建一遍对象，首次进设置页要等好几秒。"""
    out: list[Path] = []
    stack: list[tuple[Path, int]] = [(root, 0)]
    while stack and len(out) < MAX_FILES:
        current, depth = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            if len(out) >= MAX_FILES:
                break
            try:
                if entry.is_dir():
                    if depth < MAX_DEPTH and not entry.name.startswith("."):
                        stack.append((Path(entry.path), depth + 1))
                    continue
                if not entry.is_file():
                    continue
                if Path(entry.name).suffix.lower() not in EXTS:
                    continue
            except OSError:
                continue
            out.append(Path(entry.path))
    return out


def _rel_of(file: Path, root: Path) -> str:
    """相对 loras 根的路径，用反斜杠 —— ComfyUI 的枚举就是这种写法（`Krea2\\x.safetensors`）。"""
    try:
        rel = file.relative_to(root)
    except ValueError:
        rel = Path(file.name)
    return str(rel).replace("/", "\\")


def _align(rel: str, enum_index: dict[str, str], by_base: dict[str, list[str]]) -> str:
    """在 ComfyUI 的枚举里找同一个文件，返回它认的那条名字（找不到返回空串）。

    三级匹配：相对路径（最准）→ 文件名唯一命中（目录结构不同但确实是同一个文件）→
    放弃。不做模糊匹配：把「看起来像」的权重挂上去，出图变了没人查得出来。
    """
    hit = enum_index.get(rel.lower())
    if hit:
        return hit
    base = rel.replace("\\", "/").rsplit("/", 1)[-1].lower()
    candidates = by_base.get(base) or []
    return candidates[0] if len(candidates) == 1 else ""


# ------------------------------------------------------------------ 清单

def library(fresh: bool = False, channel: str = "") -> dict:
    """扫目录 + 对齐枚举，返回给界面/接口的完整清单（带 60 秒缓存）。

    ``channel`` 指定按哪条渠道的执行端枚举（节点钉了渠道时前端传过来）；
    不传就跟随全局默认/自动调度。目标全是远程机器时不扫本机目录——
    本机文件在远程加载不了，列出来只会误导；清单只认远程枚举。
    """
    from .url_kinds import is_local_url
    targets = _targets_for(channel)
    bases = tuple(str(t.get("base") or "") for t in targets)
    local = (not bases) or any(is_local_url(b) for b in bases)
    conf = configured()
    dirs = [Path(item) for item in conf["dirs"]] if local else []
    key = (tuple(sysenv.norm_key(item) for item in dirs), bases,
           str(channel or ""))
    with _LOCK:
        hit = _CACHE["entries"].get(key)
        if not fresh and hit and (time.time() - hit[0]) < _TTL:
            return json.loads(json.dumps(hit[1]))

    enum = _enum_names(targets)
    enum_index = {item.lower(): item for item in reversed(enum)}
    by_base: dict[str, list[str]] = {}
    for item in enum:
        base = item.replace("\\", "/").rsplit("/", 1)[-1].lower()
        by_base.setdefault(base, []).append(item)

    seen: dict[str, dict] = {}
    dir_rows: list[dict] = []
    for root in dirs:
        exists = root.is_dir()
        files = _walk(root) if exists else []
        dir_rows.append({"path": str(root), "exists": exists, "count": len(files)})
        for file in files:
            rel = _rel_of(file, root)
            matched = _align(rel, enum_index, by_base)
            name = matched or rel
            dedupe = name.lower()
            if dedupe in seen:
                continue
            try:
                size = file.stat().st_size
            except OSError:
                size = 0
            parts = rel.replace("/", "\\").split("\\")
            seen[dedupe] = {
                "name": name, "label": _short(name), "rel": rel,
                "category": parts[0] if len(parts) > 1 else "根目录",
                "tag": _tag_of(rel), "dir": str(root), "path": str(file),
                "size": int(size), "loadable": bool(matched), "in_library": True,
                "reason": "" if matched else
                          "ComfyUI 没枚举到这个文件：把它放进 models/loras（或在 "
                          "extra_model_paths.yaml 里挂上这个目录）再重启 ComfyUI",
            }
    # 枚举里有、但不落在已配目录里的（其它已被 extra_model_paths 挂载的库）：
    # 照样可选 —— 用户配的目录是「方便挑」，不该变成白名单。
    for item in enum:
        dedupe = item.lower()
        if dedupe in seen:
            continue
        seen[dedupe] = {
            "name": item, "label": _short(item), "rel": item,
            "category": item.replace("/", "\\").split("\\")[0]
                        if "\\" in item.replace("/", "\\") else "根目录",
            "tag": _tag_of(item), "dir": "", "path": "",
            "size": 0, "loadable": True, "in_library": False, "reason": "",
        }

    items = sorted(seen.values(), key=lambda row: (row["tag"], row["label"].lower()))
    groups: dict[str, list[dict]] = {}
    for row in items:
        groups.setdefault(row["tag"], []).append(row)
    order = ["动作", "角色", "风格", "画质", "编辑", "加速", "其它"]
    grouped = [{"id": tag, "label": tag, "items": groups[tag]}
               for tag in order if groups.get(tag)]

    data = {
        "dirs": dir_rows,
        "source": conf["source"],
        "groups": grouped,
        "items": items,
        "total": len(items),
        "loadable": sum(1 for row in items if row["loadable"]),
        # 渠道信息只在按渠道查询时附带：不带渠道的旧调用形状不变
        "comfy": {"online": bool(enum), "names": len(enum),
                  **({"bases": list(bases), "channel": str(channel),
                      "remote": bool(bases) and not local} if channel else {})},
    }
    with _LOCK:
        _CACHE["entries"][key] = (time.time(), data)
    return json.loads(json.dumps(data))


def names(channel: str = "") -> list[str]:
    """ComfyUI 认的全部 lora 名（给注入层校验用；任务线程里自动按绑定机器）。"""
    return [row["name"] for row in library(channel=channel)["items"] if row["loadable"]]


def resolve(value: str, channel: str = "") -> str:
    """把一个用户填的值对齐成 ComfyUI 认的名字。

    认三种写法：枚举原名、文件名（唯一命中）、``目录\\文件名`` 但大小写/分隔符不同。
    对不上返回空串 —— 调用方必须把这个当错误报出去，不能静默塞一个 ComfyUI
    不认识的名字（那会变成「任务 200，执行端报 lora 不存在」）。
    """
    text = str(value or "").strip()
    if not text:
        return ""
    rows = library(channel=channel)["items"]
    norm = text.replace("/", "\\").lower()
    for row in rows:
        if str(row["name"]).lower() == norm and row["loadable"]:
            return str(row["name"])
    base = norm.rsplit("\\", 1)[-1]
    hits = [str(row["name"]) for row in rows
            if row["loadable"] and str(row["name"]).replace("/", "\\").lower().rsplit("\\", 1)[-1] == base]
    return hits[0] if len(hits) == 1 else ""


def lookup(value: str, channel: str = "") -> Optional[dict]:
    """按名字取一条清单记录（含 loadable / reason / 标签）。"""
    norm = str(value or "").strip().replace("/", "\\").lower()
    if not norm:
        return None
    for row in library(channel=channel)["items"]:
        if str(row["name"]).replace("/", "\\").lower() == norm:
            return row
    base = norm.rsplit("\\", 1)[-1]
    hits = [row for row in library(channel=channel)["items"]
            if str(row["name"]).replace("/", "\\").lower().rsplit("\\", 1)[-1] == base]
    return hits[0] if len(hits) == 1 else None
