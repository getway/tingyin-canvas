# -*- coding: utf-8 -*-
"""ComfyUI 内嵌代理 + 统一端点接口。

为什么走后端同源代理，而不是 iframe 直连 ComfyUI 地址：
- 远端 Basic / Bearer 凭据存在服务端密钥文件里，iframe 直连要么弹浏览器
  登录框，要么把密码拼进 URL（进历史/日志）。代理在服务端注入鉴权头，
  密码不进前端、不进 URL、不进日志。
- X-Frame-Options / CSP frame-ancestors 会挡直连内嵌；代理剥掉这两头，
  本地/远端/仙宫云任何端点都能在画布里打开真实 ComfyUI 页面。
- 同源后 ComfyUI 前端的 /api、/ws 请求经注入垫片改写回代理前缀，
  节点画布可交互、缩放平移、改参数保存，同步 diff 走既有 userdata 通道。

安全边界：代理目标只能是执行池里已配置的端点（key 查表），不是任意 URL
转发；画布本身的访问鉴权（auth_guard 中间件）覆盖 HTTP，WS 单独校验。
"""
from __future__ import annotations

import asyncio
import re
import threading
import time
from urllib.parse import quote, unquote, urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Request, WebSocket
from fastapi.responses import Response, StreamingResponse
from starlette.background import BackgroundTask

from . import comfy_endpoints, proxy_env

router = APIRouter()

# ComfyUI 前端会打的根路径前缀：垫片与静态改写共用这一份
_ROOT_PATHS = ("api", "extensions", "view", "upload", "prompt", "queue",
               "history", "object_info", "system_stats", "userdata", "ws",
               "assets", "models", "embeddings", "free", "interrupt",
               "user.css", "materialdesignicons.min.css", "favicon.ico")
_DROP_REQ_HEADERS = {"host", "content-length", "authorization", "cookie",
                     "accept-encoding", "connection"}
_DROP_RESP_HEADERS = {"content-length", "content-encoding",
                      "transfer-encoding", "connection",
                      "x-frame-options", "content-security-policy"}


_CLIENTS: dict[str, httpx.AsyncClient] = {}
# 静态资源服务端缓存：远端 ComfyUI 首屏几百个文件 + object_info 几 MB，
# 经隧道逐个拉很慢；缓存后二次打开秒开（TTL 内节点表可能略旧，过期重拉）。
_CACHE: dict[str, tuple[float, int, dict, bytes]] = {}
_CACHE_TTL = 600.0
_CACHE_MAX = 96 * 1024 * 1024


def _cacheable(path: str) -> bool:
    return (path.startswith(("assets/", "extensions/"))
            or path in ("api/object_info", "api/extensions"))


def _shared_client(base: str) -> httpx.AsyncClient:
    client = _CLIENTS.get(base)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(60.0, connect=10.0),
            follow_redirects=False,
            limits=httpx.Limits(max_connections=32,
                                max_keepalive_connections=32),
            **proxy_env.httpx_kwargs(base))
        _CLIENTS[base] = client
    return client


def _prefix(key: str) -> str:
    return "/comfy-embed/" + quote(str(key), safe="")


def _shim(key: str) -> str:
    prefix = _prefix(key)
    roots = "|".join(re.escape(p) for p in _ROOT_PATHS)
    return (
        "<script>(function(){var P=" + repr(prefix) + ";"
        "var R=new RegExp('^/(" + roots + ")([/\\\\?]|$)');"
        "function rw(u){try{var s=String(u);"
        "if(s.indexOf(P+'/')===0||s===P)return s;"
        "var a=new URL(s,location.href);"
        "if(a.origin===location.origin&&R.test(a.pathname))"
        "return P+a.pathname+a.search+a.hash;"
        "return s;}catch(e){return u;}}"
        "var F=window.fetch;window.fetch=function(u,o){"
        "if(typeof u==='string')u=rw(u);"
        "else if(u&&u.url)u=new Request(rw(u.url),u);"
        "return F.call(this,u,o);};"
        "var X=XMLHttpRequest.prototype.open;"
        "XMLHttpRequest.prototype.open=function(m,u){"
        "arguments[1]=rw(u);return X.apply(this,arguments);};"
        "var W=window.WebSocket;"
        "window.WebSocket=function(u,p){var s=String(u);"
        "try{var a=new URL(s,location.href);"
        "if(R.test(a.pathname)){a.protocol=location.protocol==='https:'?'wss:':'ws:';"
        "a.host=location.host;a.pathname=P+a.pathname;s=a.toString();}}catch(e){}"
        "return p!==undefined?new W(s,p):new W(s);};"
        "window.WebSocket.prototype=W.prototype;"
        "Object.assign(window.WebSocket,W);"
        "if(window.EventSource){var E=window.EventSource;"
        "window.EventSource=function(u,o){return new E(rw(u),o);};"
        "window.EventSource.prototype=E.prototype;}"
        "})();</script>"
    )


def _rewrite_text(text: str, key: str, is_html: bool) -> str:
    prefix = _prefix(key)
    roots = "|".join(re.escape(p) for p in _ROOT_PATHS)
    # 静态引用：src="/assets/..."、import("/extensions/...")、url(/...)
    text = re.sub(r'(["\'(=])/(?=(?:' + roots + r')(?:/|\?|["\')]))',
                  r"\1" + prefix + "/", text)
    if is_html and "<head" in text:
        text = re.sub(r"(<head[^>]*>)", r"\1" + _shim(key), text, count=1)
    return text


@router.get("/api/comfy-endpoints")
def list_comfy_endpoints(probe: bool = False):
    """统一端点列表：本地/远端/仙宫云一处看，probe=1 附实时状态。"""
    return comfy_endpoints.list_endpoints(probe=probe)


@router.get("/api/comfy-endpoints/model-check")
def comfy_endpoint_model_check(name: str = ""):
    """同一模板按端点分别查模型命中（跨端点复用同一映射）。"""
    if not name:
        raise HTTPException(status_code=400, detail="缺少 name")
    try:
        return comfy_endpoints.model_check(name)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/api/comfy-endpoints/{key:path}/default")
def comfy_endpoint_default(key: str):
    try:
        return comfy_endpoints.set_default_endpoint(unquote(key))
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(exc))


@router.api_route("/comfy-embed/{key}/{path:path}",
                  methods=["GET", "POST", "PUT", "DELETE", "PATCH",
                           "HEAD", "OPTIONS"])
async def comfy_embed_proxy(key: str, path: str, request: Request):
    target = comfy_endpoints.target_for_key(unquote(key))
    if not target or not target.get("base"):
        raise HTTPException(status_code=404, detail="ComfyUI 端点不存在")
    base = str(target["base"]).rstrip("/")
    # 用 raw_path 保留 %2F 等编码：ComfyUI userdata 把 workflows%2Fxxx.json
    # 当一段路径，解码成斜杠就 404（实测）。
    raw = (request.scope.get("raw_path") or b"").decode("latin-1")
    marker = "/comfy-embed/" + quote(key, safe="") + "/"
    suffix = raw[len(marker):] if raw.startswith(marker) else path.lstrip("/")
    url = base + "/" + suffix
    if request.url.query:
        url += "?" + request.url.query
    headers = {k: v for k, v in request.headers.items()
               if k.lower() not in _DROP_REQ_HEADERS}
    headers.update(target.get("headers") or {})
    # 需要改写的文本（html/js/css）要明文；其余（object_info 几 MB JSON）
    # 透传 gzip + 流式转发，否则整包读完再回前端 fetch 直接超时（实测）。
    rewrite = path == "" or path.endswith((".html", ".js", ".css"))
    cache_key = base + "/" + suffix + "?" + request.url.query
    if request.method == "GET" and _cacheable(path):
        hit = _CACHE.get(cache_key)
        if hit and time.time() - hit[0] < _CACHE_TTL:
            _ts, status, cached_headers, content = hit
            ctype = (cached_headers.get("content-type") or "").lower()
            if any(t in ctype for t in ("javascript", "text/css")):
                content = _rewrite_text(
                    content.decode("utf-8", "replace"),
                    unquote(key), False).encode("utf-8")
            return Response(content=content, status_code=status,
                            headers=cached_headers,
                            media_type=cached_headers.get("content-type"))
    if not rewrite and request.headers.get("accept-encoding"):
        headers["accept-encoding"] = request.headers["accept-encoding"]
    body = await request.body()
    try:
        # 共享连接池：ComfyUI 前端首屏 300+ 静态请求，每请求新建连接
        # （TLS+隧道握手）实测要 90 秒以上；keep-alive 复用后秒开。
        client = _shared_client(base)
        req = client.build_request(request.method, url,
                                   headers=headers, content=body)
        resp = await client.send(req, stream=True)
    except httpx.TransportError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"连不上该 ComfyUI 端点（{type(exc).__name__}）") from exc
    drop = _DROP_RESP_HEADERS if rewrite else (
        _DROP_RESP_HEADERS - {"content-encoding"})
    out_headers = {k: v for k, v in resp.headers.items()
                   if k.lower() not in drop}
    location = out_headers.get("location") or ""
    if location:
        if location.startswith(base):
            out_headers["location"] = _prefix(unquote(key)) + location[len(base):]
        elif location.startswith("/"):
            out_headers["location"] = _prefix(unquote(key)) + location
    if "/assets/" in ("/" + path) and resp.status_code == 200:
        # 带哈希的静态资源不变，浏览器长缓存，二次打开秒开
        out_headers["cache-control"] = "public, max-age=31536000, immutable"
    ctype = (resp.headers.get("content-type") or "").lower()
    if rewrite or _cacheable(path) or any(
            t in ctype for t in ("text/html", "javascript", "text/css")):
        content = await resp.aread()
        await resp.aclose()
        if request.method == "GET" and _cacheable(path) \
                and resp.status_code == 200:
            total = sum(len(v[3]) for v in _CACHE.values())
            if total + len(content) < _CACHE_MAX:
                store_headers = {k: v for k, v in out_headers.items()
                                 if k.lower() != "content-encoding"}
                _CACHE[cache_key] = (time.time(), resp.status_code,
                                     store_headers, content)
        if any(t in ctype for t in ("text/html", "javascript", "text/css")):
            try:
                text = content.decode(resp.encoding or "utf-8", "replace")
                content = _rewrite_text(text, unquote(key),
                                        "text/html" in ctype).encode("utf-8")
            except Exception:  # noqa: BLE001 改写失败原样透传，不挡页面
                pass
        return Response(content=content, status_code=resp.status_code,
                        headers=out_headers,
                        media_type=resp.headers.get("content-type"))
    return StreamingResponse(
        resp.aiter_raw(), status_code=resp.status_code,
        headers=out_headers,
        media_type=resp.headers.get("content-type"),
        background=BackgroundTask(resp.aclose))


@router.websocket("/comfy-embed/{key}/ws")
async def comfy_embed_ws(websocket: WebSocket, key: str):
    """WS 代理：ComfyUI 进度/执行事件通道，鉴权头服务端注入。"""
    from . import auth_guard, ws_client
    if auth_guard.enabled() and not auth_guard.check_any(
            websocket.headers.get("authorization") or "",
            websocket.headers.get("x-api-key") or ""):
        await websocket.close(code=4401)
        return
    target = comfy_endpoints.target_for_key(unquote(key))
    if not target or not target.get("base"):
        await websocket.close(code=4404)
        return
    base = str(target["base"]).rstrip("/")
    parts = urlsplit(base)
    scheme = "wss" if parts.scheme == "https" else "ws"
    query = websocket.url.query
    upstream_url = f"{scheme}://{parts.netloc}{parts.path}/ws"
    if query:
        upstream_url += "?" + query
    await websocket.accept()
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()

    def pump():
        try:
            with ws_client.WebSocket(
                    upstream_url, timeout=30,
                    headers=target.get("headers") or {}) as ws:
                pump.ws = ws  # type: ignore[attr-defined]
                while True:
                    try:
                        item = ws.read()
                    except ws_client.WebSocketTimeout:
                        continue
                    if item is None:
                        break
                    opcode, payload = item
                    loop.call_soon_threadsafe(queue.put_nowait,
                                              (opcode, payload))
        except Exception:  # noqa: BLE001 上游断开就关下游
            pass
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)

    thread = threading.Thread(target=pump, daemon=True)
    thread.start()

    async def downstream():
        while True:
            item = await queue.get()
            if item is None:
                return
            opcode, payload = item
            if opcode == 0x1:
                await websocket.send_text(payload.decode("utf-8", "replace"))
            else:
                await websocket.send_bytes(payload)

    async def upstream():
        while True:
            msg = await websocket.receive()
            if msg["type"] == "websocket.disconnect":
                return
            ws = getattr(pump, "ws", None)
            if ws is None:
                continue
            if msg.get("text") is not None:
                ws.send_text(msg["text"])
            elif msg.get("bytes") is not None:
                ws._send_frame(0x2, msg["bytes"])

    tasks = [asyncio.create_task(downstream()),
             asyncio.create_task(upstream())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        ws = getattr(pump, "ws", None)
        if ws is not None:
            try:
                ws.close()
            except Exception:  # noqa: BLE001
                pass
        try:
            await websocket.close()
        except Exception:  # noqa: BLE001
            pass
