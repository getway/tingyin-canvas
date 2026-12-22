# -*- coding: utf-8 -*-
"""应用侧执行选择：应用只选一个渠道，没选就跟随全局默认渠道（AGENTS 13.1）。

优先级：``channel_id`` → 旧 ``exec_targets`` 逐台勾选 → 全局默认渠道。
  - 渠道页：一个渠道可以挂多台 ComfyUI 节点，设一次全局默认。
  - 应用页：一个下拉选渠道；「跟随全局」时不写任何字段，全局默认一改全跟着变。

``exec_targets``（``["<pid>:<endpoint_id>", ...]``）保留为兼容快照 +
高级逐台勾选，保存勾选项时会清掉 ``channel_id``，保证只有一个真相源。
所有地址都动态解析，不写死 URL：插件改配置、渠道改默认后旧应用照样能跑。
"""
from __future__ import annotations

from typing import Any, Optional

from . import channel_plugins, channels, exec_pool, plugin_apps

FIELD = "exec_targets"
CHANNEL_FIELD = "channel_id"
AUTO = "auto"
MAX_TARGETS = 16


class AppExecError(ValueError):
    """执行端选择不合法。"""


def key_of(pid: str, endpoint_id: str) -> str:
    return f"{pid}:{endpoint_id}"


def _plugins() -> list[dict]:
    try:
        rows = channel_plugins.list_plugins().get("plugins") or []
    except Exception:  # noqa: BLE001 - 注册表坏不该让应用页 500
        return []
    return [r for r in rows if isinstance(r, dict)
            and r.get("protocol") == "comfyui"
            and r.get("enabled") and not r.get("removed")]


def _endpoints(pid: str) -> tuple[dict, list[dict]]:
    cfg = exec_pool.load(pid)
    return cfg, [ep for ep in cfg["endpoints"] if ep["enabled"]]


def default_key() -> str:
    """默认执行端 = 内置本机插件的第一个启用端点；配置变了自动跟着变。"""
    ordered = sorted(_plugins(), key=lambda r: (
        not r.get("builtin"), not r.get("default"), str(r.get("id") or "")))
    for row in ordered:
        _, eps = _endpoints(str(row["id"]))
        if eps:
            return key_of(str(row["id"]), str(eps[0]["id"]))
    return ""


def options() -> dict:
    """应用页下拉用的全量候选：按插件分组，带默认端与执行池启用标记。"""
    dkey = default_key()
    groups = []
    for row in _plugins():
        pid = str(row["id"])
        cfg, eps = _endpoints(pid)
        endpoints = []
        for ep in eps:
            key = key_of(pid, str(ep["id"]))
            endpoints.append({"key": key, "endpoint_id": ep["id"],
                              "label": ep["label"], "url": ep["url"],
                              "concurrency": ep["concurrency"],
                              "default": key == dkey})
        groups.append({"pid": pid, "plugin": row.get("name") or pid,
                       "builtin": bool(row.get("builtin")),
                       "pool_enabled": bool(cfg["enabled"] and cfg["mode"] == "thread"),
                       "endpoints": endpoints})
    return {"plugins": groups, "default_key": dkey,
            "total": sum(len(g["endpoints"]) for g in groups)}


def valid_keys() -> set[str]:
    return {ep["key"] for group in options()["plugins"] for ep in group["endpoints"]}


def _find(data: dict, model_id: str) -> Optional[dict]:
    """用户目录层（`data/gen_catalog.json`）里的那一条；内置/外部条目这里没有。"""
    return next((r for r in plugin_apps._rows(data)
                 if str(r.get("id") or "") == model_id), None)


def _catalog_row(model_id: str) -> Optional[dict]:
    """统一目录里的那一条：内置清单（`builtin/*`）、外部登记、厂商模型都只在这层。

    用户目录 `data/gen_catalog.json` 只是**覆盖层**（`gen_catalog._merge` 按 id 合并），
    所以「应用在不在」不能只看覆盖层——内置模板在自己文件里没有条目，只看覆盖层
    就会报「目录里找不到应用：builtin/h3-lossless」，调试运行页的渠道下拉直接瘫掉。
    """
    try:
        from . import gen_catalog
        return gen_catalog.model(model_id)
    except Exception:  # noqa: BLE001 - 目录坏了不该让应用页 500，按找不到处理
        return None


def _lookup(data: dict, model_id: str) -> Optional[dict]:
    """读用：先覆盖层，再统一目录。"""
    return _find(data, model_id) or _catalog_row(model_id)


def _writable(data: dict, model_id: str) -> dict:
    """写用：拿到一条能落字段的行。

    内置条目不在覆盖层里，直接写会无处可写（旧实现到这里就抛「目录里找不到应用」，
    应用详情页选渠道同样失败）。这里按目录的合并语义补一条**只带 id** 的覆盖行：
    `_merge` 会把它并到内置行上，门面（名字/分类/工作流）仍来自清单，只有
    执行渠道这几项被覆盖——不复制整条内置行，避免清单改了而覆盖层还留着旧门面。
    """
    row = _find(data, model_id)
    if row is not None:
        return row
    if _catalog_row(model_id) is None:
        raise AppExecError(f"目录里找不到应用：{model_id}")
    rows = data.get("models")
    if not isinstance(rows, list):
        rows = data["models"] = []
    row = {"id": model_id}
    rows.append(row)
    return row


def _listing(probe: bool = False) -> dict:
    """渠道清单；``probe=True`` 时每行多带 ``health``（在线 / 队列条数）。

    默认不探：应用详情页、生成链路只要配置，别为每次读都付一轮网络超时。
    只有「应用侧的执行渠道下拉」要显示可执行状态时才传 True（2026-11-29 用户：
    「应用的执行渠道也没有可执行状态」）。
    """
    try:
        return channels.listing(probe=probe)
    except Exception:  # noqa: BLE001 - 渠道文件坏不该让应用详情页 500
        return {"channels": [], "default": "", "default_name": "", "nodes": []}


def _external_model(model_id: str) -> Optional[dict]:
    """外部 REST 模型：它固定跑在自己的服务商渠道上，不参与 ComfyUI 选机。

    外部模型有两处登记，不能只认一处：
      * 「模型接入」页的协议 v2 → `data/providers.json`（`provider_store`）；
      * 老的 REST 适配器 → `data/external_models.json`（`external_api`）。
    只问后者的后果：v2 登记的外部模型掉进 ComfyUI 分支，应用页把执行渠道
    显示成「本机 ComfyUI」，还能被人改成别的本机渠道——模型根本不在那儿。
    """
    try:
        from . import provider_store
        hit = provider_store.model_of(model_id)
    except Exception:  # noqa: BLE001 - 配置坏了按「不是外部模型」处理
        hit = None
    if hit is not None:
        return hit
    try:
        from . import external_api
        return external_api.model_of(model_id)
    except Exception:  # noqa: BLE001 - 外部配置坏了按普通应用处理
        return None


def _browser_channel(model_id: str) -> Optional[dict]:
    """浏览器渠道（豆包这类）：模型跑在用户自己电脑上已登录的浏览器里。

    判定只看渠道清单里 ``protocol == "browser"`` 那一行自带的 ``models``，
    不认具体是哪一家。它的「执行端」不是机器而是账号，所以既不能选渠道、
    也不进 ComfyUI 的 endpoints 展开 —— 拿一条渠道行回去，前端据此显示
    账号状态和入口（``status_api`` / ``manage_url`` 由该渠道的后端提供）。
    """
    try:
        rows = channels.load().get("channels") or []
    except Exception:  # noqa: BLE001 - 渠道清单坏了按普通应用处理
        return None
    for row in rows:
        if str(row.get("protocol") or "") != "browser":
            continue
        for model in row.get("models") or []:
            if str((model or {}).get("id") or "") == model_id:
                return row
    return None


def _provider_face(pid: str) -> tuple[str, str]:
    """外部模型所属厂商的展示名与地址（渠道表里没有这条厂商时兜底用）。

    协议 v2 的 `providers.json` 只有厂商与模型两张表，`channels.json` 里没有
    对应记录，`channels.by_provider` 必然返回 None；那时名称要回落到厂商的
    label，否则应用页只能显示「应用默认」，用户看不出模型到底跑在哪一家。
    """
    if not pid:
        return "", ""
    try:
        from . import provider_store
        row = provider_store.provider_of(pid) or {}
        if row:
            return (str(row.get("label") or row.get("name") or ""),
                    str(row.get("base") or ""))
    except Exception:  # noqa: BLE001 - 读不到就试下一套
        pass
    try:
        from . import external_api
        row = external_api.provider_of(pid) or {}
    except Exception:  # noqa: BLE001 - 两套都读不到就交给调用方兜底
        row = {}
    return str(row.get("label") or row.get("name") or ""), str(row.get("base") or "")


def targets_of(model_id: str, probe: bool = False) -> dict:
    """应用当前的生效执行端（含渠道 / 全局默认回落），应用页与生成链路共用。

    ``probe=True`` 只给下拉框显示「这条渠道现在能不能跑」用：每行带 ``health``，
    与画布渠道弹层同一个口径（``channels._health_of``）。生成链路不传，保持零探测。
    """
    ext = _external_model(model_id)
    if ext is not None:
        listing = _listing(probe)
        pid = str(ext.get("provider") or "")
        ch = channels.by_provider(pid)
        rows = [c for c in listing.get("channels") or [] if c.get("enabled")]
        face_name, face_base = _provider_face(pid)
        return {"model_id": model_id, "kind": "external",
                "channel_id": (ch or {}).get("id", ""),
                "channel_name": str((ch or {}).get("name") or face_name or pid),
                "channel_base": str((ch or {}).get("base") or face_base or ""),
                "effective_channel": (ch or {}).get("id", ""),
                "using": "provider", "auto": True, "fixed": True,
                "targets": [], "channels": rows,
                "default_channel": str(listing.get("default") or ""),
                "default_channel_name": str(listing.get("default_name") or ""),
                "default_key": default_key(), "options": options()}
    browser = _browser_channel(model_id)
    if browser is not None:
        # 浏览器渠道没有机器可选：「执行端」就是浏览器里的账号，状态由它自己
        # 的状态接口给，应用页只负责显示和给入口。
        return {"model_id": model_id, "kind": "browser",
                "channel_id": str(browser.get("id") or ""),
                "channel_name": str(browser.get("name") or ""),
                "status_api": str(browser.get("status_api") or ""),
                "manage_url": str(browser.get("manage_url") or ""),
                "using": "browser", "auto": True, "fixed": True,
                "targets": [], "channels": [browser],
                "default_channel": "", "default_channel_name": "",
                "default_key": default_key(),
                "options": {"plugins": [], "default_key": "", "total": 0}}
    data = plugin_apps._read()
    row = _lookup(data, model_id)
    if row is None:
        raise AppExecError(f"目录里找不到应用：{model_id}")
    listing = _listing(probe)
    rows = [c for c in listing.get("channels") or [] if c.get("enabled")]
    cids = {str(c.get("id") or "") for c in rows}
    global_default = str(listing.get("default") or "")
    cid = str(row.get(CHANNEL_FIELD) or "").strip()
    if cid == AUTO or cid not in cids:
        cid = ""

    valid = valid_keys()
    dkey = default_key()
    raw = row.get(FIELD)
    stored = [str(k) for k in raw if isinstance(k, str)] if isinstance(raw, list) else []
    explicit = [k for k in stored if k in valid and k != AUTO]
    if cid:
        picked = [k for k in channels.expand(cid) if k in valid]
        auto, using = False, "channel"
    elif explicit and explicit != [dkey]:
        # 只存了一个「本机默认端」的旧数据视为没自定义：同样跟随全局默认。
        picked, auto, using = explicit, False, "custom"
    else:
        picked = [k for k in channels.expand("") if k in valid]
        auto, using = True, "default"
    if not picked:
        picked = [dkey] if dkey else []

    effective = cid or global_default
    name_of = next((str(c.get("name") or "") for c in rows
                    if c.get("id") == effective), "")
    return {"model_id": model_id, "targets": picked, "auto": auto,
            "using": using, "channel_id": cid,
            "effective_channel": effective, "channel_name": name_of,
            "default_channel": global_default,
            "default_channel_name": str(listing.get("default_name") or ""),
            "channels": rows, "default_key": dkey, "options": options()}


def save_targets(model_id: str, keys: Any) -> dict:
    """保存勾选；空数组 / 只留 auto = 恢复默认（跟随执行端配置，池子挑一台）。"""
    if keys is None:
        keys = []
    if _browser_channel(model_id) is not None:
        raise AppExecError("这个模型跑在本机浏览器里，没有可勾选的执行端；"
                          "去「设置 → 本机浏览器」开窗口或换号")
    if not isinstance(keys, list) or len(keys) > MAX_TARGETS:
        raise AppExecError(f"执行端选择必须是数组，最多 {MAX_TARGETS} 个")
    valid = valid_keys()
    clean: list[str] = []
    for raw in keys:
        key = str(raw).strip()
        if key == AUTO:
            continue
        if key not in valid:
            raise AppExecError(f"执行端不存在或已停用：{key}")
        if key not in clean:
            clean.append(key)
    dkey = default_key()
    if not clean:
        clean = [dkey] if dkey else []
    data = plugin_apps._read()
    row = _find(data, model_id)
    if row is None:
        # 内置条目：保存的就是「默认端」时没有要覆盖的东西，别为它新建一条
        # 只有 id 的覆盖行（清单哪天摘掉这条，它就成了点开必 404 的残条）。
        if _catalog_row(model_id) is None:
            raise AppExecError(f"目录里找不到应用：{model_id}")
        if clean == ([dkey] if dkey else []):
            return {"ok": True, "model_id": model_id, "targets": clean, "auto": True}
        row = _writable(data, model_id)
    row[FIELD] = clean
    row.pop(CHANNEL_FIELD, None)          # 逐台勾选与选渠道互斥，只留一个真相源
    plugin_apps._write(data)
    return {"ok": True, "model_id": model_id, "targets": clean,
            "auto": clean == [dkey]}


def save_channel(model_id: str, channel_id: str) -> dict:
    """应用选渠道。空 / auto / 当前全局默认 = 跟随全局（不写字段）。

    跟随全局时不落盘任何字段，所以管理员把全局默认换成别的渠道后，
    所有没单独指定的应用立即跟着变，不需要逐个改。
    """
    cid = str(channel_id or "").strip()
    if cid == AUTO:
        cid = ""
    if _external_model(model_id) is not None:
        raise AppExecError("外部 API 模型固定在它自己的渠道上，不能改执行渠道")
    if _browser_channel(model_id) is not None:
        raise AppExecError("这个模型跑在本机浏览器里：执行端就是浏览器里的账号，"
                          "不能换成 ComfyUI 渠道；去「设置 → 本机浏览器」开窗口或换号")
    data = plugin_apps._read()
    row = _find(data, model_id)
    if row is None and _catalog_row(model_id) is None:
        raise AppExecError(f"目录里找不到应用：{model_id}")
    if cid:
        reg = channels.load()
        hit = channels.find(reg, cid)
        if hit is None:
            raise AppExecError(f"渠道不存在或已停用：{cid}")
        if hit.get("protocol") == "external":
            raise AppExecError("这是外部 API 渠道，只能给外部模型应用用；"
                              "ComfyUI 应用请选 ComfyUI 渠道")
        if cid == reg["default"]:
            cid = ""
    if row is None:
        # 内置条目：只有真的指定了渠道才补覆盖行（跟随全局＝不写任何字段）
        row = _writable(data, model_id) if cid else None
    if row is not None:
        row.pop(FIELD, None)              # 清掉旧的逐台勾选快照
        if cid:
            row[CHANNEL_FIELD] = cid
        else:
            row.pop(CHANNEL_FIELD, None)
        plugin_apps._write(data)
    return {"ok": True, "model_id": model_id, "channel_id": cid,
            "auto": not cid, "targets": targets_of(model_id)["targets"]}


def resolve(model: dict) -> list[str]:
    """生成链路：应用记录 → 本次允许的执行端 key 列表（外部模型不参与选机）。

    渠道优先、旧逐台勾选次之、最后跟随全局默认；读失败交回落逻辑。
    """
    mid = str((model or {}).get("id") or "")
    if not mid or _external_model(mid) is not None or _browser_channel(mid) is not None:
        return []
    try:
        return targets_of(mid)["targets"]
    except AppExecError:
        return []


def resolve_run(model: dict, channel_id: str = "", node_key: str = "") -> list[str]:
    """调试运行页的「本次渠道」：只展开目标，不写应用配置。

    和 ``save_channel`` 的区别是**不落盘**——上一页存的是长期默认，调试页选的
    只作用于这一次提交，刷新页面就回到应用设置。选择无效（渠道不存在、停用、
    外部渠道）时回落到应用自己的配置，不让一次临时选择把提交搞失败。

    ``node_key`` 是画布级「只用一台」的钉子（见 ``_pin``），只在候选里收窄。
    """
    cid = str(channel_id or "").strip()
    node = str(node_key or "").strip()
    if not cid or cid == AUTO:
        # 跟随全局：resolve → targets_of → channels.expand("")，
        # 显式全局默认（远程）只走那条，没表态才全池自动调度。
        return _pin(resolve(model), node)
    if _external_model(str((model or {}).get("id") or "")) is not None:
        return []
    if cid == channels.ANY:
        # 随机可用不是渠道，find() 查不到：以前落进「无效渠道回落应用
        # 配置」，窄接口与旧契约 channel_keys('any') 口径分叉。
        # 与 expand('any') 同口径：全池启用端点为候选，调度剔离线。
        return _pin([k for k in channels.expand(cid) if k in valid_keys()],
                    node)
    try:
        reg = channels.load()
        hit = channels.find(reg, cid)
        if hit is None or hit.get("enabled") is False or \
                str(hit.get("protocol") or "") == "external":
            return _pin(resolve(model), node)
        picked = [k for k in channels.expand(cid) if k in valid_keys()]
    except Exception:  # noqa: BLE001 - 临时选择不该拖垮提交
        return _pin(resolve(model), node)
    return _pin(picked or resolve(model), node)


def target_of_keys(keys: Any) -> list[dict]:
    """执行端 key 列表 → 上传用的目标（只认启用端点，同 base 只留一份）。

    上传要打到「有可能被派到」的每一台，所以这里是**多台**语义；
    停用端点 / 没有 URL / 同一个 base 写了两遍都要在这里滤掉。
    """
    out: list[dict] = []
    seen: set[str] = set()
    for key in keys or []:
        pid, _, eid = str(key).partition(":")
        if not pid or not eid:
            continue
        try:
            pool = exec_pool.pool_for(pid)
        except Exception:  # noqa: BLE001 - 读不到池就当没绑，回落默认地址
            pool = None
        if pool is None:
            continue
        for endpoint in (pool.cfg.get("endpoints") or []):
            if str(endpoint.get("id")) != eid or endpoint.get("enabled", True) is False:
                continue
            if not str(endpoint.get("url") or ""):
                continue
            target = exec_pool.target_of(endpoint, pool.cfg, pid)
            base = str(target.get("base") or "").rstrip("/")
            if not base or base in seen:
                continue
            seen.add(base)
            out.append(target)
    return out


def enabled_keys() -> list[str]:
    """执行池里所有启用的 ComfyUI 端点（跨插件），顺序与插件注册表一致。"""
    out: list[str] = []
    for row in _plugins():
        pid = str(row.get("id") or "")
        if not pid:
            continue
        cfg, eps = _endpoints(pid)
        out.extend(key_of(pid, str(ep["id"])) for ep in eps)
    return out


def _note_fallback(cid: str, keys: list[str]) -> None:
    """显式渠道的节点全被停用时 ``channels.expand`` 会回落本机——留一条痕迹。

    回落本身是既有契约（宁可跑本机也不要整条链路断），但它**静默**：用户在 A
    渠道上点生成，任务跑到 B 渠道/本机的机器上，界面上没有任何迹象。这里把
    回落记进 diag，排查「明明选了云却打本机」时至少有一条线头。
    任何异常都不许影响选机。
    """
    try:
        ch = channels.find(channels.load(), cid) or {}
        if set(ch.get("nodes") or []) & channels.available_keys():
            return
        from . import diag
        diag.note("channel.fallback",
                  RuntimeError(f"渠道 {cid} 没有可用节点，已回落 {keys}"), detail=cid)
    except Exception:  # noqa: BLE001 - 记日志失败不能拖累任务
        pass


def _pin(keys: list[str], node_key: str, allowed: Any = None) -> list[str]:
    """把候选端点收成用户点名的那一台；钉子不在候选内就**原样返回**。

    画布级「只用一台（单发）」钉的是 ``<pid>:<endpoint_id>``。那台机器下线、被踢出
    渠道、端点换了 id 之后钉子就对不上 —— 这时宁可回到渠道原来的候选（自动分流），
    也不能让整张画布的节点一起报「执行端不存在」。

    ``keys`` 为空表示「不限端点」（交给执行池调度），这时改在 ``allowed``（全部启用
    的端点）里核对钉子；没给 ``allowed`` 就当无从核对，原样放行。
    """
    key = str(node_key or "").strip()
    if not key:
        return keys
    if key in list(keys or []) or (allowed is not None and key in list(allowed)):
        return [key]
    return keys


def channel_keys(channel_id: str = "", node_key: str = "") -> list[str]:
    """本次任务允许的执行端 key；**空列表 = 不限端点**（交给执行池调度）。

    画布节点/旧契约没有 model 可查，只能按渠道算。三条规则：

    * 显式渠道 → 该渠道展开出的端点（钉死，用户点名了就别乱跑）；
    * 跟随全局 → 全局默认渠道的端点；
    * 例外：全局默认还是内置「本机 ComfyUI」、而执行池里有多台机器时，返回空
      —— 老配置（从没建过渠道的多机池）本来就是池内负载均衡，钉到 `local_key()`
      的第一台等于把另外几台废掉。只有真的建了渠道才收窄。

    ``node_key`` 非空时再收成这一台（见 ``_pin``）：一条任务只发一台，不群发。
    """
    cid = str(channel_id or "").strip()
    node = str(node_key or "").strip()
    if cid == AUTO:
        cid = ""          # auto = 跟随全局，与空值同一条路（见 expand）
    if cid:
        keys = [k for k in channels.expand(cid)]
        _note_fallback(cid, keys)
        return _pin(keys, node)
    try:
        reg = channels.load()
        default = str(reg.get("default") or "")
        explicit = bool(reg.get("default_explicit"))
    except Exception:  # noqa: BLE001 - 渠道文件坏了按「没渠道」处理
        default, explicit = "", False
    # 例外只对「没表态」成立：用户显式把本机设为默认，就是要钉本机，
    # 不能因为池里有多台又把任务撒回全池。
    if not explicit and default in ("", channels.LOCAL_ID) \
            and len(enabled_keys()) > 1:
        return _pin([], node, enabled_keys())
    return _pin([k for k in channels.expand(default)], node)


def upload_targets_for_channel(channel_id: str = "", node_key: str = "") -> list[dict]:
    """按渠道取**素材上传**目标：画布那条链路没有 model，只能按渠道算。

    以前画布上传走的是「ComfyUI 设置」里的单机地址（没有这份配置时退回
    ``SIMPLE_COMFY_URL``），于是渠道里配着云端、上传照样打 127.0.0.1 ——
    本机没开 ComfyUI 就报 WinError 10061，看着像渠道没生效，其实是上传
    这一步根本不认渠道。

    「不限端点」（``channel_keys`` 返回空）时要把池里**每一台**都传一遍：
    提交时池子可能派给任意一台，少传一台就是「Invalid image file」。
    """
    keys = channel_keys(channel_id, node_key)
    return target_of_keys(keys or enabled_keys())


def upload_targets(model: dict, channel_id: str = "", node_key: str = "") -> list[dict]:
    """本次提交的**素材上传**要打到的全部候选执行端。

    素材上传发生在提交之前（``gen_api`` 组请求时就要把参考图传到 ComfyUI
    input），那时执行池还没选机。以前这一步走的是插件默认地址——
    一旦默认地址和执行端不是同一台（换过端口、加了渠道、多 URL 池），
    生图不带参考图照样成功，一编辑参考图就报「Invalid image file」，
    看起来像工作流坏了，实际是图传到了另一台机器。

    再往前只传第一台，多端点时执行池仍可能挑中另一台。现在把候选端全给出去，
    由 ``comfy.upload_multi_scope`` 逐台传一遍：上传幂等（同名覆盖、名字带
    时间戳+uuid 全局唯一），多传一次远比「任务派到没图的那台」便宜。
    """
    return target_of_keys(resolve_run(model, channel_id, node_key))


def upload_target(model: dict, channel_id: str = "", node_key: str = "") -> Optional[dict]:
    """单端版本：候选执行端的第一个（保留给只需要一台的场景与既有测试）。"""
    targets = upload_targets(model, channel_id, node_key)
    return targets[0] if targets else None
