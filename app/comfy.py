# -*- coding: utf-8 -*-
"""ComfyUI 客户端：上传、object_info、提交、轮询、下载输出。"""
from __future__ import annotations

import ast
import hashlib
import json
import logging
import os
import re
import threading
import time
import urllib.parse
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Optional

import httpx

from . import (channel_plugins, comfy_result, comfy_shell, config, http_pool, media,
               node_meta, proxy_env, workflow_probe, workflow_slots)

log = logging.getLogger("storyboard.comfy")

_INFO_LOCK = threading.Lock()
# 多端点池下每台机器的 object_info 可能不同（装了不同的模型 / 节点包），
# 所以缓存按 base 分键，不能像单端点时那样全进程共用一份。
_INFO_CACHE: dict[str, Any] = {}
_INFO_TTL = 60.0
# 整份 object_info 是 4000+ 节点 / 9MB 量级，ComfyUI 现场生成要 4-5 秒。它只在
# 「建模型目录时反查 seed 上限 / 下拉候选」被读，而这类信息一天里几乎不变，所以
# 内存过期不该让请求去等网络（先回上一次的快照，网络交给后台线程）。进程重启后
# 内存是空的，此时读磁盘快照（9MB JSON ≈ 60-100ms）—— 那 4-5 秒的「首次打开卡」
# 本质是重启后缓存为空，不是 TTL 太短。
_INFO_DISK_MAX_AGE = 7 * 24 * 3600.0
_INFO_REFRESHING: set[str] = set()
# 节点表拉取失败短缓存：ComfyUI 正在重启/没开时，一次提交前的三步校验
# （模型名、节点、必填默认值）会各自走一次 object_info，各等满 30 秒才超时，
# 任务在「排队中」白挂 90 秒。失败记 3 秒，后续调用立刻按「查不到」跳过，
# 由真正提交那一步报出明确的连不上。
_INFO_FAIL: dict[str, tuple[float, str]] = {}
_INFO_FAIL_TTL = 3.0

# 单节点声明缓存：只关心一两个节点的场景（可选值校验、参数面板）不必拉全量。
# 键带上 base，多端点池下 A 机有的节点 B 机不一定有。
_CLASS_CACHE: dict[tuple[str, str], dict] = {}

# 「这个输入声明里没有默认值」的哨兵：`None` 本身可能是合法默认值（某些枚举），不能用它表示缺失。
_NO_DEFAULT = object()
_CLASS_TTL = 30.0

# ---------------------------------------------------------------- 执行端路由
# 多 URL 池下，一次任务的 submit / history / cancel / view 必须打在**同一台**机器上：
# 提交给 A 机却去 B 机查 history，任务会一直查不到结果直到超时。调度只在任务线程
# 入口做一次，选中结果绑到 thread-local；prompt_id → target 的映射给 HTTP 线程里的
# 进度查询 / 取消补一次绑定。没绑定时行为与改造前完全一致（读默认渠道）。
_TARGET_LOCAL = threading.local()
_PROMPT_TARGETS: dict[str, dict] = {}
_PROMPT_TARGET_LOCK = threading.Lock()


def bind_target(target: Optional[dict]) -> None:
    """给当前线程绑定选中的执行端；传 None 等于清掉。"""
    _TARGET_LOCAL.target = target if isinstance(target, dict) and target.get("base") else None


def clear_target() -> None:
    _TARGET_LOCAL.target = None


def current_target() -> Optional[dict]:
    return getattr(_TARGET_LOCAL, "target", None)


def target_of(prompt_id: str) -> Optional[dict]:
    with _PROMPT_TARGET_LOCK:
        return _PROMPT_TARGETS.get(str(prompt_id or ""))


@contextmanager
def _prompt_scope(prompt_id: str):
    """按 prompt_id 恢复执行端；当前线程已绑定时不覆盖。"""
    if current_target() is None:
        hit = target_of(prompt_id)
        if hit:
            bind_target(hit)
            try:
                yield
            finally:
                clear_target()
            return
    yield


@contextmanager
def target_scope(target: Optional[dict]):
    """临时把调用打到指定执行端（手动操作那类「用户点名要某台机器」的场景）。

    与 `_prompt_scope` 的区别：这是**用户显式选的**，所以当前线程已绑定时
    也不让位 —— 用户点名 A 机，就不能因为线程里恰好绑着 B 机而改打 B 机。
    传空（或没有 base）时什么都不做，行为与不包这一层完全一致。
    """
    hit = target if isinstance(target, dict) and target.get("base") else None
    if hit is None:
        yield
        return
    previous = current_target()
    bind_target(hit)
    try:
        yield
    finally:
        bind_target(previous)


def _current_base() -> str:
    target = current_target()
    return target["base"] if target else channel_plugins.resolve()["base"]


def _clean_targets(targets: Optional[list]) -> list[dict]:
    """去重（同 base 只传一次）并丢掉没有 base 的条目。"""
    out: list[dict] = []
    seen: set[str] = set()
    for item in targets or []:
        if not isinstance(item, dict):
            continue
        base = str(item.get("base") or "").strip().rstrip("/")
        if not base or base in seen:
            continue
        seen.add(base)
        out.append({**item, "base": base})
    return out


def current_targets() -> list[dict]:
    """本次「素材上传」要传的机器清单；空表示按默认渠道单端。"""
    return list(getattr(_TARGET_LOCAL, "targets", None) or [])


@contextmanager
def upload_multi_scope(targets: Optional[list]):
    """把**素材上传**分发到全部候选执行端。

    为什么不能只传第一台：执行池选机发生在提交时，上传发生在组请求时，
    两者不是同一时刻，池子完全可能把任务派给没收到素材的另一台——
    单端时看不出来，多端时就是「Invalid image file」。
    上传不像提交，重复传同一份到 N 台是幂等的（同名覆盖），没有副作用。

    与 `target_scope` 的区别：那个是「这一次调用只打这台」，这个是「这几台都要」。
    """
    cleaned = _clean_targets(targets)
    if not cleaned:
        yield
        return
    previous = getattr(_TARGET_LOCAL, "targets", None)
    _TARGET_LOCAL.targets = cleaned
    try:
        yield
    finally:
        _TARGET_LOCAL.targets = previous


def _bound_timeout(key: str, fallback: float) -> float:
    """四档超时（request / poll / interval / download）来自选中端点的执行契约。"""
    target = current_target()
    times = target.get("timeouts") if isinstance(target, dict) else None
    if isinstance(times, dict):
        try:
            return float(times.get(key) or fallback)
        except (TypeError, ValueError):
            pass
    return fallback


class ComfyError(RuntimeError):
    pass


class ComfyNodeMissing(ComfyError):
    """问过了，这个 ComfyUI 上确实没有这个节点类（404）。

    和「问不到」（服务没起、超时）必须分开：前者可以据此改走别的支路，
    后者只能保持原样让真实错误露出来。见 `object_info_class`。
    """


class ComfyValidation(ComfyError):
    """提交被校验拒了，且响应里带着「我这儿有哪些候选」。

    单独一种异常是为了让调用方能**自动修一次**：ComfyUI 的候选清单是它此刻真实
    认得的那一份，比我们缓存的节点表可信。别的失败（缺节点、连线错）改名没用，
    照旧抛 `ComfyError`，不让人误以为重试能解决问题。
    """

    def __init__(self, message: str, body: Optional[dict] = None):
        super().__init__(message)
        self.body = body if isinstance(body, dict) else {}


_LIST_DETAILS_RX = re.compile(
    r"([A-Za-z_][\w.\-]*)\s*:\s*(.+?)\s+not in\s+(\[.*\])\s*$", re.S)


def value_repairs(body: Optional[dict]) -> list[dict]:
    """从校验失败响应里挑出「这个名字不在清单内」的条目，连候选清单一起交出来。

    返回 `[{node, class_type, input, value, options}]`。两种响应形态都认：
    新版把结构化字段放在 `extra_info`（`input_name` / `received_value` /
    `input_config`），老版只有一句 python 味的 `details`
    （`vae_name: 'A/b.safetensors' not in ['A\\\\b.safetensors', ...]`）。
    只认这一类错误 —— 别的校验失败改名也修不好。
    """
    found: list[dict] = []
    if not isinstance(body, dict):
        return found
    for node_id, info in (body.get("node_errors") or {}).items():
        info = info if isinstance(info, dict) else {}
        for item in info.get("errors") or []:
            item = item if isinstance(item, dict) else {}
            kind = str(item.get("type") or "")
            message = str(item.get("message") or "")
            if kind != "value_not_in_list" and "not in list" not in message.lower():
                continue
            extra = item.get("extra_info") if isinstance(item.get("extra_info"), dict) else {}
            name = str(extra.get("input_name") or "")
            value = extra.get("received_value")
            options = extra.get("input_config")
            if isinstance(options, list) and options and isinstance(options[0], list):
                options = options[0]
            if not name or not isinstance(value, str) or not isinstance(options, list):
                name, value, options = _repair_from_details(str(item.get("details") or ""))
            if not name or not isinstance(value, str):
                continue
            found.append({
                "node": str(node_id),
                "class_type": str(info.get("class_type") or ""),
                "input": name,
                "value": value,
                "options": [str(one) for one in (options or []) if isinstance(one, str)],
            })
    return found


def _repair_from_details(text: str) -> tuple[str, Any, list]:
    """从 `输入名: '值' not in [...]` 这句里抠出输入名、值和候选清单。"""
    hit = _LIST_DETAILS_RX.search(text or "")
    if not hit:
        return "", "", []
    name, raw = hit.group(1), hit.group(2).strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "'\"":
        raw = raw[1:-1]
    options = _loose_list(hit.group(3))
    return (name, raw, options) if options else ("", "", [])


def _loose_list(text: str) -> list:
    """把 `['a', 'b']` 这种清单文本变成字符串列表。

    先用 `ast.literal_eval`：对面按 repr 输出时反斜杠已经转义过，这是正路
    （实测 ComfyUI 的 details 就是 `repr` 形态）。对面要是不转义，literal_eval
    会因为 `\\x` 不是合法转义而炸 —— 那时退回「按逗号切、去引号」，只求把候选名
    原样拿出来。宁可格式糙一点，也别把一条能自动修的错误变成修不了。
    """
    try:
        options = ast.literal_eval(text)
        if isinstance(options, list):
            picked = [one for one in options if isinstance(one, str)]
            if picked:
                return picked
    except (ValueError, SyntaxError):
        pass
    body = str(text or "").strip()
    if body.startswith("[") and body.endswith("]"):
        body = body[1:-1]
    return [part.strip().strip("'\"") for part in body.split(",") if part.strip()]


def clear_info_cache(disk: bool = True) -> None:
    """切换渠道后别把旧主机的 object_info 发给新主机。

    `disk=True` 连磁盘快照一起作废：换端点（或启停插件改变节点集合）之后，旧机器
    的节点表不只是「旧」，而是「错的」，不能靠 TTL 慢慢过期。
    """
    bases: list[str] = []
    with _INFO_LOCK:
        bases = list(_INFO_CACHE)
        _INFO_CACHE.clear()
        _INFO_FAIL.clear()
        _CLASS_CACHE.clear()
    if disk:
        try:
            cache_dir = _info_cache_dir()
            if cache_dir.is_dir():
                for path in cache_dir.glob("object_info-*.json"):
                    path.unlink(missing_ok=True)
        except Exception:  # noqa: BLE001 - 清缓存失败不该让配置写入失败
            pass


def _info_cache_dir() -> Path:
    # 按调用取 config.DATA_DIR（测试会把它换到临时目录），不要在 import 期算成常量。
    return Path(config.DATA_DIR) / "cache"


def _info_snapshot_path(base: str) -> Path:
    key = hashlib.sha1(str(base or "").encode("utf-8")).hexdigest()[:16]
    return _info_cache_dir() / f"object_info-{key}.json"


def _read_info_snapshot(base: str) -> Optional[tuple[dict, float]]:
    """读磁盘快照；损坏或过期返回 None。"""
    try:
        raw = json.loads(_info_snapshot_path(base).read_text(encoding="utf-8"))
        data, ts = raw.get("data"), float(raw.get("ts") or 0)
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(data, dict) or not data or time.time() - ts > _INFO_DISK_MAX_AGE:
        return None
    return data, ts


def _write_info_snapshot(base: str, data: dict, ts: float) -> None:
    path = _info_snapshot_path(base)
    tmp = path.with_suffix(".tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps({"ts": ts, "base": base, "data": data}), encoding="utf-8")
        os.replace(tmp, path)
    except Exception:  # noqa: BLE001
        tmp.unlink(missing_ok=True)


def _fetch_info(base: str) -> dict:
    try:
        # 连不上要快失败（3 秒），别让一次任务提交卡在 connect 上 30 秒；
        # 读大表本身给足时间（4000+ 节点约 5 秒）。
        with _client(httpx.Timeout(30.0, connect=3.0)) as client:
            response = client.get("/object_info")
            response.raise_for_status()
            data = response.json()
    except Exception as exc:  # noqa: BLE001 - 统一成 ComfyError，调用方按同一个契约处理
        raise ComfyError(f"读取 ComfyUI object_info 失败：{exc}") from exc
    if not isinstance(data, dict):
        raise ComfyError("读取 ComfyUI object_info 失败：返回的不是节点表")
    return data


def _announce(data: dict) -> dict:
    """节点表到手就交给 `node_meta` 建索引（哪些类算素材加载器 / autogrow 上限）。

    为什么挂在这里：素材加载器的类表、autogrow 的槽位上限本来就写在 ComfyUI 的
    `/object_info` 里，代码里再抄一份必然落后（六个模块各抄过一遍，加一个类要改六处）。
    挂成「拿到表就灌」，任何调用方拉过一次节点表，全进程的分类就是机器真值；
    问不到（离线 / 单测）时 `node_meta` 自己退回数据文件 `workflows/_spec/node_meta.json`。
    """
    try:
        from . import node_meta

        node_meta.discover(data)
    except Exception:  # noqa: BLE001 - 分类元数据坏了绝不能挡节点表
        pass
    return data


def cached_info() -> dict:
    """内存里现有的节点表；没有返回空 dict。**绝不联网**（给离线路径做预热用）。"""
    base = _current_base()
    with _INFO_LOCK:
        hit = _INFO_CACHE.get(base)
    return hit["data"] if hit and isinstance(hit.get("data"), dict) else {}


def _store_info(base: str, data: dict) -> None:
    ts = time.time()
    with _INFO_LOCK:
        _INFO_CACHE[base] = {"data": data, "ts": ts}
        if len(_INFO_CACHE) > 16:
            oldest = sorted(_INFO_CACHE, key=lambda k: _INFO_CACHE[k]["ts"])[:-8]
            for key in oldest:
                _INFO_CACHE.pop(key, None)
    _write_info_snapshot(base, data, ts)


def _refresh_info_async(base: str, target: Optional[dict]) -> None:
    """后台刷一次。同一 base 只排一个 —— 首屏几个接口同时发现缓存过期时，
    别把 ComfyUI 打成并发拉 9MB。失败就静默留着旧快照，下次再试。"""
    with _INFO_LOCK:
        if base in _INFO_REFRESHING:
            return
        _INFO_REFRESHING.add(base)

    def run() -> None:
        # 后台线程没有请求上下文，端点跟着快照走；否则多端点池下会去拉默认端点的
        # 节点表，再以 base 的名字写进缓存 —— 张冠李戴比慢严重得多。
        bind_target(target)
        try:
            data = _fetch_info(base)
        except Exception:  # noqa: BLE001 - 后台刷新失败不该冒泡到任何请求
            data = None
        try:
            if data:
                _store_info(base, data)
        finally:
            with _INFO_LOCK:
                _INFO_REFRESHING.discard(base)

    try:
        threading.Thread(target=run, name="comfy-info-refresh", daemon=True).start()
    except Exception:  # noqa: BLE001 - 线程起不来就退回「用旧快照」，不是错误
        with _INFO_LOCK:
            _INFO_REFRESHING.discard(base)


def _client(timeout: Optional[float] = None, channel: str = "",
            target: Optional[dict] = None) -> http_pool.ClientHandle:
    # 代理口径（app/proxy_env.py）：回环直连（HTTP_PROXY 会把 127.0.0.1 也送去
    # 代理，实测 WinError 10061），远端渠道尊重系统代理（代理网下直连全挂）。
    # 优先级：显式 target > 线程绑定（任务选中了端点）> 渠道注册表默认执行端。
    bound = target if isinstance(target, dict) and target.get("base") else current_target()
    if bound:
        base = str(bound["base"])
        headers = bound.get("headers") or {}
        default_timeout = float(bound.get("timeout") or config.COMFY_TIMEOUT)
    else:
        resolved = channel_plugins.resolve(channel)
        base, headers = resolved["base"], resolved["headers"] or {}
        default_timeout = float(resolved["timeout"] or config.COMFY_TIMEOUT)
    # follow_redirects 必须关着：httpx 对 301/302/303 会把 POST 降级成 GET 并丢掉
    # 请求体 —— 上传"成功"了但图没落盘，任务运行时才报 Invalid image file。
    # 远程反代（http→https、补尾斜杠）很爱回 3xx，所以由 `_upload_once` 自己识别
    # 并给出「把执行端地址配成最终地址」的明确报错，而不是让跳转悄悄吃掉 body。
    # 走共享连接池：轮询复用 keep-alive，避免每条 800ms 进度查询都留一格 TIME_WAIT
    # 把 Windows 的 16384 个动态端口打光（WinError 10048，见 app/http_pool.py）。
    return http_pool.shared(base, timeout=timeout or default_timeout,
                            headers=headers or None,
                            proxy_kwargs=proxy_env.httpx_kwargs(base),
                            follow_redirects=False)


def online() -> bool:
    try:
        with _client(3) as client:
            return client.get("/system_stats").status_code == 200
    except Exception:
        return False


def system_stats() -> dict:
    try:
        with _client(5) as client:
            response = client.get("/system_stats")
            response.raise_for_status()
            return response.json()
    except Exception as exc:
        raise ComfyError(f"ComfyUI 不可达：{exc}") from exc


def alive(target: Optional[dict] = None, timeout: float = 1.5) -> bool:
    """最轻探活：HEAD /system_stats。给「默认机死了换一台读状态」这类只读调度用。

    只把 5xx / 连不上当死；404/405 之类的实现差异当活（同 `_live_targets`），
    宁可多试一台也不能漏掉真在跑的机器。默认 1.5s 是因为侧栏 5s 轮询一次，
    死机不能把这一轮拖满超时。
    """
    try:
        with _client(timeout, target=target) as client:
            return client.head("/system_stats").status_code < 500
    except Exception:
        return False


def _upload_once(name: str, source, content_type: str, target: Optional[dict],
                 timeout: float) -> str:
    """把一份素材传到**一台**机器，返回 ComfyUI 侧文件名。

    ``source`` 可以是 bytes（小文件）或已经打开的文件对象（大文件流式）。
    """
    base = str((target or {}).get("base") or "")
    try:
        with _client(timeout, target=target) as client:
            base = str(client.base_url).rstrip("/")
            response = client.post(
                "/upload/image",
                files={"image": (name, source, content_type or "application/octet-stream")},
                data={"overwrite": "true"},
            )
            if 300 <= response.status_code < 400:
                # 不带 body 跟随 301/302 等于把图丢掉（httpx 会把 POST 降级成 GET），
                # 所以这里一次都不跟，直接把「跳去哪」告诉用户去改配置。
                location = response.headers.get("location") or "(未给 Location)"
                raise ComfyError(
                    f"上传到 ComfyUI（{base}）被重定向（{response.status_code} → {location}）："
                    "跳转会丢掉请求体，请把执行端地址直接配成最终地址（含 https / 尾斜杠）")
            if response.status_code != 200:
                raise ComfyError(_error_text(response))
            data = response.json()
    except ComfyError:
        raise
    except OSError as exc:
        raise ComfyError(f"读取素材失败：{exc}") from exc
    except Exception as exc:
        # 带上地址：换过端口 / 多执行端时，光看「连接被拒绝」没法判断打到了哪台
        where = "（%s）" % base if base else ""
        raise ComfyError(f"上传到 ComfyUI{where}失败：{exc}") from exc
    subfolder = str(data.get("subfolder") or "").strip("/")
    uploaded = str(data.get("name") or name)
    return f"{subfolder}/{uploaded}" if subfolder else uploaded


def _upload_dispatch(name: str, opener, content_type: str, timeout: float) -> str:
    """按当前绑定决定传一台还是传一串。

    ``opener()`` 每次调用返回一份可发送的 source：多端时要重开文件句柄，
    同一个句柄第二次发出去是空的（流已读完）。

    多台**并行**发（2026-12-12）：以前是串行 for，5 台执行端（1 台本机 + 4 台云端）
    的往返一份份累加——1.7MB 参考图就要 2–3 秒，换成 10MB 级素材直接顶满前端
    20 秒超时（用户报「请求超时 20s：/api/upload/ensure」）。上传是幂等的、
    各台互不依赖，并行后总耗时约等于最慢那一台，不再按台数翻倍。
    每台在自己的线程里 opener()，文件句柄不跨线程复用。
    """
    targets = current_targets()
    if not targets:
        return _upload_once(name, opener(), content_type, current_target(), timeout)
    targets = _live_targets(targets)
    if len(targets) == 1:
        source = opener()
        try:
            return _upload_once(name, source, content_type, targets[0], timeout)
        finally:
            _close_source(source)
    done: list[str] = []
    failures: list[str] = []

    def _one(target: dict) -> str:
        source = opener()
        try:
            return _upload_once(name, source, content_type, target, timeout)
        finally:
            _close_source(source)

    with ThreadPoolExecutor(max_workers=min(8, len(targets)),
                            thread_name_prefix="comfy-upload") as pool:
        futures = {pool.submit(_one, target): target for target in targets}
        for future, target in futures.items():
            try:
                done.append(future.result())
            except ComfyError as exc:
                failures.append(str(exc))
            except Exception as exc:  # noqa: BLE001 - 单台异常不拖垮其它台
                failures.append(f"{target.get('base') or ''}：{exc}")
    if not done:
        raise ComfyError("；".join(failures) or "上传到 ComfyUI 失败")
    if failures:
        # 不把整批判失败：传到的机器能跑，任务大概率会落到它上面。
        # 但要留痕 —— 任务真被派到没图那台时，日志里能对上「这台没收到」。
        log.warning("素材 %s 分发到 %d/%d 台成功，失败：%s",
                    name, len(done), len(targets), "；".join(failures))
    # 各台都用同一个 name + overwrite，返回名一致；这里取任意一个即可
    return done[0]


def _close_source(source) -> None:
    """httpx 只读不关用户给的文件对象；Windows 下句柄不释放，这个素材
    后面就删不掉/覆盖不了（WinError 32）。多端时每台一个句柄，必须自己收。"""
    close = getattr(source, "close", None)
    if callable(close):
        close()


def _live_targets(targets: list) -> list:
    """上传前并发探一次「这台现在能不能接请求」，把 5xx / 连不上的剔出去。

    为什么值得先探：执行池里常留着一批过期的云端临时实例（x-gpu 这类），
    它们的 ComfyUI 回 503「实例可能正在启动中」，但上传请求会先把整包 body
    发完才收到 503 —— 6MB 参考图 × 4 台失效机器 = 24MB 白传，每张参考图
    都要重来一遍（它们永远不会「已有这个文件」，复用判定永远 False）。
    实测这就是「请求超时 20s：/api/upload/ensure」（2026-12-12）。

    HEAD /system_stats 是各端 alive 的最轻信号（本机 0.04s、云端 0.2s）；
    只看 5xx 判死（405/404 之类的分支实现当活的处理，宁可多传一台也不能
    漏传真在跑的机器）。全死时返回原清单，让真上传的错误自然暴露。
    """
    if not targets:
        return targets

    def _alive(target: Optional[dict]) -> bool:
        return alive(target, timeout=_bound_timeout("request", 5))

    with ThreadPoolExecutor(max_workers=min(8, len(targets)),
                            thread_name_prefix="comfy-probe") as pool:
        flags = list(pool.map(_alive, targets))
    live = [t for t, ok in zip(targets, flags) if ok]
    if not live:
        return targets
    if len(live) < len(targets):
        log.info("素材上传跳过 %d 台当前接不了请求的执行端：%s",
                 len(targets) - len(live),
                 "；".join(str(t.get("base")) for t, ok in zip(targets, flags) if not ok))
    return live


def upload(filename: str, content: bytes, content_type: str = "application/octet-stream") -> str:
    """上传素材到 ComfyUI input，返回 ComfyUI 侧文件名。

    绑定了多台执行端时（`upload_multi_scope`）会传遍每一台：上传是幂等的，
    多传一次比「任务被派到没图的那台」便宜得多。
    """
    name = os.path.basename(str(filename or "upload.bin").replace("\\", "/"))
    return _upload_dispatch(name, lambda: content, content_type, 60)


def upload_path(filename: str, path, content_type: str = "application/octet-stream") -> str:
    """把磁盘上的文件流式上传到 ComfyUI input，返回 ComfyUI 侧文件名。

    与 `upload(bytes)` 的区别：不把整个文件读进内存（视频素材动辄几十上百 MB），
    httpx 会按块把文件对象发出去。多端时每台重开一次句柄。
    """
    name = os.path.basename(str(filename or "upload.bin").replace("\\", "/"))
    timeout = _bound_timeout("download", 300)
    if not current_targets():
        # 单端（绝大多数情况）：直接把已打开的句柄交出去，不多开一次
        with open(path, "rb") as handle:
            return _upload_once(name, handle, content_type, current_target(), timeout)
    return _upload_dispatch(name, lambda: open(path, "rb"), content_type, timeout)



def has_input(filename: str, subfolder: str = "", timeout: Optional[float] = None) -> bool:
    """文件是否真的在 ComfyUI **当前在用的** input 目录里（零下载，HEAD 探测）。

    为什么不能直接扫本地盘判断：ComfyUI Desktop 会把 input 重定向到
    `Comfy-Shared/input`（进程参数 --input-directory），而磁盘上别处可能残留
    同名文件。旧版 `/api/upload/ensure` 扫 config.comfy_media_dirs("input") 的
    候选目录，命中一个不在用目录里的同名同大小文件就误判 reused、跳过上传，
    ComfyUI 的 LoadImage 在自己的 input 里找不到 →
    `Custom validation failed（Invalid image file: xxx.png）`。

    直接问 ComfyUI 自己最准：HEAD /view 在文件存在时 200、不存在时 404，
    不下载文件内容。ComfyUI 离线时返回 False（调用方会走真上传，让错误自然暴露）。

    多端分发时（``upload_multi_scope``）要**每一台都有**才算「已经有了」：
    只问其中一台会让另一台缺图，正是这条接口要防的那类错。
    """
    clean = comfy_result.clean_file({"filename": filename, "type": "input",
                                     "subfolder": subfolder})
    if not clean:
        return False
    targets = current_targets() or [current_target()]
    for target in targets:
        if not _has_input_at(clean, target, timeout):
            return False
    return True


def _has_input_at(clean: dict, target: Optional[dict],
                  timeout: Optional[float] = None) -> bool:
    """单台：这个文件在它的 input 里吗（HEAD /view，零下载）。"""
    try:
        with _client(_bound_timeout("download", timeout or 8), target=target) as client:
            response = client.head("/view", params={
                "filename": clean["filename"], "type": clean["type"],
                "subfolder": clean["subfolder"],
            })
            return response.status_code == 200
    except Exception:
        return False


def view(filename: str, file_type: str = "input", subfolder: str = "") -> Optional[tuple[bytes, str]]:
    """取 ComfyUI 里的一个文件。

    这是唯一把远端字符串拼进查询串的地方，所以必须先过 `comfy_result.clean_file`：
    filename / subfolder 都是服务端（或自定义节点）给的，`..` 段、绝对路径、
    盘符放进去等于让远端点哪我们取哪。
    """
    clean = comfy_result.clean_file({"filename": filename, "type": file_type,
                                     "subfolder": subfolder})
    if not clean:
        return None
    try:
        with _client(_bound_timeout("download", 20)) as client:
            response = client.get("/view", params={
                "filename": clean["filename"], "type": clean["type"],
                "subfolder": clean["subfolder"],
            })
            if response.status_code != 200:
                return None
            return response.content, response.headers.get("content-type", "application/octet-stream")
    except Exception:
        return None


def object_info(force: bool = False) -> dict:
    """整份节点表。缓存顺序：内存新鲜 → 内存过期/磁盘快照（先回，后台刷新）。

    只有「真的什么都还没有」（第一次跑、快照超过 _INFO_DISK_MAX_AGE、显式 force）
    才会让调用方等这一趟网络。这条语义对调用方不可见：拿到的永远是最近一次成功
    读到的完整节点表，只是可能不是刚刚生成的。
    """
    base = _current_base()
    target = current_target()
    now = time.time()
    with _INFO_LOCK:
        hit = _INFO_CACHE.get(base)
        fail = _INFO_FAIL.get(base)
    if not force and hit:
        if now - float(hit["ts"] or 0) < _INFO_TTL:
            return _announce(hit["data"])
        _refresh_info_async(base, target)
        return _announce(hit["data"])
    # 内存是空的（进程刚起 / 刚清过缓存）：磁盘快照能顶上就不用等网络。
    snapshot = None if force else _read_info_snapshot(base)
    if snapshot is not None:
        data, ts = snapshot
        with _INFO_LOCK:
            hit = _INFO_CACHE.setdefault(base, {"data": data, "ts": ts})
        if now - float(hit["ts"] or 0) < _INFO_TTL:
            return _announce(hit["data"])
        _refresh_info_async(base, target)
        return _announce(hit["data"])
    # 无缓存且无快照：ComfyUI 不在线时短缓存失败，避免提交前几次校验各等满超时。
    if not force and fail and now - float(fail[0] or 0) < _INFO_FAIL_TTL:
        raise ComfyError(fail[1])
    try:
        data = _fetch_info(base)
    except ComfyError as exc:
        with _INFO_LOCK:
            _INFO_FAIL[base] = (time.time(), str(exc))
        raise
    with _INFO_LOCK:
        _INFO_FAIL.pop(base, None)
    _store_info(base, data)
    return _announce(data)


def object_info_class(class_type: str, force: bool = False) -> dict:
    """只查一个节点的声明（`/object_info/{class}`），不拉整份表。

    什么时候用：只关心一两个节点的 combo 可选值 / min-max 时。装了上百个节点包的
    ComfyUI 整份 object_info 是几 MB、几百毫秒，而单节点查询只回那一段。

    查不到（节点不存在、老服务没有这个路由）抛 ComfyError，由调用方决定跳过还是报错
    —— 「问不到」和「问了发现不能用」是两件事，不能在这里合并。
    """
    name = str(class_type or "").strip()
    if not name:
        raise ComfyError("没给节点类型")
    base = _current_base()
    key = (base, name)
    with _INFO_LOCK:
        hit = _CLASS_CACHE.get(key)
        if not force and hit and time.time() - float(hit["ts"] or 0) < _CLASS_TTL:
            return hit["data"]
    try:
        with _client(15) as client:
            response = client.get(f"/object_info/{urllib.parse.quote(name)}")
            if response.status_code == 404:
                raise ComfyNodeMissing(f"ComfyUI 上没有 {name} 这个节点")
            response.raise_for_status()
            data = response.json()
    except ComfyError:
        raise
    except Exception as exc:
        raise ComfyError(f"读取 ComfyUI 节点声明失败：{exc}") from exc
    payload = data if isinstance(data, dict) else {}
    try:
        from . import node_meta

        for class_type, entry in (payload or {}).items():
            node_meta.notice(str(class_type), entry)
    except Exception:  # noqa: BLE001
        pass
    with _INFO_LOCK:
        _CLASS_CACHE[key] = {"data": payload, "ts": time.time()}
        if len(_CLASS_CACHE) > 64:
            oldest = sorted(_CLASS_CACHE, key=lambda k: _CLASS_CACHE[k]["ts"])[:-32]
            for item in oldest:
                _CLASS_CACHE.pop(item, None)
    return payload


def vram(target: Optional[dict] = None) -> dict:
    """读一次显存占用（只读，无副作用，可以随便轮询）。

    返回 `{ok, device, total_mb, free_mb, used_mb}`；读不到就 `{ok: False, reason}`。
    `/system_stats` 在某些版本 / 云端镜像上会省掉 `devices`，缺字段时给 0 而不是抛错 ——
    调用方（前端）要的是「能不能显示」，不是「一定要精确」。
    """
    try:
        with target_scope(target):
            with _client(5) as client:
                response = client.get("/system_stats")
                if response.status_code != 200:
                    return {"ok": False, "reason": _error_text(response)[:200]}
                data = response.json()
    except Exception as exc:  # noqa: BLE001 - 读显存失败不该让页面报错
        return {"ok": False, "reason": f"读取显存失败：{exc}"[:200]}
    devices = data.get("devices") if isinstance(data, dict) else None
    device = (devices or [{}])[0] if isinstance(devices, list) and devices else {}
    total = int(device.get("vram_total") or 0)
    free = int(device.get("vram_free") or 0)
    return {"ok": True, "device": str(device.get("name") or ""),
            "total_mb": round(total / 1048576), "free_mb": round(free / 1048576),
            "used_mb": round(max(0, total - free) / 1048576)}


def system_snapshot(target: Optional[dict] = None) -> dict:
    """读一次 `/system_stats`，给系统状态胶囊返回显存 / 内存 / 配置快照。

    只读、无副作用，可以随便轮询。数据全部来自 ComfyUI 自己上报的
    `system` / `devices` 字段（不读系统命令、不引入 psutil）：
    `{ok, device, vram:{total_mb,free_mb,used_mb}, ram:{...},
      versions:{comfyui,python,pytorch}, os}`；读不到时 `{ok:False, reason}`。
    内存与显存都按 MiB 取整，前端自己换算 GB。缺字段给 0，不让整块面板报错。
    """
    try:
        with target_scope(target):
            with _client(5) as client:
                response = client.get("/system_stats")
                if response.status_code != 200:
                    return {"ok": False, "reason": _error_text(response)[:200]}
                data = response.json()
    except Exception as exc:  # noqa: BLE001 - 读系统状态失败不该让页面报错
        return {"ok": False, "reason": f"读取系统状态失败：{exc}"[:200]}
    if not isinstance(data, dict):
        return {"ok": False, "reason": "系统状态返回格式不正确"}
    system = data.get("system") if isinstance(data.get("system"), dict) else {}
    devices = data.get("devices") if isinstance(data.get("devices"), list) else []
    device = devices[0] if devices and isinstance(devices[0], dict) else {}
    vram_total = int(device.get("vram_total") or 0)
    vram_free = int(device.get("vram_free") or 0)
    ram_total = int(system.get("ram_total") or 0)
    ram_free = int(system.get("ram_free") or 0)
    return {
        "ok": True,
        "device": str(device.get("name") or ""),
        "vram": {"total_mb": round(vram_total / 1048576),
                 "free_mb": round(vram_free / 1048576),
                 "used_mb": round(max(0, vram_total - vram_free) / 1048576)},
        "ram": {"total_mb": round(ram_total / 1048576),
                "free_mb": round(ram_free / 1048576),
                "used_mb": round(max(0, ram_total - ram_free) / 1048576)},
        "versions": {"comfyui": str(system.get("comfyui_version") or ""),
                     "python": str(system.get("python_version") or "").split(" ")[0],
                     "pytorch": str(system.get("pytorch_version") or "")},
        "os": str(system.get("os") or ""),
    }


def free_memory(unload_models: bool = True, free_cache: bool = False,
                wait_idle: bool = True, target: Optional[dict] = None) -> dict:
    """让 ComfyUI 释放显存。返回 `{ok, skipped, reason, queue, before, after}`。

    `target` 指定打哪台机器（多端点池下必须能点名）：不传就打默认执行端，
    行为与改造前一致。`before` / `after` 是释放前后的显存读数，读不到时为空。只读
    采样是顺手做的，不影响「释放是否成功」这个结论。

    两个开关语义不同，别糊成一个：
      - `unload_models=True` 卸载模型权重，下次生成要重新加载（慢一点，但腾地方）；
      - `free_cache=True` 连执行缓存一起清，占得最少，下次几乎全量重载。

    **`free_cache` 默认 False**，这是硬规矩不是偏好：它是不可逆的（缓存没了就是没了），
    默认 True 的话任何一次误调用（自动化脚本、冒烟测试、前端手滑）都会让用户下一次
    生成白白多等几分钟。要清缓存必须由调用方显式指名。
    （写这一行的人真的踩过：冒烟脚本顺手 POST 了一下，把本机在跑的 ComfyUI
    模型卸载了。数据没坏，但这不是「测试」该有的副作用。）

    `wait_idle` 默认开：这是**整台服务级**操作，队列里还有别人的任务时清缓存会把它
    直接搞失败。所以先看 `/queue`，有运行中或排队中的就跳过并如实说明原因 ——
    静默跳过等于骗人，用户会以为已经释放了。
    """
    result = {"ok": False, "skipped": False, "reason": "", "queue": 0,
              "before": {}, "after": {}}
    with target_scope(target):
        result["before"] = vram()
        if wait_idle:
            snapshot = queue_snapshot()
            pending = len(snapshot.get("queue_pending") or [])
            running = len(snapshot.get("queue_running") or [])
            result["queue"] = pending + running
            if result["queue"]:
                result["skipped"] = True
                result["reason"] = f"ComfyUI 队列里还有 {result['queue']} 个任务，跳过释放"
                return result
        body = {"unload_models": bool(unload_models), "free_memory": bool(free_cache)}
        try:
            with _client(15) as client:
                response = client.post("/free", json=body)
                if response.status_code != 200:
                    result["reason"] = _error_text(response)
                    return result
        except Exception as exc:  # noqa: BLE001 - 释放失败不该抛给调用方
            result["reason"] = f"释放请求失败：{exc}"[:200]
            return result
        result["ok"] = True
        # 释放是异步生效的（ComfyUI 要等这一轮 idle），立刻读往往还是旧值。
        # 这里只读取一次、不做「等它降下来」的轮询：等多久算降？没有准确答案，
        # 与其猜一个秒数，不如把读数标成「释放后即读」，让用户再点一次看。
        result["after"] = vram()
    return result


def _spec_options(spec: Any) -> list[str]:
    """一段输入声明 → 下拉候选。不是枚举声明就返回空。"""
    if not isinstance(spec, (list, tuple)) or not spec:
        return []
    candidates = spec[0]
    if isinstance(candidates, list):
        return [str(item) for item in candidates]
    if isinstance(candidates, str):
        # LoadAudio 这类节点是 COMBO 声明：真正的文件下拉在 spec[1]["options"] 里，
        # 只返回 "COMBO" 会让 /api/comfy-options 看起来像"一个文件都没有"。
        if candidates.upper() == "COMBO" and len(spec) > 1 and isinstance(spec[1], dict):
            return [str(item) for item in spec[1].get("options") or []]
        return [candidates]
    return []


def options_in(info: Optional[dict], class_type: str, input_name: str) -> list[str]:
    """从**给定的一份** object_info 里取某节点某输入的下拉候选（纯函数，不走网络）。

    提交前按「这个节点的这个输入」核对模型名时用：整份节点表的文件名并集
    （`file_options`）里混着别的节点的写法 —— 同一个文件，原生节点按反斜杠列、
    某个自定义节点按正斜杠列，并集里「认」不等于这个节点认。
    """
    node = (info or {}).get(class_type)
    node = node if isinstance(node, dict) else {}
    inputs = node.get("input") if isinstance(node.get("input"), dict) else {}
    spec = (inputs.get("required") or {}).get(input_name)
    if spec is None:
        spec = (inputs.get("optional") or {}).get(input_name)
    return _spec_options(spec)


def input_options(class_type: str, input_name: str) -> list[str]:
    """从 object_info 提取某节点某输入的下拉候选。"""
    return options_in(object_info(), class_type, input_name)


def input_decl(class_type: str, input_name: str) -> dict:
    """从 object_info 提取某节点某输入的声明段（spec[1]，含 min/max/options）。

    没有（或不是 dict）就返回空 dict；调用方自行兜底。
    """
    info = object_info()
    node = info.get(class_type) or {}
    spec = ((node.get("input") or {}).get("required") or {}).get(input_name)
    if spec is None:
        spec = ((node.get("input") or {}).get("optional") or {}).get(input_name)
    if isinstance(spec, (list, tuple)) and len(spec) > 1 and isinstance(spec[1], dict):
        return spec[1]
    return {}


# 模型文件的后缀：只用来判断「这个字符串是不是一个模型文件名」，不做别的语义
MODEL_EXTS = (".safetensors", ".pth", ".pt", ".ckpt", ".bin", ".gguf", ".onnx", ".sft")


def cached_info() -> dict:
    """内存里**已经有的**当前执行端节点表；没有就返回空，绝不走网络。

    给「刚刚才经 `file_options()` 拉过一次」的调用方做二次查询用（按节点按输入
    核对模型名）：那一步已经把表放进缓存了，这里再调 `object_info()` 除了多一次
    锁什么也得不到；而测试里 `file_options` 常被替换掉，这里要是自己去拉，
    一跑单测就去连真 ComfyUI。
    """
    with _INFO_LOCK:
        hit = _INFO_CACHE.get(_current_base())
    return dict(hit["data"]) if hit and isinstance(hit.get("data"), dict) else {}


def file_options() -> set[str]:
    """ComfyUI 现在认得的模型文件名（object_info 里所有文件型枚举的并集）。

    不预设「哪个文件该进哪个节点」——那本身就是配置要回答的问题；这里只回答
    「这个名字 ComfyUI 认不认」。拉不到 object_info 时抛 ComfyError，调用方自己决定
    跳过还是报错（提交前校验选择跳过：查不了不代表配置错了）。
    """
    info = object_info()
    pool: set[str] = set()
    for meta in info.values():
        if not isinstance(meta, dict):
            continue
        for section in ("required", "optional"):
            inputs = ((meta.get("input") or {}).get(section) or {})
            if not isinstance(inputs, dict):
                continue
            for spec in inputs.values():
                if not isinstance(spec, (list, tuple)) or not spec:
                    continue
                head = spec[0]
                options = None
                if isinstance(head, list):
                    options = head
                elif isinstance(head, str) and head.upper() == "COMBO" \
                        and len(spec) > 1 and isinstance(spec[1], dict):
                    options = spec[1].get("options")
                if not isinstance(options, list):
                    continue
                for item in options:
                    if isinstance(item, str) and item.lower().endswith(MODEL_EXTS):
                        pool.add(item)
    return pool


def _node_error_text(node_errors: dict) -> str:
    """把 ComfyUI 的 `node_errors` 翻成一句人话（没有错就返回空串）。"""
    details = []
    for node_id, info in (node_errors or {}).items():
        info = info if isinstance(info, dict) else {}
        for item in info.get("errors") or []:
            item = item if isinstance(item, dict) else {}
            message = str(item.get("message") or "")
            extra = str(item.get("details") or "")
            # custom_validation_failed 的 message 只是 "Custom validation failed for node"，
            # 真正有用的（如 "audio - Invalid audio file: cat_drive_a.wav"）在 details 里。
            # 以前只取 message，用户看到的永远是一句没有文件名的话。
            text = f"{message}（{extra}）" if extra and extra not in message else (
                message or extra or str(item))
            details.append(f"{info.get('class_type') or node_id}: {text}")
    if not details:
        return ""
    text = "ComfyUI 校验失败：" + "；".join(details)[:600]
    # 「Required input is missing」在提交前已经由 `fill_required_defaults` 兜过一轮；
    # 还能漏到这里，说明该输入在节点声明里没有默认值（模型类之类），补不了 —— 说清楚，
    # 别让用户以为图坏了或者自己漏填了。
    if any("Required input is missing" in item for item in details):
        text += "（缺失项在节点声明里没有默认值，程序补不了：请在模板里给它显式一个值，或重新导入一次）"
    return text


def _json_or_empty(response: httpx.Response) -> dict:
    """响应体当 JSON 读；读不出来就当空字典（校验失败不因解析再炸一次）。"""
    try:
        body = response.json()
    except Exception:  # noqa: BLE001 - 非 JSON 的 502 页面也要能报出原文
        return {}
    return body if isinstance(body, dict) else {}


def _error_text(response: httpx.Response) -> str:
    try:
        body = response.json()
    except Exception:
        body = (response.text or "").strip()
    if isinstance(body, dict):
        text = _node_error_text(body.get("node_errors") or {})
        if text:
            return text
        body = body.get("error") or body.get("message") or json.dumps(body, ensure_ascii=False)
    return f"ComfyUI 返回 {response.status_code}：{str(body)[:600]}"


# 真正会把文件写进 output/ 的节点（名单本体在 `workflow_probe`：产物类型判定与
# 提交时的输出钉住必须同源，两份名单各自维护就会漏 `SaveWEBM` 那批）。
SAVE_NODE_TYPES = workflow_probe.SAVE_NODE_TYPES


def save_nodes(workflow: dict) -> list[str]:
    """图里的落盘节点号；一个都没有就返回空（调用方据此不干预，退回原样提交）。"""
    found = []
    for node_id, node in (workflow or {}).items():
        if isinstance(node, dict) and node.get("class_type") in SAVE_NODE_TYPES:
            found.append(str(node_id))
    return found


def _decl_default(decl: Any) -> Any:
    """节点声明里的默认值；没有就返回 `_NO_DEFAULT`。

    ComfyUI 的输入声明是 `[类型或候选, {default/min/max/...}]`：INT/FLOAT 有 default，
    枚举也带 default，模型类（CLIP / VAE / MODELS）只有候选清单、没有 default ——
    后者补不了，也不能瞎猜，交给 ComfyUI 自己报错。
    """
    if not isinstance(decl, (list, tuple)) or not decl:
        return _NO_DEFAULT
    meta = decl[1] if len(decl) > 1 and isinstance(decl[1], dict) else {}
    return meta["default"] if "default" in meta and meta["default"] is not None else _NO_DEFAULT


def fill_required_defaults(workflow: dict, info: Optional[dict] = None) -> list[dict]:
    """补上「节点类必填、图里却没有」的输入，值取节点声明里的默认值。

    为什么要有这一步：ComfyUI 的节点会随版本长出新必填控件
    （`MiniMaxH3ReferenceToVideo.ref_image_size` 就是后加的），而工作流是在那之前
    导出/保存的，JSON 里根本没有这个键。导入本身没问题，一提交就是整张图校验失败
    「Required input is missing」——报错只给键名，看不出是「导出早了」还是「图坏了」。

    只补缺的键，用户填过的（含连线和显式值）一个都不动；没有默认值的（模型类）也不动。
    例外是**空着就合法**的 autogrow 组（声明里 min=0，如 `TextEncodeQwenImage21.images`）：
    补成 `{}`（零个槽）而不是留空——节点包把它从 optional 改成 required 后，留空就是
    「Required input is missing」，整张图跑不了。返回补了什么，供调用方记一笔。
    """
    from . import node_decl
    graph = workflow if isinstance(workflow, dict) else {}
    if not graph:
        return []
    if info is None:
        # 缓存里**已经有**的节点表优先：提交路径上 `ensure_known` 刚拉过一次，
        # 这里再走网络只是白等。缓存是空（刚起进程）才去问，问不到就跳过 ——
        # `current_target()` 在多端点/测试替身下可能没有 base，不能因此炸掉整单生成。
        try:
            info = cached_info()
        except Exception:  # noqa: BLE001
            info = {}
        if not info:
            try:
                info = object_info()
            except Exception:             # noqa: BLE001 - 查不到就跳过，不挡提交
                return []
    filled: list[dict] = []
    for node_id, node in graph.items():
        if not isinstance(node, dict):
            continue
        entry = info.get(str(node.get("class_type") or ""))
        if not isinstance(entry, dict):
            continue
        required = ((entry.get("input") or {}).get("required") or {})
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            inputs = {}
            node["inputs"] = inputs
        for name, decl in required.items():
            name = str(name)
            if name in inputs:
                continue
            default = _decl_default(decl)
            if default is _NO_DEFAULT:
                if not node_decl.empty_autogrow_ok(decl):
                    continue
                default = {}      # 零个槽：autogrow 组空着合法，留空反而是缺必填
            inputs[name] = default
            filled.append({"node": str(node_id), "class_type": str(node.get("class_type") or ""),
                           "input": name, "value": default})
    return filled


# 提交超时下限：容器网关偶发把 POST /prompt 挂住（请求到了、响应不回），
# request 档默认 30s 在远端渠道上太紧；提交单独放宽到至少 60s，
# 用户在执行契约里配了更大的 request 档就按配的来。
SUBMIT_TIMEOUT_FLOOR = 60.0
# 对账标记放 extra_data：ComfyUI 会把它原样存进 /queue 与 /history 的
# prompt 元组，超时后靠它认领「其实已经入队的那一条」，防重复入队。
# client_id 不能改（进度 WS 靠固定 clientId 收事件），所以另带标记。
SUBMIT_MARKER = "tingyin_submit_id"


def _submit_once(payload: dict) -> dict:
    """POST /prompt 一次。超时/传输错误原样抛给调用方做对账重试；
    校验类拒绝翻成 ComfyValidation/ComfyError（重试没用）。"""
    timeout = max(_bound_timeout("request", 30), SUBMIT_TIMEOUT_FLOOR)
    with _client(timeout) as client:
        response = client.post("/prompt", json=payload)
    if response.status_code != 200:
        body = _json_or_empty(response)
        # 带着候选清单来的（Value not in list）交给调用方自动修一次；
        # 别的 4xx/5xx 就是 ComfyError，重试改名没用。
        if value_repairs(body):
            raise ComfyValidation(_error_text(response), body)
        raise ComfyError(_error_text(response))
    return response.json()


def _marker_of(item: Any) -> str:
    """queue/history 的 prompt 元组里取对账标记（形状不对就当没有）。"""
    if isinstance(item, (list, tuple)) and len(item) > 3 \
            and isinstance(item[3], dict):
        return str(item[3].get(SUBMIT_MARKER) or "")
    return ""


def _find_submitted(marker: str) -> tuple[str, bool]:
    """超时后对账：这条提交到底入队没有。

    返回 ``(prompt_id, 查清了没有)``。/queue 与 /history 都查过才算查清；
    任一查不到（网关还挂着）就回 ``("", False)``——没查清绝不重试，
    宁可报错让用户看队列，也不能把同一条工作流入队两遍烧两份 GPU。
    """
    timeout = min(_bound_timeout("request", 10), 10.0)
    try:
        with _client(timeout) as client:
            queue = client.get("/queue")
            if queue.status_code != 200:
                return "", False
            data = queue.json() or {}
            for key in ("queue_running", "queue_pending"):
                for item in data.get(key) or []:
                    if _marker_of(item) == marker and len(item) > 1:
                        return str(item[1]), True
            history_res = client.get("/history")
            if history_res.status_code != 200:
                return "", False
            for prompt_id, entry in (history_res.json() or {}).items():
                if _marker_of((entry or {}).get("prompt")) == marker:
                    return str(prompt_id), True
    except Exception:  # noqa: BLE001 - 对账失败 = 没查清，调用方不重试
        return "", False
    return "", True


def _connect_phase(exc: BaseException) -> bool:
    """异常发生在建立连接这一步：请求字节一个都没发出去，肯定没入队。

    ``httpx.ConnectError`` / ``ConnectTimeout`` 覆盖连接被拒、本机端口耗尽
    （WinError 10048）、建连超时；读到 / 写到一半才出的错不算。
    """
    seen: set[int] = set()
    stack: list[BaseException] = [exc]
    while stack:
        cur = stack.pop()
        if id(cur) in seen:
            continue
        seen.add(id(cur))
        if isinstance(cur, (httpx.ConnectError, httpx.ConnectTimeout)):
            return True
        for nxt in (cur.__cause__, cur.__context__):
            if nxt is not None:
                stack.append(nxt)
    return False


def _winerror_of(exc: BaseException) -> int:
    """异常链上的 Windows 错误码；链断了就从消息里捞 ``WinError NNNNN``。"""
    seen: set[int] = set()
    stack: list[BaseException] = [exc]
    while stack:
        cur = stack.pop()
        if id(cur) in seen:
            continue
        seen.add(id(cur))
        code = getattr(cur, "winerror", None)
        if isinstance(code, int) and code:
            return code
        for nxt in (cur.__cause__, cur.__context__):
            if nxt is not None:
                stack.append(nxt)
    hit = re.search(r"WinError\s+(\d+)", str(exc))
    return int(hit.group(1)) if hit else 0


def submit(workflow: dict, client_id: str = "libtvs") -> str:
    marker = uuid.uuid4().hex
    payload = {"prompt": workflow, "client_id": client_id,
               "extra_data": {SUBMIT_MARKER: marker}}
    # 只在认得出落盘节点时才指定：认不出（用户导入的模板用了没登记的保存节点）
    # 就退回 ComfyUI 自己的判定，行为与以前一致，不会比现在更糟。
    targets = save_nodes(workflow)
    if targets:
        payload["partial_execution_targets"] = targets
    data = None
    for attempt in (1, 2):
        try:
            data = _submit_once(payload)
            break
        except ComfyError:
            raise
        except Exception as exc:  # noqa: BLE001 - 超时/传输层，见下
            # 连接阶段就失败（端口耗尽 10048 / 连接被拒）：请求根本没发出去，
            # 确定没入队，不用对账（端口耗尽时对账也连不上，只会误报「没查清」）。
            if _connect_phase(exc):
                if attempt == 1:
                    time.sleep(0.2)
                    continue
                why = ("本机本地端口可能刚被占满（WinError 10048），稍候片刻或重启服务再试"
                       if _winerror_of(exc) == 10048 else "稍后重试")
                raise ComfyError(
                    f"提交 ComfyUI 任务失败：{exc}"
                    f"（连接未建立，请求没有发出，任务未提交也未入队；{why}）"
                ) from exc
            # 网关挂起时请求可能已经入队、只是响应没回来。先对账：
            # 认领到了就直接用那条；查清没入队才重试一次；
            # 没查清不重试（防重复入队），把不确定性说清。
            found, checked = _find_submitted(marker)
            if found:
                return found
            if attempt == 2 or not checked:
                raise ComfyError(
                    f"提交 ComfyUI 任务失败：{exc}"
                    + ("" if checked else
                       "（且没能查清是否已入队，请到 ComfyUI 队列确认后再重试）")
                ) from exc
    # ComfyUI 有「部分节点校验失败也回 200」的行为：此时 prompt 照样入队，只是坏掉的
    # 那一支不执行 —— 我们这边只会看到「没有可交付的文件输出」，真因（哪个节点、哪个
    # 输入）全被吞掉。2026-11-21 真机就是这么被坑了一轮：LoadImage 的 image 被写成
    # 连线，校验报 'NoneType' has no attribute 'endswith'，界面上却是「没有文件输出」。
    errors = (data or {}).get("node_errors") or {}
    bad = _node_error_text(errors)
    if bad:
        if value_repairs({"node_errors": errors}):
            raise ComfyValidation(bad, {"node_errors": errors})
        raise ComfyError(bad)
    prompt_id = str((data or {}).get("prompt_id") or "")
    if not prompt_id:
        raise ComfyError(f"ComfyUI 未返回 prompt_id：{data}")
    return prompt_id

def history(prompt_id: str) -> Optional[dict]:
    with _prompt_scope(prompt_id):
        try:
            with _client(_bound_timeout("request", 10)) as client:
                response = client.get(f"/history/{urllib.parse.quote(prompt_id)}")
                if response.status_code != 200:
                    return None
                data = response.json()
        except Exception:
            return None
        return data.get(prompt_id)


def queue_snapshot() -> dict:
    try:
        with _client(5) as client:
            response = client.get("/queue")
            if response.status_code != 200:
                return {}
            return response.json()
    except Exception:
        return {}


def queue_position(prompt_id: str) -> Optional[dict]:
    data = queue_snapshot()
    if not data:
        return None
    running = data.get("queue_running") or []
    pending = data.get("queue_pending") or []
    total = len(running) + len(pending)
    for index, item in enumerate(pending):
        if len(item) > 1 and str(item[1]) == prompt_id:
            return {"state": "queued", "queue_position": index + 1, "queue_total": total}
    for item in running:
        if len(item) > 1 and str(item[1]) == prompt_id:
            return {"state": "running", "queue_position": 0, "queue_total": total}
    return None


def queue_state(prompt_id: str) -> str:
    """这个任务在 ComfyUI 眼里的下落：`queued` / `running` / `missing` / `unknown`。

    `unknown` 是「队列读不到」，**不能**当成 `missing`：ComfyUI 一忙、正在重启、
    或者只是这一秒没应答，正在跑的任务就会被误判成丢了。要判死只能靠 `missing`。
    """
    data = queue_snapshot()
    if not data:
        return "unknown"
    for state, key in (("running", "queue_running"), ("queued", "queue_pending")):
        for item in data.get(key) or []:
            if len(item) > 1 and str(item[1]) == prompt_id:
                return state
    return "missing"


def cancel_prompt(prompt_id: str) -> dict:
    """让 ComfyUI 别再把这条 prompt 跑下去。

    两条路径必须分开，顺序也不能反：
      - 还在排队 → `POST /queue {"delete": [id]}` 直接摘掉，最干净，不碰别人；
      - 已经开始执行 → 只能 `POST /interrupt`，而它的语义是"中断当前正在跑的那个"，
        所以要**先删再查一次队列**确认它确实在执行，才敢发。

    反过来（先查后删）会漏判：查的那一刻它还在 pending，delete 与真正开始执行之间
    那道缝里它溜进 running，两边都不管，任务就卡死在那儿——正是这次要解决的问题。
    """
    result = {"deleted": False, "interrupted": False, "running": False, "detail": ""}
    if not prompt_id:
        result["detail"] = "任务还没有 prompt_id（还没提交到 ComfyUI）"
        return result
    # 取消常来自 HTTP 请求线程（没绑 target）；按 prompt_id 找回提交时那台机器，
    # 否则会去默认执行端删一个根本不存在的任务。
    with _prompt_scope(prompt_id):
        try:
            with _client(10) as client:
                response = client.post("/queue", json={"delete": [prompt_id]})
                result["deleted"] = response.status_code == 200
                probe = client.get("/queue")
                data = probe.json() if probe.status_code == 200 else {}
                running = [str(item[1]) for item in (data.get("queue_running") or []) if len(item) > 1]
                result["running"] = prompt_id in running
                if result["running"]:
                    # 带 prompt_id 的新版只会中断这一条；老版忽略参数，但此时正在跑的就是它，同样安全
                    hit = client.post("/interrupt", json={"prompt_id": prompt_id})
                    result["interrupted"] = hit.status_code == 200
        except Exception as exc:  # noqa: BLE001 - 取消失败不该拖住调用方
            result["detail"] = str(exc)[:200]
    return result


def progress(prompt_id: str) -> dict:
    # 进度查询来自 /api/gen/tasks/{id} 的 HTTP 线程，必须临时恢复提交时的执行端，
    # 否则多端点池下 queue_snapshot / history 都打到默认机器，永远显示 offline。
    with _prompt_scope(prompt_id):
        started = _PROMPT_STARTED.get(prompt_id, 0)
        elapsed = int(time.time() - started) if started else 0
        snapshot = queue_snapshot()
        if not snapshot:
            return {"state": "offline", "prompt_id": prompt_id, "elapsed": elapsed}
        state = queue_position(prompt_id)
        if state:
            state["prompt_id"] = prompt_id
            state["elapsed"] = elapsed
            return _merge_hub(state, prompt_id)
        # 队列里没有不代表完了：可能刚跑完、也可能在收尾。判定交给 judge()，
        # 原来「history 有条目就算 finished」会把执行失败的任务显示成已完成。
        verdict = comfy_result.judge(history(prompt_id))
        if verdict["state"] != comfy_result.PENDING:
            return {"state": "finished", "prompt_id": prompt_id, "elapsed": elapsed,
                    "outcome": verdict["state"], "reason": verdict["reason"]}
        total = len(snapshot.get("queue_running") or []) + len(snapshot.get("queue_pending") or [])
        return _merge_hub({"state": "running", "queue_position": 0, "queue_total": total,
                           "prompt_id": prompt_id, "elapsed": elapsed}, prompt_id)


def _merge_hub(state: dict, prompt_id: str) -> dict:
    """把 WS 采样进度（progress_hub）合进队列位置状态。

    队列位置只知道「在跑」，采样百分比才知道「跑到哪」。两者互补：
    hub 说 done 不代表任务成功——那是 judge() 按 history 判定的事，
    这里只透传百分比，不透传结论。
    """
    snap = comfy_shell.COMFY.progress_snapshot(prompt_id)
    if not snap:
        return state
    for key in ("percent", "pct", "step", "total", "overall", "eta_s", "avg_step_s",
                "phase", "phase_label"):
        value = snap.get(key)
        if value:
            state[key] = value
    # 采样预览帧（preview_frames 落的盘）：只有帧号，URL 由任务行拼
    if snap.get("preview"):
        state["preview"] = snap["preview"]
    return state


_PROMPT_STARTED: dict[str, float] = {}


def mark_submitted(prompt_id: str, target: Optional[dict] = None) -> None:
    _PROMPT_STARTED[prompt_id] = time.time()
    bound = target if isinstance(target, dict) and target.get("base") else current_target()
    with _PROMPT_TARGET_LOCK:
        if bound:
            _PROMPT_TARGETS[prompt_id] = dict(bound)
        else:
            _PROMPT_TARGETS.pop(prompt_id, None)
    if len(_PROMPT_STARTED) > 500:
        for key in list(_PROMPT_STARTED)[:-200]:
            _PROMPT_STARTED.pop(key, None)
            with _PROMPT_TARGET_LOCK:
                _PROMPT_TARGETS.pop(key, None)


def _class_type_of(workflow: dict, node_id: str) -> str:
    node = workflow.get(str(node_id)) or {}
    return str(node.get("class_type") or "") if isinstance(node, dict) else ""


def _is_preview(class_type: str) -> bool:
    """只「看一眼」的显示节点（PreviewImage / PreviewBridge 这类）。

    对比节点（rgthree 的 Image Comparer 等）**不**算预览，单独一档见
    `_is_compare`：它把 A/B 两张已经存在的图各写一份 temp 副本，数量翻倍，
    而且内容与真正的成片重复。
    """
    text = str(class_type or "").lower()
    return any(hint in text for hint in ("previewimage", "preview_image", "previewbridge"))


def _is_compare(class_type: str) -> bool:
    """对比 / AB 并列类节点：产物是 temp 里的副本，不是这次生成的东西。"""
    text = str(class_type or "").lower()
    return any(hint in text for hint in ("comparer", "imagecompare", "image_compare"))


# 产物分档，0 最好。只在最小非空档里交付：
#   0 正式保存节点写进 output/ 的文件（SaveImage / SaveVideo …）
#   1 output/ 里的显示节点（少见：自定义节点把预览写进了 output/）
#   2 temp/ 里的显示节点（PreviewImage 的正常行为）
#   3 其它 temp/ 文件（既不保存也不预览的中间副本）
#   4 对比图（comparer 的 A/B 副本，永远排最后、且只取一张）
def _tier_of(item: dict, class_type: str) -> int:
    if _is_compare(class_type):
        return 4
    ftype = str((item or {}).get("type") or "output").strip().lower()
    if ftype == "output":
        return 1 if _is_preview(class_type) else 0
    return 2 if _is_preview(class_type) else 3


def _pixels_of(item: dict) -> int:
    """文件描述里 ComfyUI 会带 metadata.width/height；没有就当 0。"""
    meta = (item or {}).get("metadata")
    if not isinstance(meta, dict):
        return 0
    try:
        return int(meta.get("width") or 0) * int(meta.get("height") or 0)
    except (TypeError, ValueError):
        return 0


def _file_items(node_output: dict) -> list[tuple[str, dict]]:
    """history 某个节点的输出里，哪些算"这条任务的产物"。

    `type: "input"` 要摘掉：loader 类节点（LoadVideo / LoadImage / LoadAudio）也会往
    history 里写一条 UI 结果，指向的是**我们上传进去的素材**，不是新生成的东西。
    留着它会让 `outputs_of` 把素材排在产物前面——画布拿 `videos[0]` 当这一段的成片，
    结果新出的片只在历史里、卡面上还是上一段（H3 锚点模板的 `900 LoadVideo` 正好踩这个）。
    """
    items = []
    for key, value in (node_output or {}).items():
        if key in {"text", "texts", "prompt", "prompts", "string", "strings", "caption", "captions"}:
            continue
        values = value if isinstance(value, list) else [value]
        for item in values:
            if not isinstance(item, dict) or not item.get("filename"):
                continue
            if str(item.get("type") or "").lower() == "input":
                continue
            items.append((key, item))
    return items


def download(item: dict, prefix: str = "comfy_") -> Optional[tuple[str, str]]:
    """下载 ComfyUI 输出到 assets/output，返回 (filename, url)。

    文件名先过清洗：本地文件名由我们自己生成（只留扩展名），但 `/view` 的
    查询串用的仍是服务端给的那几个字段，脏数据在这里就该断掉。
    """
    clean = comfy_result.clean_file(item)
    if not clean:
        return None
    ext = os.path.splitext(clean["filename"])[1].lower() or ".bin"
    local_name = f"{prefix}{uuid.uuid4().hex[:10]}{ext}"
    data = view(clean["filename"], clean["type"], clean["subfolder"])
    if not data:
        return None
    content, _ctype = data
    target = media.media_path_for_save(local_name, "output")
    with open(target, "wb") as handle:
        handle.write(content)
    if ext in media.VIDEO_EXTS:
        # 视频产物落盘即预热（尺寸/首帧/各档缩略图），画布打开时全部命中缓存
        media.schedule_warm_video(target)
    return local_name, media.output_url(local_name, "output")


def outputs_of(workflow: dict, entry: dict) -> list[dict]:
    """把 history entry 的 outputs 整理成统一 items（跳过冗余预览图）。

    顺序按「链路深度」降序：双输出模板里，二次精修的成片一定排在底模直出前面。
    前端拿 `images[0]` 当封面、画布拿第一张当这一段的结果，顺序错了就是半成品。
    """
    candidates: list[dict] = []
    routes = {str(row["node"]): row for row in workflow_probe.output_routes(workflow)}
    # 同一个物理文件会被同一个节点在多个输出键里各列一遍：
    # TE_image_pro_save_image_with_output 同时返回 images 与 te_saved_preview_images，
    # 指向同一个 output 文件名。不按文件身份去重，一次出图就会变成两张，画布以为
    # 模型吐了两个结果（Krea2 人物资产流实测 1 张变 2 张）。
    seen_files: set[tuple[str, str, str, str]] = set()
    for node_id, node_output in (entry.get("outputs") or {}).items():
        class_type = _class_type_of(workflow, node_id)
        for output_key, item in _file_items(node_output or {}):
            identity = (str(node_id), str(item.get("type") or ""),
                        str(item.get("subfolder") or ""), str(item.get("filename") or ""))
            if identity in seen_files:
                continue
            seen_files.add(identity)
            kind = config.kind_of(item.get("filename") or "")
            route = routes.get(str(node_id)) or {}
            candidates.append({
                "node_id": str(node_id),
                "class_type": class_type,
                "output_key": output_key,
                "item": item,
                "kind": kind,
                "preview": _is_preview(class_type),
                "compare": _is_compare(class_type),
                "tier": _tier_of(item, class_type),
                "depth": workflow_probe.upstream_size(workflow, str(node_id)),
                # 双输出模板要能分清哪张是「一采直出」、哪张是「二采精修」
                "label": route.get("label") or "",
                "route": route.get("role") or "",
            })
    kept = _pick_tiers(candidates)
    kept.sort(key=lambda c: -c["depth"])
    return kept


def _pick_tiers(candidates: list[dict]) -> list[dict]:
    """按 kind 各自取「最好的那一档」，不要在产物里混进预览副本。

    为什么必须分档而不是「有非预览图就丢预览图」：真实踩到的现场是一条
    Krea2 工作流，保存节点（自定义节点）在 Linux 容器上没写盘，history 里
    只剩 PreviewImage 一张 + 三个 comparer 各写 A/B 两份 temp 副本 —— 一条
    output 都没有。旧规则看到「有非预览图（comparer 不算 preview）」就一张不
    丢，7 张全交付，用户以为一次出了 7 张；而真正的原因是这个工作流根本没
    保存任何东西。

    每条 kind 单独分档，是为了不误伤混合产物：视频模板里音频常常只有 temp
    预览，图片却有正式保存，按全局档位取会直接把音轨丢掉。
    """
    groups: dict[str, list[dict]] = {}
    for candidate in candidates:
        groups.setdefault(str(candidate.get("kind") or "file"), []).append(candidate)

    kept: list[dict] = []
    for group in groups.values():
        best: list[dict] = []
        for tier in range(5):
            best = [c for c in group if int(c.get("tier") or 0) == tier]
            if best:
                break
        if best and int(best[0].get("tier") or 0) == 4:
            # 只有对比图：A/B 是同一内容的副本，交给前端一张就够
            best = [max(best, key=lambda c: _pixels_of(c.get("item") or {}))]
        kept.extend(best)
    return kept


# ---------------------------------------------------------------- 依赖倒置登记
# 下面几个模块都要「执行端的节点表 / 缓存」，又各自被本模块用到；让它们 import 本模块会成环，
# 所以由本模块在导入末尾把函数登记过去（lora_lib / workflow_models 走 comfy_shell 这个叶子）。
# 登记的是晚绑定（调用时才取本模块的函数）：单测 patch comfy 属性时钩子照样跟着变。
channel_plugins.bind_info_cache_clear(lambda: clear_info_cache())
node_meta.bind_info_source(lambda: cached_info())
workflow_slots.bind_object_info(lambda: object_info())
comfy_shell.bind({
    "current_target": lambda: current_target(),
    "target_scope": lambda t: target_scope(t),
    "options_in": lambda *a: options_in(*a),
    "file_options": lambda: file_options(), "object_info": lambda: object_info(),
    "cached_info": lambda: cached_info(), "model_exts": lambda: MODEL_EXTS, "comfy_error": lambda: ComfyError})
