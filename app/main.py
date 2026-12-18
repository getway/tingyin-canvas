# -*- coding: utf-8 -*-
"""听音 后端入口：无限画布（分镜台）+ 画布管理 + 手动资产库 + 生成通道。

范围：
  页面 / 画布 CRUD 与命名版本 / 单画布 JSON 导入导出 / 全量 zip 导入导出导入任务 /
  媒体上传与访问（Range、缩略图、尺寸）/ 节点剪贴板 / 手动维护的资产库 /
  统一生成通道（本地 ComfyUI + H3 引擎 + 模型接入登记的厂商）/ 跑片快照 / 状态

不包含（完整版 storyboard-canvas 才有）：
  提示词库、星图工作台、3D 导演台、AI 助手、画布 V2。相关接口返回 501 + 中文原因，
  列表类接口返回空数组——按钮照原样留在界面上，点了就知道本版本没有后端。

本模块只做编排：路由按域拆在 routes_canvas / routes_media / routes_imports /
routes_assets / routes_gen。
运行：python run.py（默认 127.0.0.1:3200）
"""
from __future__ import annotations

import hashlib
import html as _html_escape
import os
import re
import threading
import time
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import __author__, __author_douyin__, __demo_url__, __repo_url__, __reward_note__, __reward_qr__, __reward_wechat__, __version__
from . import apps, asset_version, assets, auth_guard, canvas_store, clipboard_store, config, depcheck, diag
from . import edition, edition_mark
from . import live_bridge
from . import imports, exports, net_config, setup_guard, transfer
from . import (routes_assets, routes_agent, routes_agent_pipelines, routes_canvas,
               routes_exports, routes_gen, routes_h3_lint, routes_imports, routes_jobs,
               routes_import_simple, routes_pipeline_runs, routes_plugins,
               routes_provider, routes_provider_wizard, routes_prompt_ai,
               routes_prompt_skills, routes_skill_packs, routes_update, routes_messages)
from . import (routes_app_exec, routes_channels, routes_mcp, routes_net,
               routes_plugin_host, routes_plugin_roots, routes_studio, routes_taskcenter)
from . import routes_auth
from . import routes_edition
from . import routes_media as media_routes
from . import routes_home
from . import routes_setup
from . import routes_live
from . import routes_node_pack
from . import routes_canvas_tools
from . import routes_reveal
from . import routes_longform
from . import routes_lora
from . import routes_xiangongyun, xgy_manager
from . import routes_studio_projects
from . import tasks, tool_links, tool_links_custom, tool_links_health, workflow_registry
from . import pipeline_runners, pipeline_runs

# 内部版专属模块：开源包在构建期把整个目录/文件剔掉，这里必须容错，
# 否则一个缺目录的包会在 `import` 阶段就起不来（用户看到的是「服务离线」，
# 而不是「这项功能要内部版」）。判据与 app/edition.py 是同一件事 ——
# 模块能不能导入，不另设开关，免得两处判据打架。
#
# 视频生成预览**随开源版一起发**（它不是内部版能力），这里的 preview_frames
# 只留一层防御：某个精简包（`data/edition.json` 或定制构建）真把它剔了，
# 服务照常起，只是预览帧扫不到、也铺不出来。
try:
    from . import preview_frames
except ImportError:                     # 极端精简包才可能缺
    preview_frames = None
try:
    from .doubao import routes as routes_doubao
except ImportError:                     # 开源包不含豆包渠道
    routes_doubao = None
try:
    from . import routes_webchat
except ImportError:                     # 开源包不含网页版助手
    routes_webchat = None

APP_VERSION = __version__
APP_AUTHOR = __author__
APP_AUTHOR_DOUYIN = __author_douyin__
# 体验站已下线：常量现在是空串，接口照发（前端空值不画），只为旧前端兼容
APP_DEMO_URL = __demo_url__
APP_REPO_URL = __repo_url__
APP_REWARD_QR = __reward_qr__
APP_REWARD_NOTE = __reward_note__
APP_REWARD_WECHAT = __reward_wechat__
config.ensure_dirs()
# 上一轮进程遗留的生成预览帧没人会再 drop（内存表只活在进程里）：按 mtime 收一次。
# 放线程里跑，别让扫目录拖住启动。开源包没有这一层，跳过即可。
if preview_frames is not None:
    threading.Thread(target=preview_frames.sweep, name="preview-sweep", daemon=True).start()
# 仙宫云 GPU 任务对账恢复（AGENTS 13.10）：抢卡/监控跨重启续跑，过期实例补销毁。
# 放线程里跑且容错：上游联网慢或模块异常都不许拖住启动。
def _xgy_recover():
    try:
        xgy_manager.manager.recover()
    except Exception as _exc:  # noqa: BLE001 - 恢复失败只记诊断，页面里还能手动处理
        diag.note("main.xgy_recover", _exc)
threading.Thread(target=_xgy_recover, name="xgy-recover", daemon=True).start()
imports.init()
# 导出任务共用同一份任务层：这里只补「清一天前的产物」，任务状态由 job_store 管
exports.init()
# 实时桥令牌先落地：MCP 脚本 / 连接器安装器在「还没人调过接口」时也要能读到。
live_bridge.token()
# SIMPLE_API_KEYS 引导导入：只在文件里没有对应记录时建一次，之后以文件为准。
auth_guard.bootstrap_env_keys()

# 随包内置的官方厂商插件：首次启动装进插件目录（幂等，装过的不动）。
# 放启动阶段而不是打包阶段：插件目录在数据根下，用户重装/升级要保留自己的增删。
try:
    from . import bundled_plugins
    _seeded = bundled_plugins.seed()
    if _seeded.get("installed"):
        print(f"[plugins] 随包插件已安装：{', '.join(_seeded['installed'])}", flush=True)
except Exception as _exc:  # noqa: BLE001 - 插件是增强，失败不拦启动
    diag.note("main.bundled_plugins", _exc)

class _ApiETagMiddleware:
    """GET /api/* 的 JSON 响应带 ETag + ``Cache-Control: private, no-cache``。

    空闲轮询（状态/任务/渠道健康）每分钟几十个请求，响应没变时浏览器
    带 If-None-Match 回来、服务端回 304 空体，省传输与前端 JSON 解析；
    服务端仍要算一遍响应（不省 CPU），所以只做便宜的这一半，降频归前端。
    纯 ASGI 实现：BaseHTTPMiddleware 会把响应包成流，拿不到完整 body。
    必须注册在 GZip 内层——对压缩后的字节算 ETag，gzip 时间戳会让它
    每次都变，永远 304 不了。带密钥的接口（MCP/鉴权/setup）不参与。
    """

    _SKIP = ("/api/mcp", "/api/auth", "/api/setup")
    _MAX = 4 * 1024 * 1024

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or scope.get("method") != "GET" \
                or not str(scope.get("path") or "").startswith("/api/") \
                or str(scope.get("path") or "").startswith(self._SKIP):
            await self.app(scope, receive, send)
            return
        start = None
        chunks: list[bytes] = []
        total = 0
        overflow = False
        passthrough = False

        async def capture(message):
            nonlocal start, total, overflow, passthrough
            if message["type"] == "http.response.start":
                start = message
                # 资格在 start 就判：SSE / 文件流不能等 body 攒完再发，
                # 那等于把长连接堵死。合格的只有 200 + JSON + 无 cookie。
                headers = [(k.lower(), v) for k, v in (start.get("headers") or [])]
                ctype = next((v for k, v in headers if k == b"content-type"), b"")
                passthrough = not (
                    start.get("status") == 200
                    and ctype.startswith(b"application/json")
                    and not any(k == b"set-cookie" for k, _ in headers)
                    and not any(k == b"cache-control" for k, _ in headers)
                    and not any(k == b"etag" for k, _ in headers))
                if passthrough:
                    await send(start)
                return
            if message["type"] != "http.response.body":
                await send(message)
                return
            body = message.get("body") or b""
            if passthrough or overflow:
                await send(message)
                return
            chunks.append(body)
            total += len(body)
            if total > self._MAX:
                overflow = True
                await send(start)
                for chunk in chunks:
                    await send({"type": "http.response.body", "body": chunk,
                                "more_body": True})
                chunks.clear()
                if not message.get("more_body"):
                    await send({"type": "http.response.body", "body": b""})
                return
            if message.get("more_body"):
                return
            await self._finish(scope, start, b"".join(chunks), send)

        await self.app(scope, receive, capture)

    async def _finish(self, scope, start, body: bytes, send):
        etag = 'W/"%s"' % hashlib.sha256(body).hexdigest()[:32]
        req_headers = {k.lower(): v for k, v in (scope.get("headers") or [])}
        inm = req_headers.get(b"if-none-match", b"").decode("latin-1")
        candidates = [c.strip().removeprefix("W/") for c in inm.split(",")]
        cache = b"private, no-cache"
        if "*" in candidates or etag.removeprefix("W/") in candidates:
            await send({"type": "http.response.start", "status": 304,
                        "headers": [(b"etag", etag.encode()),
                                    (b"cache-control", cache),
                                    (b"vary", b"Authorization")]})
            await send({"type": "http.response.body", "body": b""})
            return
        out = [(k, v) for k, v in (start.get("headers") or [])
               if k.lower() not in (b"cache-control", b"etag")]
        out += [(b"etag", etag.encode()), (b"cache-control", cache),
                (b"vary", b"Authorization")]
        await send({**start, "headers": out})
        await send({"type": "http.response.body", "body": body})


app = FastAPI(title="听音", version=APP_VERSION)
# 注册顺序 = 由内到外（add_middleware 往栈头插）：ETag 先注册，
# 落在 GZip 内层，对未压缩的 JSON 算哈希。
app.add_middleware(_ApiETagMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=config.ALLOW_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
# 打开画布要一次性拉 h3-canvas.js + 画布 JSON（MB 级），压缩能省一半以上传输。
app.add_middleware(GZipMiddleware, minimum_size=1024)


# ------------------------- 静态资源缓存头 -------------------------
# 前端约定：JS/CSS 引用带 ?v= 版本号（改文件必递增），可给长缓存；
# 缩略图按文件 mtime 做缓存键，用一周短缓存兜底。
_STATIC_CACHE_RE = re.compile(r"\.(js|mjs|css|png|jpg|jpeg|svg|webp|ico|woff2?)$", re.I)


@app.middleware("http")
async def _static_cache_headers(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path
    if path.startswith("/static/") and _STATIC_CACHE_RE.search(path):
        if "v=" in request.url.query:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            response.headers["Cache-Control"] = "public, max-age=3600"
    elif path.startswith(("/api/media-preview", "/api/media-size")):
        response.headers["Cache-Control"] = "public, max-age=604800"
    elif (response.headers.get("content-type") or "").startswith("text/html"):
        # HTML 入口页必须可协商缓存：浏览器对无 Cache-Control 的响应会按
        # Last-Modified 启发式缓存，HTML 里的 ?v= 版本号就永远走不到新 CSS/JS。
        response.headers["Cache-Control"] = "no-cache"
    return response


# ------------------------- 准入与安全头 -------------------------
# Host 头必须是本机名，否则 421：防 DNS rebinding（恶意域名解析到 127.0.0.1 后
# 浏览器会把它当同源，能读到本机接口的响应）。对外提供服务须显式关掉这道闸。
#
# 访问鉴权（设置 → 常规）是**另一件事**：默认关闭，开启后全站要凭据。通道有两条：
# HTTP Basic（浏览器原生，覆盖页面/图片/iframe/SSE）与 API Key（脚本/CI 用，
# `Authorization: Bearer tyk-…` 或 `X-API-Key`，见 `auth_guard.check_any`）。
# 为什么不前端发 token：只有浏览器凭据缓存能一次覆盖 <img>/<iframe>，fetch 才加得了头。
# `/api/mcp` 自己有一套 Bearer 令牌（外面客户端不一定能弹 Basic 框），单独放行。
#
# Origin 闸（防跨站写）：鉴权关闭时接口对回环全开，浏览器里任何网页都能对
# 127.0.0.1 发 POST（fetch 不成功但**请求会发出**——简单请求没有预检）。
# 所以对会改状态的请求验 Origin：带了 Origin 且不是本机自己的源 = 别的网站
# 在指使浏览器打我们，403。没带 Origin 的不是浏览器（curl/SDK/健康检查），不归它管。
def _host_name(value: str) -> str:
    raw = (value or "").strip().lower()
    if raw.startswith("["):                    # [::1]:3200
        return raw.split("]", 1)[0] + "]"
    return raw.split(":", 1)[0]


_AUTH_SKIP_PATHS = ("/api/mcp", "/mcp")
_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def _origin_allowed(request: Request) -> bool:
    """跨站写防护：只看**浏览器一定带**的那个头。

    - `Origin`（fetch/XHR 同源与跨源都带、表单 POST 也带）：非空就必须是
      本机自己的源（Host 的端口回环形态或 CORS 白名单里的条目）；
    - `Referer` 是老表单的唯一线索，Origin 缺席时才看它，同一套判定。
    两条都没有 → 不是浏览器发起的（curl / MCP 客户端 / 桌面壳 probe），放行——
    它们不受「别的网页指使浏览器」这条威胁模型约束。
    """
    if request.method in _SAFE_METHODS:
        return True
    host_header = request.headers.get("host", "")
    origin = (request.headers.get("origin") or "").strip()
    if not origin:
        referer = (request.headers.get("referer") or "").strip()
        if not referer:
            return True
        origin = referer
    try:
        parts = urlsplit(origin)
        origin_host = _host_name(parts.netloc)
    except ValueError:
        return False
    if not origin_host:
        return False
    if origin_host in config.LOOPBACK_HOSTS:
        # 回环名 + 端口对得上才算同源：恶意页面把 Origin 写成
        # http://127.0.0.1:别的端口 也过不了（端口错就是跨站）。
        origin_port = parts.port or (443 if parts.scheme == "https" else 80)
        our_port = request.url.port or (443 if request.url.scheme == "https" else 80)
        return origin_port == our_port
    # 非回环监听时，CORS 白名单里的源是用户显式配的，同样算自己人。
    for allowed in config.ALLOW_ORIGINS:
        try:
            if _host_name(urlsplit(allowed).netloc) == origin_host:
                return True
        except ValueError:
            continue
    return False

_AUTH_HTML = (
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">'
    '<title>需要登录 · 听音</title></head>'
    '<body style="margin:0;display:flex;align-items:center;justify-content:center;'
    'height:100vh;font:15px/1.7 system-ui,-apple-system,Segoe UI,Microsoft YaHei,sans-serif;'
    'background:#111;color:#eee">'
    '<div style="max-width:460px;padding:28px;border:1px solid #333;border-radius:14px">'
    '<b style="font-size:17px">这台机器开启了访问鉴权</b>'
    '<p style="color:#aaa;margin:10px 0 0">浏览器应该弹出登录框。没弹或忘了账号密码时：'
    '在设置里关掉鉴权，或设环境变量 <code>SIMPLE_AUTH_DISABLED=1</code> 重启，'
    '也可以删掉数据目录里的 <code>auth.json</code>。</p>'
    '</div></body></html>'
)

# Host 闸的说明页：浏览器打开时给一张能读的页面，而不是一坨 JSON。
# 文案里的关键字（SIMPLE_ALLOW_REMOTE / 0.0.0.0 / 访问鉴权）与 JSON 那份逐字一致——
# 排错的人会直接搜这几个词，两处口径分叉就等于让人白搜。
_HOST_HTML = (
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">'
    '<title>只接受本机访问 · 听音</title></head>'
    '<body style="margin:0;display:flex;align-items:center;justify-content:center;'
    'min-height:100vh;font:15px/1.8 system-ui,-apple-system,Segoe UI,Microsoft YaHei,sans-serif;'
    'background:#111;color:#eee">'
    '<div style="max-width:560px;padding:28px;border:1px solid #333;border-radius:14px">'
    '<b style="font-size:17px">这个地址只接受本机回环访问</b>'
    '<p style="color:#aaa;margin:10px 0 0">现在是用另一台机器 / 另一个域名打开的，'
    '为了防「恶意域名解析到 127.0.0.1」（DNS rebinding），默认一律拒绝。</p>'
    '<p style="color:#aaa;margin:14px 0 0"><b>要对外提供服务，按顺序做两件事：</b></p>'
    '<p style="color:#bbb;margin:6px 0 0">1. 打开「设置 → 常规 → 访问鉴权」，设好账号密码并开启'
    '（或用下面的环境变量一次性打开）；</p>'
    '<p style="color:#bbb;margin:6px 0 0">2. 设 <code>SIMPLE_ALLOW_REMOTE=1</code>，'
    '或把「服务监听」改成 <code>0.0.0.0</code>，然后重启服务。</p>'
    '<p style="color:#888;margin:14px 0 0">重启后第一次从远程进来，会先要求完成'
    '「首次设置」（选数据目录 + 设管理员密码），之后才放行。</p>'
    '</div></body></html>'
)


def _wants_html(request: Request) -> bool:
    """这条请求是不是浏览器在要页面。接口（/api/）一律回 JSON，别让它变成 HTML。"""
    return ("text/html" in (request.headers.get("accept") or "")
            and not request.url.path.startswith("/api/"))


def _auth_needed(request: Request) -> bool:
    """这一条请求要不要过鉴权。开关关闭时一律不拦（默认形态不变）。

    首次设置的免鉴权**只**在「向导开 + 未完成 + 尚无密码 + 鉴权未开」时成立
    （`setup_guard.unauthenticated_allowed`）：全新镜像里一个凭据都没有，
    不放行就走不了向导。已有密码 / 鉴权已开启后 `/setup` 与 `/api/setup*`
    回归正常鉴权——以前「未完成就免鉴权」让开了鉴权的部署也能被局域网
    无凭据接管（P0-1，向导默认关、`setup.json` 永远不存在是常态）。
    唯一衔接：向导里刚设完密码的浏览器凭一次性 cookie 令牌走完 finish
    （`setup_guard.issue_finish_token`），令牌只对这一步有效。
    """
    if request.method == "OPTIONS":        # CORS 预检不带凭据，拦了等于把跨源接口弄死
        return False
    path = request.url.path
    if path in _AUTH_SKIP_PATHS:
        return False
    if path in ("/setup", "/setup.html") or path == "/api/setup" \
            or path.startswith("/api/setup/"):
        if setup_guard.unauthenticated_allowed():
            return False
        if (path == "/api/setup/finish" and request.method == "POST"
                and setup_guard.finish_token_ok(
                    request.cookies.get(setup_guard.FINISH_COOKIE, ""))):
            return False
        if auth_guard.env_disabled():
            return False        # SIMPLE_AUTH_DISABLED=1 是显式自救，不在这里再拦
        # 已设密码但鉴权开关关着时也要凭据：否则「关掉鉴权」等于把改密码的
        # 门敞给局域网（全站本来就开着，唯独接管管理员这一步不该白送）。
        return auth_guard.enabled() or setup_guard.has_password()
    return auth_guard.enabled()


def _unauthorized(request: Request) -> Any:
    """401 必须带 WWW-Authenticate，否则浏览器不弹框、只看到一串 JSON。"""
    headers = {"WWW-Authenticate": auth_guard.REALM}
    if _wants_html(request):
        return HTMLResponse(_AUTH_HTML, status_code=401, headers=headers)
    return JSONResponse({"detail": "需要登录：这台机器开启了访问鉴权"},
                        status_code=401, headers=headers)


def _throttled(request: Request) -> JSONResponse:
    """暴力猜密码超限：429 + 重试等待。锁的是「来源」，不锁服务。"""
    retry = max(1, int(auth_guard.LOCK_SECONDS))
    return JSONResponse(
        {"detail": "鉴权失败次数过多，已暂时锁定，请稍后再试"
                   "（或重启服务 / 换网络后自动解除）"},
        status_code=429, headers={"Retry-After": str(retry)})


def _setup_required(request: Request) -> Any:
    """远程第一次进入：还没完成设置。

    页面请求 302 到 `/setup`（用户看到的是向导，不是 428 的 JSON）；接口回 428 并
    带上 `setup_url`，前端据此提示「先去完成首次设置」。用 428 而不是 403：这不是
    「你没权限」，而是「这台部署还缺一件必须先做的事」。
    """
    if _wants_html(request):
        return RedirectResponse(url="/setup", status_code=302)
    return JSONResponse(
        {"detail": "这台部署还没完成首次设置：先选数据目录（管理员密码可跳过后再设）",
         "setup_url": "/setup"},
        status_code=428)


def _setup_exempt(request: Request) -> bool:
    """首次设置阶段这些地址不能被自己这道闸拦住，否则是死锁：

    - `/setup` 页面本身与 `/api/setup*` 接口（否则「送去向导」等于送去 428）；
    - `/static/` 下的静态资源：向导要用的样式与公共脚本都在这里，拦了向导会裸奔。
      静态资源是随代码发布的文件，不含任何用户数据（用户素材在 `/assets/`，照拦）。
    """
    path = request.url.path
    return (path in ("/setup", "/setup.html")
            or path.startswith("/api/setup") or path.startswith("/static/"))


def _setup_gate(request: Request) -> bool:
    """这一条请求要不要先去完成首次设置。

    顺序是 **Host → Origin → 首次设置 → 鉴权**，不是排在鉴权后面：全新镜像/容器
    里一个凭据都还没有，先弹登录框等于让人对着一扇没有钥匙的门——真正该看到的是
    向导（密码那一步可以跳过，见 `app/routes_setup.py`）。设置完成后
    `setup_guard.required()` 恒 False，这条分支再也不会命中，鉴权恢复常态。
    整套闸默认关闭，只有部署方在 `.env` 里写 `SIMPLE_SETUP_WIZARD=1` 才会出现。
    """
    return bool(setup_guard.required(request)) and not _setup_exempt(request)


_NOT_FOUND_HTML = (
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">'
    '<title>页面不存在 · 听音</title></head>'
    '<body style="margin:0;display:flex;align-items:center;justify-content:center;'
    'min-height:100vh;font:15px/1.8 system-ui,-apple-system,Segoe UI,Microsoft YaHei,sans-serif;'
    'background:#111;color:#eee">'
    '<div style="max-width:520px;padding:28px;border:1px solid #333;border-radius:14px">'
    '<b style="font-size:17px">这个页面不存在</b>'
    '<p style="color:#aaa;margin:10px 0 0">地址 <code>{path}</code> 没有对应的页面，'
    '可能是链接过期或打错了。</p>'
    '<p style="margin:16px 0 0"><a href="/" style="color:#7cc4ff">回首页</a>'
    '　<a href="/canvases" style="color:#7cc4ff">画布管理</a>'
    '　<a href="/h3" style="color:#7cc4ff">分镜台</a></p>'
    '</div></body></html>'
)


@app.exception_handler(StarletteHTTPException)
async def _http_error(request: Request, exc: StarletteHTTPException):
    """未知路径别回裸 ``{"detail": "Not Found"}``：浏览器给友好页，
    接口给中文 detail（形状仍是统一的 ``{"detail": ...}``）。
    业务自己抛的 HTTPException 原样透传，只翻译路由没命中的那两种。"""
    detail = exc.detail
    if exc.status_code in (404, 405) and detail in ("Not Found",
                                                    "Method Not Allowed"):
        if _wants_html(request):
            return HTMLResponse(
                _NOT_FOUND_HTML.format(
                    path=_html_escape.escape(request.url.path)),
                status_code=exc.status_code, headers=exc.headers or {})
        detail = ("接口不存在：检查地址是否写对" if request.url.path.startswith("/api/")
                  else "页面不存在：检查地址是否写对")
        if exc.status_code == 405:
            detail = "这个地址不支持该请求方法"
    return JSONResponse({"detail": detail}, status_code=exc.status_code,
                        headers=exc.headers or {})


@app.middleware("http")
async def _guard_and_security_headers(request: Request, call_next):
    blocked = False
    # 设置里明确选了非回环监听时，保存那一步已经强制要求先开鉴权；这里随之放行
    # Host 白名单，否则「改成 0.0.0.0」会让局域网请求全被 421 挡回去。
    if not (config.ALLOW_REMOTE or net_config.external_listen()):
        name = _host_name(request.headers.get("host", ""))
        blocked = bool(name) and name not in config.LOOPBACK_HOSTS
    if blocked:
        detail = {"detail": "只接受本机回环地址访问。要在局域网提供服务：先打开"
                            "「设置 → 常规 → 访问鉴权」，再把「服务监听」改成"
                            " 0.0.0.0（或设 SIMPLE_ALLOW_REMOTE=1）"}
        response = (HTMLResponse(_HOST_HTML, status_code=421) if _wants_html(request)
                    else JSONResponse(status_code=421, content=detail))
    elif request.url.path not in _AUTH_SKIP_PATHS and not _origin_allowed(request):
        # 跨站写闸排在鉴权前面：它防的是「浏览器替别的网站干活」，与登录无关；
        # /api/mcp 不在此列——外部客户端可能带非本机 Origin，且自有令牌兜底。
        response = JSONResponse(
            status_code=403,
            content={"detail": "跨站请求已拒绝：Origin 与本服务不符。"
                               "请从本机页面发起操作"},
        )
    elif _setup_gate(request):
        # 排在鉴权之前（细则见 `_setup_gate`）：这台部署还没设置过，先给向导。
        response = _setup_required(request)
    elif _auth_needed(request):
        # 顺序是「先校验、后看锁」：凭据对 → 放行并清掉失败记录（有效凭据永远
        # 进得来，防爆破不做成 DoS 放大器）；凭据错 → 记一次失败，锁定期内 429。
        if auth_guard.check_any(request.headers.get("authorization", ""),
                                request.headers.get("x-api-key", "")):
            auth_guard.throttle_success(request)
            response = await call_next(request)
        elif auth_guard.throttle_fail(request) or auth_guard.throttle_locked(request):
            response = _throttled(request)
        else:
            response = _unauthorized(request)
    else:
        response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    return response


@app.get("/api/edition")
async def edition_info():
    """前端据此显示/隐藏生成入口（SIMPLE_GENERATION_ENABLED=0 可关掉）。

    ``features`` 是**逐项能力**：开源包里没有的那几项（目前只有豆包）在这里报
    ``available=false``，并带上「怎么拿」——界面把入口画成说明卡，而不是把入口
    整个藏掉（用户得知道有这回事）。判据是模块在不在，见 `app/edition.py`。
    视频生成预览不在这张表里：它开源版默认就有，列进来会让界面说谎。
    """
    return {"edition": config.EDITION, "generation": config.GENERATION_ENABLED,
            "version": APP_VERSION,
            # 整个包是哪一种（内部版 / 开源版）：页面徽标、设置 → 关于、前端判断都读这里，
            # 前端不按自己的构建名猜。`edition` 那格是历史字段（两棵树都是 simple），
            # 认版本类型只认 `pack`。
            "pack": edition.mark(),
            "features": edition.features(),
            # 静态资源的统一版本戳（HTML 里的 ?v= 就是它）：前端自检、排错时对一下
            "asset_version": asset_version.stamp()}


# ------------------------------- 页面 -------------------------------

@app.get("/")
@app.get("/home")
async def index():
    """主页：把画布与灵感市集收在一屏（继续创作 + 画布 × 灵感 + 来源）。

    以前 `/` 直接 302 到画布管理，落地即「一屏卡片」；现在先进主页，
    画布管理仍是独立页面（`/canvas-list.html`），侧栏「全部画布」照旧。
    """
    return _html("home.html")


def _html(name: str, inject_globals: bool = True) -> HTMLResponse:
    """入口页统一出口：版本戳在这里注入，源码里不写死 ?v=（app/asset_version.py）。

    静态资源是一年 immutable，页面是 no-cache，所以「新 HTML 配旧 JS」只可能发生在
    版本号写死在源码里的时候。把注入收到一个函数里，全部页面必然同戳。

    版本类型（内部版 / 开源版）也在这一处填：页面文件两棵树共用，徽标与 `<html>`
    属性不能写进 HTML，否则要先手改 19 个文件、再在剔除产物里分叉
    （`app/edition_mark.py`）。
    """
    page = config.STATIC_DIR / name
    if not page.is_file():
        raise HTTPException(status_code=500, detail=f"缺少 static/{name}")
    return HTMLResponse(edition_mark.decorate(
        asset_version.render(page, inject_globals=inject_globals), edition.mark()))


# 上次打开的画布记在 cookie 里（打开 /h3/<id> 时写）：/h3 无 id 时服务端
# 直接 302 过去，不必先把整页（272 个请求）加载一遍、再由前端跳一次重载。
# 前端 localStorage 的 h3.lastCanvas 仍在，口径一致（上次那台优先）。
H3_LAST_COOKIE = "h3_last_canvas"


@app.get("/h3")
@app.get("/h3/")
@app.get("/h3/{canvas_id}")
def h3_console(request: Request, canvas_id: str = ""):
    """分镜台：一台画布一个 URL，前端按路径里的 id 载入。

    无 id（或旧式 ?id=）在服务端就 302 到具体画布：cookie 记的上次那台
    → 最近更新的一台 → 一台都没有就新建（与原前端逻辑一致），其余
    query（project / model 深链）原样透传。同步 def：要读画布索引（R7）。
    """
    params = [(k, v) for k, v in parse_qsl(request.url.query,
                                           keep_blank_values=True)
              if k != "id"]
    query = ("?" + urlencode(params)) if params else ""
    if canvas_id:
        response = _html("h3.html")
        if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", canvas_id):
            response.set_cookie(H3_LAST_COOKIE, canvas_id, path="/",
                                max_age=365 * 24 * 3600, httponly=True,
                                samesite="lax")
        return response
    wanted = str(request.query_params.get("id") or "").strip()
    if wanted:
        return RedirectResponse(url=f"/h3/{quote(wanted, safe='')}{query}",
                                status_code=302)
    rows = canvas_store.list_canvases("h3")
    remembered = str(request.cookies.get(H3_LAST_COOKIE) or "")
    pick = next((r for r in rows if str(r.get("id")) == remembered), None)
    if pick is None and rows:
        pick = max(rows, key=lambda r: int(r.get("updated_at")
                                           or r.get("created_at") or 0))
    if pick is None:
        pick = canvas_store.new_canvas(
            title="画布", icon="clapperboard", kind="h3",
            project=str(request.query_params.get("project") or ""))
    return RedirectResponse(url=f"/h3/{quote(str(pick['id']), safe='')}{query}",
                            status_code=302)


@app.get("/canvas-list.html")
@app.get("/canvases")
async def canvas_page():
    return _html("canvas-list.html")


@app.get("/asset-manager.html")
@app.get("/assets-library")
async def asset_page():
    """资产库：只收手动保存的素材（画布右键「保存到我的资产」或页面里的上传）。"""
    return _html("asset-manager.html")


@app.get("/workflow-hub.html")
@app.get("/workflow-hub")
@app.get("/models")
async def workflow_hub_page():
    """老「模型接入」页已并入「模型接入与互通」。

    老书签不能 404：302 到合并页的「已接入的模型」段落。页面文件已删除，
    导入/导出/模型管理只有一份实现，免得两页各自长一半功能。
    """
    return RedirectResponse(url="/workflow-exchange#models", status_code=302)


@app.get("/setup")
@app.get("/setup.html")
async def setup_page():
    """首次设置向导：选数据目录 + 设管理员密码。

    只在「远程且还没设置过」时才会被送到这里（`app/setup_guard.py`）；本机用户
    直接进主页。这个地址随时可以手动打开——设置完成后页面自己显示「已完成」。

    不挂全局挂件（AI 助手 / 消息铃铛）：这一步的远程接口还没放行，挂了只会在控制台
    打一串 428（`asset_version.render(inject_globals=False)`）。
    """
    return _html("setup.html", inject_globals=False)


@app.get("/settings.html")
@app.get("/settings")
async def settings_page():
    """设置落地页（2026-11-15 末次调整：设置改成全局弹窗，AGENTS 9.3）。

    设置本身不再是「一页」：`static/js/settings-modal.js` 在每个页面都能调出来
    （顶栏按钮 / 侧栏「设置」项 / Ctrl+,），左栏分类、右栏内容，其中模型接入 /
    执行端 / 插件 / 工作流互通用 iframe 载入各自原页面（?embed=1）。

    这个路由只剩「落地」一件事：书签、深链 `/settings?tab=mcp`、刷新都落在这里，
    页面自动把弹窗打开。老书签不会 404，也不会看到两套并存的设置界面。
    """
    return _html("settings.html")


@app.get("/plugins.html")
@app.get("/plugins")
async def plugins_page():
    """渠道插件管理：导入 zip、插件设置、连接检查、启停与卸载。"""
    return _html("plugins.html")


@app.get("/workflow-exchange.html")
@app.get("/workflow-exchange")
async def workflow_exchange_page():
    """工作流互通中心：ComfyUI ⇄ 画布，引导 / 专家两种模式（AGENTS 15.4）。"""
    return _html("workflow-exchange.html")


@app.get("/param-panel.html")
@app.get("/param-panel")
async def param_panel_page():
    """参数面板设计器：把工作流的每个输入分成开放 / 固定 / 不暴露，并预览简化面板。"""
    return _html("param-panel.html")


@app.get("/model-app.html")
@app.get("/model-app")
async def model_app_page():
    """模型应用：按契约渲染表单 + 效果示例 + 立即运行（第 5.1 节的「用」侧）。"""
    return _html("model-app.html")


@app.get("/apps.html")
@app.get("/apps")
async def apps_page():
    """AI 应用库：用户导入的工作流按分类成应用，可调试 / 配封面 / 转内置。"""
    return _html("apps.html")


@app.get("/channels.html")
@app.get("/channels")
async def channels_page():
    """渠道：一个渠道 = 多台 ComfyUI 节点；设一次全局默认，应用即可免配。"""
    return _html("channels.html")


@app.get("/doubao.html")
@app.get("/doubao")
async def doubao_page():
    """豆包账号：一个账号一个浏览器用户目录，登录 / 启停在这里管（AGENTS 13.8）。

    这一页只做实例管理，不做生成配置 —— 生成走统一任务通道，
    模型和参数在画布上选，不在这个页面上再摆一份。

    开源包里没有豆包后端那一套，但**前端页随开源版一起发**（2026-12-13 用户拍板）：
    两棵树都渲染 doubao.html —— 用户得看见这一项长什么样，页面顶部按版本判据
    （/api/edition 的 features.doubao.available）显示「仅内部版」横幅并禁用操作。
    后端 API 在开源树里整个不存在（404），功能真开不出来，改配置也开不出来。
    不是 404，也不是一个点了没反应的灰壳。
    """
    return _html("doubao.html")


@app.get("/internal.html")
@app.get("/internal")
async def internal_page():
    """内部版功能说明页：`?f=doubao|preview` 指定是哪一项，缺省内的话按豆包算。"""
    return _html("internal.html")


@app.get("/comfy-simple.html")
@app.get("/comfy-simple")
async def comfy_simple_page():
    """ComfyUI 简洁模式：一页四段汇总，不新增配置存储（AGENTS 9.4）。

    地址 / 节点读 `/api/exec-channels`，工作流读 `/api/gen/workflows/imported`，
    显存读 `/api/comfy/memory`；高级项折进 details，链接回各原页面。
    设置弹窗的第八类用 iframe `?embed=1` 载入本页，功能仍是「一份实现」。
    """
    return _html("comfy-simple.html")


@app.get("/xiangongyun.html")
@app.get("/xiangongyun")
async def xiangongyun_page():
    """仙宫云 GPU：一键抢卡/销毁/排期整页（AGENTS 13.10），设置弹窗 iframe 载入同一份。"""
    return _html("xiangongyun.html")


@app.get("/studio.html")
@app.get("/studio")
async def studio_page():
    """AI 创作台：标准化流水线整页（docs/STUDIO.md），设置弹窗 iframe 载入 Skills 段。"""
    return _html("studio.html")


@app.get("/model-providers.html")
@app.get("/model-providers")
async def model_providers_page():
    """模型接入：连接 / 模型 / 协议 v2 三张表的界面（AGENTS 13.4 的后端在这里有入口）。

    与「渠道」页不是同一套登记：渠道页的外部 API 服务商还是老 `external_models.json`，
    这个页面读写的是 `data/providers.json`。两套并行跑，页面上的「导入旧配置」
    负责把老的搬过来，不删旧文件。
    """
    return _html("model-providers.html")


@app.get("/pipelines.html")
@app.get("/pipelines")
async def pipelines_page():
    """AI 流程：步骤 / 技能 / 厂商三张可换的旋钮。

    后端在 `app/agent_pipelines.py`（校验、解析、给模型的上下文），本页只做编辑。
    设置弹窗用 iframe `?embed=1` 载入，仍是「设置只有一份实现」（AGENTS 9.3）。
    """
    return _html("pipelines.html")


@app.get("/tasks.html")
@app.get("/tasks")
async def tasks_page():
    """任务中心：本机 ComfyUI / 外部 API / 云端共用的一本任务账。

    每条记录带出入参、审计报文与状态流水 —— 排错和看进度都在这一屏，
    不用再去三个页面拼「到底哪一步慢、对方到底回了什么」。
    """
    return _html("tasks.html")


@app.get("/messages.html")
@app.get("/messages")
async def messages_page():
    """系统通知：只放系统公告（停机/更新/配额），已读状态全站共用。

    任务跑完的结果不在这里 —— 画布右侧「活动栏」和 /tasks 任务账本各一处。
    """
    return _html("messages.html")


@app.get("/plugin-roots.html")
@app.get("/plugin-roots")
async def plugin_roots_page():
    """高级：按插件逐台调执行池（并发 / 线程 / 调度 / 四档超时）。

    日常配置请走「渠道」页；这里是给需要精细调参的人留的旧入口（AGENTS 13.1）。
    """
    return _html("plugin-roots.html")


# 页面走 StaticFiles 时不会经过版本注入，里面的 js/css 引用就是裸的；这条把它们
# 也收回出口，免得「直接打开 /static/xxx.html」拿到另一套版本（AGENTS 8.1）。
# 必须注册在 mount 之前，否则被 StaticFiles 抢先。
@app.get("/static/{name}.html")
async def static_page(name: str):
    return _html(name + ".html")


app.mount("/static", StaticFiles(directory=str(config.STATIC_DIR)), name="static")

# 各域路由：画布 / 媒体 / 导入任务 / 资产库 / 生成通道
app.include_router(routes_canvas.router)
app.include_router(media_routes.router)
app.include_router(routes_imports.router)
app.include_router(routes_exports.router)       # 导出：提交任务 / 查进度 / 下载产物 / 取消
app.include_router(routes_jobs.router)          # 长任务：活动 / 状态 / 取消（进度卡只认这一套）
app.include_router(routes_assets.router)
app.include_router(routes_gen.router)
app.include_router(routes_import_simple.router)  # 极简导入：选类型 + 拖文件，参数按类型自动配好
app.include_router(workflow_registry.router)
app.include_router(apps.router)
app.include_router(tool_links.router)          # 画布工具联动：入口 → 应用 / 工作流的配置
app.include_router(tool_links_custom.router)   # 画布工具：自定义槽位 + 每条工具钉执行渠道
app.include_router(tool_links_health.router)   # 画布工具：按渠道体检（远程 GPU 认不认这条应用）
app.include_router(routes_plugins.router)
app.include_router(routes_plugin_host.router)
app.include_router(routes_plugin_roots.router)  # 插件管理：执行端 / 并发 / 调度
app.include_router(routes_app_exec.router)      # 应用管理：选渠道 / 兼容逐台勾选
app.include_router(routes_channels.router)     # 渠道：多节点 + 全局默认
app.include_router(routes_xiangongyun.router)
app.include_router(routes_studio_projects.router)  # AI 创作台  # 仙宫云 GPU：抢卡/销毁/排期
if routes_doubao is not None:
    app.include_router(routes_doubao.router)   # 豆包渠道：本机浏览器（CDP）连接与状态
if routes_webchat is not None:
    app.include_router(routes_webchat.router)  # 网页版助手：DeepSeek 等账号与登录态
app.include_router(routes_edition.router)      # 版本能力：开源包里哪几项要内部版
app.include_router(routes_taskcenter.router)   # 任务中心：所有渠道共用的任务账
app.include_router(routes_studio.router)
app.include_router(routes_node_pack.router)     # 节点类型包：上传/卸载自己的节点类型
app.include_router(routes_canvas_tools.router)  # 画布工具包：本地 ffmpeg 合成工具（不依赖 ComfyUI）
app.include_router(routes_reveal.router)  # 画布素材「打开文件夹」：调起本机文件管理器定位文件
app.include_router(routes_lora.router)    # LoRA 清单：目录配置 + 可选项（画布节点 / 应用页共用）
app.include_router(routes_pipeline_runs.router)  # 流水线执行：整跑 / 跑一段 / 只跑一步 + 确认点
app.include_router(routes_longform.router)  # 长视频编排：整曲音频自动分段 → 锚点衔接 → 合并成片

# 上次进程还在跑的流水线，开机先收尾成「中断」——
# 不收的话它们会永远显示 running，而实际上没有任何线程在动。
pipeline_runners.install()      # 挂上能跑的执行器（当前：文本类）
try:
    pipeline_runs.recover_interrupted()
except Exception:            # noqa: BLE001
    pass                     # 收尾失败不该挡住服务启动


# ------------------------------- 节点剪贴板 -------------------------------
# localStorage 只在同源 + 同 profile 的窗口间共享；落一份服务端副本，
# 前端复制时双写、粘贴时按 at 取新的那份。

@app.get("/api/clipboard")
def get_clipboard():
    return {"clipboard": clipboard_store.read_clipboard()}


@app.put("/api/clipboard")
def put_clipboard(payload: dict = Body(default={})):
    try:
        return {"clipboard": clipboard_store.write_clipboard(payload)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# --------------------------- 本版本不提供的接口 ---------------------------
# 画布前端（与完整版同源的补丁层）会调这些接口；给明确的 501 + 中文原因，
# 比 404 更好排查。生成链路（任务 / 工作流 / 节点选项 / 快照）已实现，见 routes_gen.py。

_NOT_IN_SIMPLE = "本版本只含画布、画布管理、手动资产库与生成通道，不含%s"


# 提示词联动（节点提示词框的扩写 / H3 适配 / 翻译 / 润色）走已配置的 AI 助手。
# 放在占位接口之前注册，POST /api/prompt-tasks 才会命中真实现。
app.include_router(routes_prompt_ai.router)
app.include_router(routes_prompt_skills.router)  # 提示词技能：SKILL.md 导入 / 安装内置
app.include_router(routes_skill_packs.router)   # 技能包：装 / 卸 / 列文件 / 分页读原文
app.include_router(routes_h3_lint.router)


@app.get("/api/prompt-tasks/{task_id}")
async def prompt_task(task_id: str):
    raise HTTPException(status_code=404, detail="任务不存在（提示词改写是一次性请求，不存任务）")


@app.get("/api/providers")
async def providers():
    """画布基线的旧契约：保留空清单，不动它；提示词联动从 /api/agents 读模型。"""
    return {"providers": []}


# AI 助手侧栏（canvas-agent.js）：配置 / 绑定 / 会话 / 对话。
# provider 适配层在 app/agent_providers/，落盘在 app/agent_store.py。
# 流程配置必须注册在 routes_agent 之前：那边有 PUT /api/agents/{agent_id}，
# FastAPI 按声明顺序匹配，反了的话 /api/agents/pipelines 会被当成一个 agent id，
# 直接 404「找不到助手 pipelines」——配置页看起来能打开，存的时候全是 404。
app.include_router(routes_agent_pipelines.router)  # AI 流程配置：步骤 / 技能 / 厂商可换
app.include_router(routes_agent.router)

# 厂商 / 模型目录 / 协议预览：三张表 + 协议 v2 + 策略表。
# 门面在 app/routes_provider.py，落盘在 app/provider_store.py。
app.include_router(routes_provider.router)

# 「新建连接」向导：草稿态验证 + 一次落盘（AGENTS 13.5）。
# 单独一条前缀是必要的：挂在 /api/model-providers/wizard/* 会被
# POST /api/model-providers/{provider_id}/test 抢先匹配成 provider_id="wizard"。
app.include_router(routes_provider_wizard.router)

# MCP 服务端：开关打开后本项目就是一台 MCP 服务器，外面的 AI 连 /api/mcp 操作画布。
# 门面在 app/routes_mcp.py，开关与 JSON-RPC 在 app/mcp_server.py，工具表复用
# scripts/listening_bridge.py（stdio 模式也用它，不复制第二份）。
app.include_router(routes_mcp.router)

# 访问鉴权：设置 → 常规里的一个开关（默认关闭）。真正拦请求的是上面那个中间件，
# 这里只提供「读状态 / 改用户名密码」两个接口；存储与校验在 app/auth_guard.py。
app.include_router(routes_auth.router)

# 服务监听：设置 → 常规里改监听地址与端口（重启生效）。存储与校验在 app/net_config.py；
# 真正让新地址生效的是 serve.py 启动时读它，以及桌面壳 backend.rs 的 pick_port。
app.include_router(routes_net.router)

# 画布实时桥：外部 AI 通过 SSE 推 tool_call 给「用户正开着的那一屏画布」执行，
# 补的是 REST 工具看不见的活状态（未保存改动 / 选区 / 点生成）。
# 会话与分派在 app/live_bridge.py，工具表在 app/live_spec.py，页面侧在
# static/js/canvas-live-bridge.js。
app.include_router(routes_live.router)

# 运维小接口：版本更新检查（只查不装）、ComfyUI 显存释放。
app.include_router(routes_update.router)
app.include_router(routes_messages.router)   # 系统通知：公告只读物化 + 已读状态

# 数据根：当前在哪、复制到新目录（桌面版「设置 → 更改数据目录」用）。
app.include_router(routes_home.router)

# 首次设置：远程第一次进入先选数据目录 + 设管理员密码（`/setup` 页面的三个接口）。
app.include_router(routes_setup.router)

# 模型资源：扫本机已装模型 + 模糊匹配复用 + HF 镜像下载（进度可轮询）


# ------------------------------- 体检 -------------------------------

@app.get("/api/env/check")
def env_check(deep: bool = True):
    """环境自检：依赖、数据根、生成开关、ComfyUI 连通性、工作流缺哪些节点。

    与 `python run.py --check`、冻结版 `--check` 同一份实现（app/depcheck.py）：
    桌面壳首启引导、排错页、远程诊断都读这里，判定口径只有一处。
    deep=false 跳过 /object_info 与节点核对，用于前端轻量轮询。
    """
    return depcheck.run(deep=deep, include_port=False)


# ------------------------------- 状态 -------------------------------

_MEDIA_COUNT = {"at": 0.0, "value": 0}
_MEDIA_COUNT_TTL = 10.0


def _media_count() -> int:
    """素材文件数。数盘要 rglob 整个 assets/（本机 6000+ 文件），而状态接口每开一页
    都要问一次，缓存 10 秒；它只是「大概有多少」，不是对账口径。"""
    now = time.monotonic()
    if now - _MEDIA_COUNT["at"] < _MEDIA_COUNT_TTL:
        return int(_MEDIA_COUNT["value"])
    value = int(transfer.count_media_files())
    _MEDIA_COUNT.update(at=now, value=value)
    return value


@app.get("/api/status")
def status():
    # 前端据此判断后端是否已带项目包 / 单画布包能力：旧进程会忽略 project / canvas_ids
    # 参数，把「导出本项目 / 这台画布」悄悄变成全量导出，必须在 UI 上先拦住
    #
    # 同步 def：这里要读盘（画布索引、素材计数、SQLite），R7 不许放在 async def 里。
    return {
        "version": APP_VERSION,
        "asset_version": asset_version.stamp(),
        # 作者：设置 → 关于 展示用。联系渠道（抖音）与微信号是唯二联系方式；
        # demo_url 已随体验站下线置空（前端空值不画），字段保留防旧前端 KeyError。
        "author": APP_AUTHOR,
        "author_douyin": APP_AUTHOR_DOUYIN,
        "demo_url": APP_DEMO_URL,
        # 开源仓库地址：设置 → 关于「开源仓库」链接的落点
        "repo_url": APP_REPO_URL,
        # 赞赏码文件名与同块文案/微信号：前端拼 /static/images/<名>；
        # 空值时关于页不画对应部分
        "reward_qr": APP_REWARD_QR,
        "reward_note": APP_REWARD_NOTE,
        "reward_wechat": APP_REWARD_WECHAT,
        "edition": config.EDITION,
        # 版本类型（内部版 / 开源版）：设置 → 关于那一行与画布顶栏徽标读它，
        # 判据是模块在不在（app/edition.py），不读任何配置。
        "pack": edition.mark(),
        "features": ["project-transfer", "canvas-transfer", "export-jobs",
                     "workflow-registry",
                     "workflow-promote", "external-models", "channel-plugins",
                     "plugin-v2", "app-studio", "plugin-roots", "exec-pool",
                     "app-exec", "channels", "model-providers", "provider-gen",
                     "comfy-simple", "import-simple", "doubao", "mcp-tools", "mcp-server",
                     "agent-pipelines", "xiangongyun-gpu", "ai-studio"],
        "generation": config.GENERATION_ENABLED,
        # 实际监听端口（设置里改过就是新值，不是环境变量那份）
        "port": net_config.running()[1],
        "canvas_count": len(canvas_store.list_canvases()),
        # 读不出 JSON 的画布文件：列表里看不到它们，但文件还在盘上，别让它们静默消失
        "corrupt_canvases": canvas_store.corrupt_canvases(),
        "asset_count": _media_count(),
        "library_count": assets.count_assets(),
        "data_dir": str(config.DATA_DIR),
        "asset_dir": str(config.ASSET_DIR),
        # 数据根的上一级：data/assets/logs 都在它下面。设置页「数据目录」显示的
        # 是这一级（整个家），改成新路径也是改它 —— 只改 data/ 会导致素材留在原地。
        "home_dir": str(config.HOME_ROOT),
        # 这一级是哪儿来的：env / dotenv / pointer / default（见 app/config.py）。
        # 前两档界面上改不动（那就是「部署时的决定」），设置页据此把按钮切成只读。
        "home_source": config.HOME_SOURCE,
        # 桌面壳启动后端时注入的标记：网页版没有它，「改数据目录」按钮只在桌面版出现。
        "is_desktop": os.environ.get("LIBTVS_DESKTOP") == "1",
        "degraded": diag.recent(10),
        # 在途任务与执行池占用：本地不排队，排队位置在 ComfyUI 自己的队列里
        # （任务进度里的 queue_position），这里只报「手上还有几条没落地」。
        "gen_queue": tasks.queue_stats(),
    }
