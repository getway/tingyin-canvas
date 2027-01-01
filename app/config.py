# -*- coding: utf-8 -*-
"""听音 配置：路径、端口、媒体类型、ComfyUI / 外部厂商。

范围：画布 + 画布管理 + 手动维护的资产库 + 统一生成通道（本地 ComfyUI 与
「模型接入」登记的厂商）。资产库仍然只有一张本地 SQLite 索引，只有用户显式
「保存到我的资产」时才写一行；生成产物**不会**自动入库，见 AGENTS 第 5 节。

所有配置都有默认值，可用 .env 或环境变量覆盖（前缀统一 SIMPLE_）：

  SIMPLE_HOME=<目录>            数据根：data/assets/logs 都在它下面（建议放仓库外）
  SIMPLE_PORT=3200
  SIMPLE_HOST=127.0.0.1
  SIMPLE_COMFY_URL=http://127.0.0.1:8188
  SIMPLE_LEGACY_ASSET_ROOTS=<路径>  只读历史素材根，多个用系统路径分隔符
  SIMPLE_COMFY_INPUT_DIR / _OUTPUT_DIR / SIMPLE_COMFY_ROOT   离线读盘目录
  SIMPLE_DB_PATH=<文件>         资产库索引（默认 data/library.db）

路径分隔符不写死 `;`：Windows 是 `;`，Linux/macOS 是 `:`，两种写法都接受
（见 ``app/sysenv.split_paths``）。
"""
from __future__ import annotations

import os
import re
from pathlib import Path

from . import home_pointer, sysenv, workflow_seed

ROOT = Path(__file__).resolve().parent.parent
STATIC_DIR = ROOT / "static"

# 启动时就已存在的键 = 系统 / 命令行真给的，任何 .env 都不许碰。必须在第一次
# 加载之前拍快照：.env 一旦写进 os.environ，就分不出「用户真设了」和「文件里
# 写着」了 —— 这两者结论不同（真变量钉死数据目录，见 app/setup_guard.py）。
_REAL_ENV_KEYS = frozenset(os.environ)


def _load_dotenv(env_file: Path, override: bool = False,
                 protect: tuple[str, ...] = ()) -> None:
    """把一份 .env 灌进 os.environ。

    同一台机器上可能有两份 .env（项目根一份、数据根一份），语义是**数据根优先**：

    - 第一遍读项目根：``override=False`` —— 已经有值的不覆盖，真实环境变量最硬；
    - 第二遍读数据根：``override=True`` —— 覆盖前一份 .env 读进来的同名键，但
      ``_REAL_ENV_KEYS`` 里的（真环境变量）和 ``protect`` 里的永不被覆盖。

    为什么是这个顺序：交付给别人的机器上，项目目录随镜像被整个替换，用户改在
    那里等于白改；数据根在云存储上、跟着账号走，那份才是「用户自己的配置」。
    """
    if not env_file.is_file():
        return
    try:
        text = env_file.read_text(encoding="utf-8-sig")
    except OSError:
        return
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if not key or key in _REAL_ENV_KEYS or key in protect:
            continue
        if not override and key in os.environ:
            continue
        os.environ[key] = value


# 真实环境变量必须在 `_load_dotenv` **之前**记下来：`.env` 一旦把 SIMPLE_HOME
# 写进 os.environ，「用户真的设了变量」和「.env 里写着」就分不出来，而这两者对
# 「界面上还能不能改数据目录」的结论不同（钉死的不能改，见 app/setup_guard.py）。
_HOME_REAL = (os.environ.get("SIMPLE_HOME") or "").strip()

# 必须在下面所有路径常量**之前**加载：.env 里写的就是 SIMPLE_* 路径，
# 晚于读取就等于没配。
_load_dotenv(ROOT / ".env")


def env(name: str, default: str = "") -> str:
    """读 SIMPLE_<name>；空字符串按未设置处理。"""
    return (os.getenv(f"SIMPLE_{name}") or default).strip()


# ---------------------------------------------------------------------------
# 数据根与源码分离
# ---------------------------------------------------------------------------
# SIMPLE_HOME 是「一个变量搬走全部运行数据」的开关：
#   Windows:     setx SIMPLE_HOME "%LOCALAPPDATA%\tingyin-canvas"
#   macOS/Linux: export SIMPLE_HOME="$HOME/.local/share/tingyin-canvas"
# 未设置时保持老行为（仓库内 data/、assets/、logs/），保证 clone 即用。
#
# 四层来源，命中即停（`HOME_SOURCE` 记下命中的那一层，界面据此决定能不能改）：
#   env      真实环境变量（含桌面壳注入的 SIMPLE_HOME）—— 部署者的命令，最硬；
#   dotenv   仓库 `.env` 里写的 —— 也是明确配置，界面不推翻；
#   指针      `<配置目录>/data-dir.txt`（app/home_pointer.py）—— 用户在设置 / 首次
#            设置里点的那个目录，网页版与远程镜像只有这条路能改；
#   default  仓库内 —— clone 即用。
_HOME_ENV = env("HOME")
HOME_SOURCE = "default"
if _HOME_REAL:
    HOME_SOURCE = "env"
elif _HOME_ENV:
    HOME_SOURCE = "dotenv"
else:
    _HOME_POINTER = home_pointer.read()
    if _HOME_POINTER is not None:
        _HOME_ENV = str(_HOME_POINTER)
        HOME_SOURCE = "pointer"
HOME_ROOT = Path(_HOME_ENV).expanduser().resolve() if _HOME_ENV else ROOT

# 数据根的第二份 .env，**优先级高于项目根那份**（用户目录为准，项目里的当兜底）。
# 顺序上它只能后读：数据根自己是由 SIMPLE_HOME 算出来的，而 SIMPLE_HOME 只能来自
# 真环境变量、项目根 .env 或指针，先读它无从谈起。
#
# 这条在交付出去的机器上是必须的：项目目录跟着镜像走、升级时整目录替换，用户改在
# 那里等于白改；数据根在云存储上、跟着账号走，那份才留得住。
#   SIMPLE_HOME 本身被 protect 掉：它已经被用来算 HOME_ROOT 了，再改会让
#   os.environ 与 config.HOME_ROOT 说的是两个目录，后面所有路径都跟着歪。
_home_env = HOME_ROOT / ".env"
if _home_env != ROOT / ".env":
    _load_dotenv(_home_env, override=True, protect=("SIMPLE_HOME",))


def env_file() -> Path:
    """用户该改哪份 .env：数据根那份（不存在时给它的预期路径，便于报错里直说）。

    这份优先级最高（真环境变量除外），所以「照提示去改」改的就是真正生效的那份。
    """
    return _home_env


def pending_data_dir() -> Path:
    """**下一次启动**会用的数据目录——第一次设置里落盘要写到这儿，不是 `DATA_DIR`。

    为什么要单独一个函数：数据根是启动期常量，向导第一步刚写下指针，当前进程还
    在写旧目录（`POST /api/setup/home` 就是靠 `restart_needed` 说明这件事）。而
    账号（`auth.json`）和「已完成」（`setup.json`）是**下一次启动才读**的东西：
    若跟着 `DATA_DIR` 一起落在旧根，重启后新根是空的 —— 用户看到的是向导重来、
    刚设的密码不见了，而他明明「配过」。所以这两份按「指针生效后的根」落。

    三种情况不动，保持原样（写了指针也不该被推翻）：
    `SIMPLE_DATA_DIR` 显式钉死、`SIMPLE_HOME` 来自真实环境变量、`.env` 里写了。
    """
    if env("DATA_DIR"):
        return DATA_DIR
    if HOME_SOURCE in ("env", "dotenv"):
        return DATA_DIR
    target = home_pointer.read()
    return (target / "data") if target is not None else DATA_DIR


def pending_home_root() -> Path:
    """`pending_data_dir()` 对应的数据根（给人看 / 记进 setup.json 的那个路径）。"""
    data = pending_data_dir()
    return HOME_ROOT if data == DATA_DIR else data.parent


DATA_DIR = Path(env("DATA_DIR") or (HOME_ROOT / "data"))
CANVAS_DIR = Path(env("CANVAS_DIR") or (DATA_DIR / "canvases"))
BACKUP_DIR = CANVAS_DIR / "_backups"
VERSION_DIR = CANVAS_DIR / "_versions"
IMPORT_DIR = DATA_DIR / "imports"
IMPORT_UPLOAD_DIR = IMPORT_DIR / "_uploads"
# 导出的 .zip 产物：打完不能直接塞给浏览器（浏览器拿不到打包进度），
# 先落这里再由 /api/exports/{id}/download 发出去；一天前的由 exports.init() 清掉。
EXPORT_DIR = DATA_DIR / "exports"
# 画布包上传上限：实测有 639 条目 / 6.94GB 的包，但「不设上限」等于谁都能把盘写满。
# 默认 8GB，SIMPLE_IMPORT_MAX_MB 可调；设 0 = 不限制（自己承担磁盘风险）。
IMPORT_MAX_BYTES = int(env("IMPORT_MAX_MB", "8192") or 8192) * 1024 * 1024
# 生成任务与跑片快照：任务文件要能重启后收尾，快照是「吃进 ComfyUI 的那一份」
TASK_DIR = DATA_DIR / "tasks"
SNAPSHOT_DIR = Path(env("SNAPSHOT_DIR") or (DATA_DIR / "snapshots"))
# 工作流模板与契约（随仓库分发：workflows/canvas/*.json + *.config.json）
# 打包后 ROOT 是安装目录里的 _internal，用户导入的模板写在那儿会被覆盖安装清掉，
# 所以冻结版改落到数据根；内置部分由 workflow_seed 从包内逐文件补齐。
WORKFLOW_DIR = Path(env("WORKFLOW_DIR")
                    or workflow_seed.resolve(ROOT, HOME_ROOT, workflow_seed.frozen()))
ASSET_DIR = Path(env("ASSET_DIR") or (HOME_ROOT / "assets"))
INPUT_DIR = ASSET_DIR / "input"
OUTPUT_DIR = ASSET_DIR / "output"
# 运行日志（后台启动器/重启脚本写这里；不属于源码）
LOG_DIR = Path(env("LOG_DIR") or (HOME_ROOT / "logs"))
# 预览图默认跟 data 走；迁库时用 SIMPLE_PREVIEW_DIR 指过去
PREVIEW_DIR = Path(env("PREVIEW_DIR") or (DATA_DIR / "previews"))
# 资产库索引（SQLite）：只是索引，文件仍是唯一真相；删库不会删文件
DB_PATH = Path(env("DB_PATH") or (DATA_DIR / "library.db"))
# 「保存到我的资产」时，库外文件复制到这里：ComfyUI 输出目录随时会被清理，
# 只存指针等于没存。放在 output/ 下面，才能按 /assets/output/... 正常访问。
LIBRARY_DIR = OUTPUT_DIR / "_library"
# 只读历史素材根：老画布引用的文件可能不在 assets/ 里（多个用平台路径分隔符）
LEGACY_ASSET_ROOTS = sysenv.split_paths(env("LEGACY_ASSET_ROOTS"))

PORT = int(env("PORT", "3200"))
HOST = env("HOST", "127.0.0.1")

# 默认只接受回环访问：请求的 Host 头必须是本机名，否则 421（防 DNS rebinding）。
# 真要给局域网/公网提供服务，先自己加鉴权，再设 SIMPLE_ALLOW_REMOTE=1 关掉这道闸。
ALLOW_REMOTE = env("ALLOW_REMOTE", "0").strip().lower() in {"1", "true", "yes", "on"}
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}

# 首次设置向导：**默认关**。关着时这台部署不主动拦任何人（clone 即用、零配置能进）；
# 打开后，未完成过设置的非回环访问先被送去 `/setup` 选数据目录（密码那步可跳过）。
# 主要给「远程镜像 / 容器」用：镜像里内置 SIMPLE_SETUP_WIZARD=1，别人开容器第一次
# 进来就知道该把数据放哪，不会把画布写在会被回收的可写层里。本机回环永不拦。
SETUP_WIZARD = env("SETUP_WIZARD", "0").strip().lower() in {"1", "true", "yes", "on"}

# 部署级强制鉴权（云端镜像 / 对外部署在 `.env` 写 1；默认 0，保持 clone 即用）：
# - 必须有管理员密码：没有密码时远程访问先被送去首次设置（不要求另开 SETUP_WIZARD）；
# - 首次设置的密码步骤不可跳过：POST /api/setup/account 拒绝 skip=true，finish 要求已有密码；
# - 「访问鉴权」开关不能关（auth_guard.update 拒绝 enabled=false）。
# 本机回环不因此被拦；忘了密码时的逃生口仍是 SIMPLE_AUTH_DISABLED=1 重启。
AUTH_REQUIRED = env("AUTH_REQUIRED", "0").strip().lower() in {"1", "true", "yes", "on"}

# 首次设置页在「这台机器没有独立持久盘」时补一句该去哪挂盘。默认留空，用通用说法
# （「平台控制台 → 云存储」）；部署方按自己的平台写具体路径，代码里不点名厂商。
STORAGE_HINT = env("STORAGE_HINT", "")

# 浏览器只在「页面与接口不同源」时才需要 CORS；本地默认只放行本机两个回环地址，
# 不要用 *（任意网页都能跨域读写画布与素材）。
#
# 条目写完整源：`<scheme>://<host>[:port]`（不要带路径/尾斜杠），可以带 `*` 通配
# **一段**主机标签。为什么要通配：容器 / 沙箱的公网域名常带随机前缀，换一次就是
# 一个新源，逐条枚举等于每次都要改配置再重启。`*` 只吃 `[A-Za-z0-9-]+`，不跨点、
# 不吞协议与端口 —— `https://*.container.example.com` 命中
# `ab12-3200.container.example.com`，命中不了 `evil.com`，也命中不了
# `x.container.example.com.evil.com`。条目没写端口时允许显式端口
# （浏览器只在非默认端口才把端口写进 Origin）。
ALLOW_ORIGINS = [item.strip().rstrip("/") for item in env(
    "ALLOW_ORIGINS",
    f"http://127.0.0.1:{PORT},http://localhost:{PORT}",
).split(",") if item.strip()]
ALLOW_ORIGINS_EXACT = [item for item in ALLOW_ORIGINS if "*" not in item]


def _origin_glob(pattern: str) -> str:
    """把一条白名单条目转成正则片段：`*` 只匹配一段标签，其余按字面量。"""
    body = "".join("[A-Za-z0-9-]+" if ch == "*" else re.escape(ch) for ch in pattern)
    hostport = pattern.split("://", 1)[-1]
    if ":" not in hostport:                # 没写端口 → 显式端口也认
        body += r"(:\d+)?"
    return body


# 通配条目合成的一条正则（无锚）。改这里要同步 `origin_allowed()` 与 CORS：
# 两处都只读这个常量，口径不会分叉。
ALLOW_ORIGIN_GLOB = "|".join(
    _origin_glob(item) for item in ALLOW_ORIGINS if "*" in item
)


def allowed_origin_regex() -> str:
    """CORS 中间件要的那条正则；没有通配条目时给空串（= 不启用这一路）。"""
    return f"^(?:{ALLOW_ORIGIN_GLOB})$" if ALLOW_ORIGIN_GLOB else ""


def origin_allowed(origin: str) -> bool:
    """这个 Origin 算不算自己人：精确条目 + 通配条目，**唯一判定口**。

    `main._origin_allowed`（跨站写闸）与 `CORSMiddleware` 都走这里，免得
    「预检放行、写请求 403」这种两套判定才有的怪现象。
    """
    org = (origin or "").strip().rstrip("/")
    if not org:
        return False
    if org in ALLOW_ORIGINS_EXACT:
        return True
    if not ALLOW_ORIGIN_GLOB:
        return False
    return re.fullmatch(ALLOW_ORIGIN_GLOB, org, re.IGNORECASE) is not None

# 生成通道默认开启；SIMPLE_GENERATION_ENABLED=0 可退回「只看画布」的只读形态
EDITION = "simple"
GENERATION_ENABLED = env("GENERATION_ENABLED", "1").lower() not in {"0", "false", "off", "no"}

# 本地 ComfyUI：生成任务的执行端（不可达时任务直接失败，不阻塞其他接口）
# COMFY_LOCAL_DEFAULT = 本机 ComfyUI 的出厂端口，也是渠道页「本地 ComfyUI」预设的预填值
# （.env 把 COMFY_URL 指到云端时，本地预设仍应预填本机地址，见 routes_channels）
COMFY_LOCAL_DEFAULT = "http://127.0.0.1:8188"
COMFY_URL = env("COMFY_URL", COMFY_LOCAL_DEFAULT).rstrip("/")
# 依赖检查用的模型搜索根：多个用系统路径分隔符（见 sysenv.split_paths）。
# 留空时只自动探测 COMFY_ROOT/models；跨盘符/外接硬盘的模型目录在这里列全，
# 导入时同名文件才算「别处已有」，不会误报缺失、也不会重复下载。
COMFY_MODEL_DIRS = sysenv.split_paths(env("COMFY_MODEL_DIRS"))
# 模型下载：来源域名 / 扩展名白名单在 workflows/_spec/dependency_layout.json，
# 这里只做「本机追加」——内网自建镜像、公司网盘之类的额外来源，不在代码里写死公网地址。
COMFY_MODEL_HOSTS = [item.strip().lower().lstrip(".")
                     for item in (env("COMFY_MODEL_HOSTS", "") or "").split(",")
                     if item.strip()]
# 拉不动时换的镜像根地址（如 https://hf-mirror.com）；留空只用声明里的镜像表。
COMFY_MODEL_MIRROR = (env("COMFY_MODEL_MIRROR", "") or "").strip().rstrip("/")
COMFY_TIMEOUT = int(env("COMFY_TIMEOUT", "20") or 20)
COMFY_HISTORY_TIMEOUT = int(env("COMFY_HISTORY_TIMEOUT", "3600") or 3600)
COMFY_HISTORY_LIMIT = int(env("COMFY_HISTORY_LIMIT", "200") or 200)

# 执行端并发提示与失败重试。**本地不排队**（2026-12-08）：ComfyUI 自己有队列，
# 提交即入队；COMFY_CONCURRENCY 只作执行端能力的初始值（展示 / 调度权重），不再挡提交。
COMFY_CONCURRENCY = max(1, int(env("COMFY_CONCURRENCY", "1") or 1))
# 历史项：本地不再有自己的排队，这个超时不参与调度（老配置照样读得进来）。
COMFY_QUEUE_TIMEOUT = int(env("COMFY_QUEUE_TIMEOUT", "1800") or 1800)
# 只对「显存不足 / 连接被拒」这类瞬时错误重试，超时不重试（重跑一小时比失败更糟）
COMFY_RETRY = max(0, int(env("COMFY_RETRY", "1") or 1))

# 提交前「按本机节点表给模型名做预检 + 对齐改名」。默认**关**（2026-11-29 拍板）：
# 以用户工作流里写的原值为准 —— 不改名、不预判对错。缓存里的节点表可能来自别的机器，
# 拿它给用户的工作流改名等于替用户换模型；预检还会在生成前就抛错，把用户赶去改
# `.env`，比 ComfyUI 自己的报错更难处理。
# 真需要改名时只认 ComfyUI **当场返回**的候选清单（`_submit_workflow` 里那一次，
# 只认同名文件，绝不换权重）。排查对齐逻辑才用 SIMPLE_MODEL_GUARD=1 临时打开；
# 接假 ComfyUI 的测试也靠它关掉，否则测的是替身而不是被测逻辑。
MODEL_GUARD = env("MODEL_GUARD", "0") not in ("0", "false", "False", "off")
# 提交前校验「工作流用到的节点在执行端装没装」。默认开：同一条工作流在本机跑得通、
# 云端官方镜像可能缺节点包，提交前不说，ComfyUI 只会静默跳过或报一句含糊的 400。
# 与 MODEL_GUARD 分开：假 ComfyUI 只广告假文件名时，节点表也是假的，两个一起关。
NODE_GUARD = env("NODE_GUARD", "1") not in ("0", "false", "False", "off")

# 采样途中的画面预览（提交时往 MODEL 边上插一个预览覆盖节点，见 preview_inject）。
# 默认开：执行端没装这个节点时探测不到，会自动退回「只在解码后出一帧」的老行为；
# 装了的机器则每步都有真彩色小图（视频要跑几分钟，只有百分比太煎熬）。
# 代价是每步多一次解码 —— 显存紧卡的机器可以 SIMPLE_PREVIEW_OVERRIDE=0 关掉。
PREVIEW_OVERRIDE = env("PREVIEW_OVERRIDE", "1") not in ("0", "false", "False", "off")
# 预览图长边：画布卡片只有几百像素，按原生界面的 1024 出图纯属白烧显存与带宽。
PREVIEW_OVERRIDE_RES = max(64, int(env("PREVIEW_OVERRIDE_RES", "512") or 512))
PREVIEW_OVERRIDE_QUALITY = min(100, max(30, int(env("PREVIEW_OVERRIDE_QUALITY", "70") or 70)))
# 每步抽几帧做动态预览（只对视频模型有意义，图片模型忽略这一项）。
# 1 = 单张静态图（最省）；>1 = 该步 latent 里抽这么多帧编成一段短片，卡片直接播，
# 所以能看出「这段视频在怎么长」而不只是「画到哪一步」。代价按帧数线性上升：
# 解码 N 帧 + 每步传一段动图（24 帧 512 长边的 mp4 约一两百 KB，48 帧 1024 能到几 MB）。
PREVIEW_OVERRIDE_FRAMES = max(1, min(64, int(env("PREVIEW_OVERRIDE_FRAMES", "24") or 24)))
# 动图播放帧率；preview_frames=1 时无效（执行端会忽略它）。
PREVIEW_OVERRIDE_FPS = max(1, min(60, int(env("PREVIEW_OVERRIDE_FPS", "8") or 8)))
# 用哪个微型 VAE 解码预览（models/vae_approx 里的文件名）；留空则挑执行端声明的
# 第一个可用解码器 —— 不给具体文件名，换机器/换模型族都不用改代码。
PREVIEW_OVERRIDE_VAE = env("PREVIEW_OVERRIDE_VAE", "")
# 是否让覆盖节点掐掉执行端自带的核心预览。默认**不掐**：核心预览走广播通道，
# 永远收得到；覆盖节点的事件在个别版本上是定向的，掐掉它等于在那些版本上彻底
# 没画面。显存/算力紧（每步两次解码）时置 1，用「偶尔没画面」换「每步少解一次」。
PREVIEW_OVERRIDE_SUPPRESS = env("PREVIEW_OVERRIDE_SUPPRESS", "0") not in ("0", "false", "False", "off")

# 版本更新检查：只查「有没有新版本」，不下载、不安装、不替换任何文件。
# 默认开；离线部署或不想让本机发外部请求时 SIMPLE_UPDATE_CHECK=off 整块关掉。
# 默认指向自建的清单服务（`<域名>/hub/v1/latest`，形状见 app/update_check.py），
# 它同时提供公告。自己另建发布渠道的，用 UPDATE_URL 覆盖这一个变量即可。
UPDATE_CHECK = env("UPDATE_CHECK", "1").lower() not in {"0", "false", "off", "no"}
UPDATE_URL = env(
    "UPDATE_URL",
    "https://oneops.top/hub/v1/latest",
).strip()
# 公告与更新同源：把 UPDATE_URL 的 `/v1/latest` 换成 `/v1/notices` 即公告地址。
# 单独一个变量而非从 UPDATE_URL 推导：自建发布渠道的人可能只想要更新不要公告
# （置空即关），推导会把「换更新源」和「公告跟着走」两件事悄悄绑死。
HUB_NOTICES_URL = env("HUB_NOTICES_URL", "https://oneops.top/hub/v1/notices").strip()
# 检查是短请求，超时给短一点：宁可这次没查成，也不要在设置页上转五秒以上。
# 主源不可达兜底 GitHub Release（开源仓），置空关闭；hub 清单更全（含网盘/插件小版）。
UPDATE_FALLBACK_URL = env("UPDATE_FALLBACK_URL", "https://api.github.com/repos/getway/tingyin-canvas/releases/latest").strip()
UPDATE_TIMEOUT = float(env("UPDATE_TIMEOUT", "5") or 5)
# 查成功缓存 6 小时，查失败缓存 5 分钟（失败不缓存的话每点一次都要再等一次超时）
UPDATE_TTL = int(env("UPDATE_TTL", "21600") or 21600)

# provider 清单 / 模型目录的覆盖文件：存在即整份覆盖内置清单（加接口不改代码）
GEN_PROVIDERS_FILE = Path(env("GEN_PROVIDERS_FILE") or (DATA_DIR / "gen_providers.json"))
GEN_CATALOG_FILE = Path(env("GEN_CATALOG_FILE") or (DATA_DIR / "gen_catalog.json"))
EXTERNAL_MODELS_FILE = Path(env("EXTERNAL_MODELS_FILE") or (DATA_DIR / "external_models.json"))
# 资产面子元数据（展示别名 / 手动任务模式 / 一句话简介）：只存用户改过的那几条，
# 目录、AI 应用、画布模型菜单共用这一份；见 app/ui_meta.py。
UI_META_FILE = Path(env("UI_META_FILE") or (DATA_DIR / "ui_meta.json"))
# 画布工具联动：<数据目录>/tool_links.json 只存「用户改过的那几条」，
# 出厂清单在 workflows/_spec/tool_links.json（见 app/tool_links.py）。
TOOL_LINKS_FILE = Path(env("TOOL_LINKS_FILE") or (DATA_DIR / "tool_links.json"))
# 本服务的公网基址：外部渠道要把参考素材「发给对方」时，对方得能下载到这个地址。
# 不配也能跑——素材改为 base64 内联进请求体（多数外部 API 接受，代价是报文变大）。
PUBLIC_BASE_URL = env("PUBLIC_BASE_URL", "").rstrip("/")
# 渠道插件：包文件、注册表与插件级设置全落在运行数据目录（不入库）。
# 内置三条执行端与 zip 导入的插件共用同一张注册表，见 app/channel_plugins.py。
PLUGIN_DIR = Path(env("PLUGIN_DIR") or (DATA_DIR / "plugins"))
PLUGIN_REGISTRY_FILE = Path(env("PLUGIN_REGISTRY_FILE") or (DATA_DIR / "channel_plugins.json"))
PLUGIN_MAX_ZIP_MB = int(env("PLUGIN_MAX_ZIP_MB", "8") or 8)

CANVAS_KINDS = {"classic", "smart", "h3"}

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"}
VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v", ".avi", ".mkv"}
AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"}
TEXT_EXTS = {".txt", ".json", ".csv", ".srt", ".vtt", ".md"}
# 聊天框的「传文件」不只有素材：说明书、台账、方案也常常要一起丢给助手。
# 这些格式不参与生成，只落盘 + 给一个可下载的链接。
DOC_EXTS = {".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx"}

MEDIA_EXTS = IMAGE_EXTS | VIDEO_EXTS | AUDIO_EXTS | TEXT_EXTS | DOC_EXTS

MIME_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/mp4",
    ".avi": "video/x-msvideo",
    ".mkv": "video/x-matroska",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".txt": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

UPLOAD_MAX_BYTES = int(env("UPLOAD_MAX_MB", "200") or 200) * 1024 * 1024


def comfy_media_dirs(file_type: str = "input") -> list[Path]:
    """ComfyUI 的 input/output 目录（ComfyUI 未启动时也能直接读盘）。

    老画布里的素材常常只存在于 ComfyUI 的 input/ 里，不在 assets/。本版本不跑生成，
    但仍要能显示这些旧素材，所以保留目录探测（只读，不写）。

    优先读显式配置：
      SIMPLE_COMFY_INPUT_DIR / SIMPLE_COMFY_OUTPUT_DIR
      SIMPLE_COMFY_ROOT（其下 input/output）
    否则探测常见安装位置。
    """
    file_type = "output" if file_type == "output" else "input"
    explicit = env(f"COMFY_{file_type.upper()}_DIR")
    roots: list[Path] = []
    if explicit:
        roots.append(Path(explicit))
    root_env = env("COMFY_ROOT")
    if root_env:
        roots.append(Path(root_env) / file_type)

    home = Path.home()
    local = os.getenv("LOCALAPPDATA", "")
    roaming = os.getenv("APPDATA", "")
    candidates: list[Path] = []
    # Windows：ComfyUI Desktop 的三种目录布局
    if local:
        base = Path(local)
        candidates.append(base / "Comfy-Desktop" / "ComfyUI-Shared" / file_type)
        candidates.append(base / "Comfy-Desktop" / "ComfyUI-Installs" / "ComfyUI" / file_type)
        candidates.append(base / "Comfy-Desktop" / "ComfyUI-Installs" / "ComfyUI" / "ComfyUI" / file_type)
    if roaming:
        candidates.append(Path(roaming) / "ComfyUI" / file_type)
    # 三平台通用：便携版、源码版、XDG 目录、macOS Application Support
    for root in (
        home / "Documents" / "ComfyUI",
        home / "ComfyUI",
        home / "comfyui",
        home / "Library" / "Application Support" / "ComfyUI",   # macOS
        home / ".config" / "ComfyUI",                          # Linux XDG
        home / ".local" / "share" / "ComfyUI",                 # Linux XDG
        Path("/opt/ComfyUI"),
        Path("/usr/local/ComfyUI"),
    ):
        candidates.append(root / file_type)
    for candidate in candidates:
        if candidate.is_dir():
            roots.append(candidate)
    seen: set[str] = set()
    unique: list[Path] = []
    for path in roots:
        key = sysenv.norm_key(path)
        if key not in seen:
            seen.add(key)
            unique.append(path)
    return unique


def _desktop_shared_models(yaml_path: Path) -> list[Path]:
    """ComfyUI Desktop 的共享模型根（`shared_model_paths.yaml` 的 base_path）。

    只读这一行，不引入 YAML 依赖：文件由 Desktop 自己生成，格式固定为
    `  base_path: 'C:\\…\\models'`。读不到就返回空，探测逻辑不受影响。
    """
    out: list[Path] = []
    try:
        text = yaml_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return out
    for line in text.splitlines():
        key, _, value = line.partition(":")
        if key.strip() != "base_path":
            continue
        cleaned = value.strip().strip("'\"")
        if cleaned and "models" in cleaned.lower():
            out.append(Path(cleaned))
    return out


def comfy_model_dirs() -> list[Path]:
    """本机 ComfyUI 的 models 目录（只读，不创建）。

    与 comfy_media_dirs 同一套探测思路：显式配置优先，其次 ComfyUI Desktop 的
    共享目录与安装目录。依赖检查 / 下载落盘 / H3 准备都靠它回答「权重在不在本机」——
    以前只认 COMFY_ROOT，装 ComfyUI Desktop 的机器会把已装好的权重全判缺失。
    """
    roots: list[Path] = [Path(item) for item in COMFY_MODEL_DIRS]
    root_env = env("COMFY_ROOT")
    if root_env:
        roots.append(Path(root_env) / "models")

    home = Path.home()
    local = os.getenv("LOCALAPPDATA", "")
    roaming = os.getenv("APPDATA", "")
    candidates: list[Path] = []
    if local:
        base = Path(local)
        candidates.append(base / "Comfy-Desktop" / "ComfyUI-Shared" / "models")
        candidates.append(base / "Comfy-Desktop" / "ComfyUI-Installs" / "ComfyUI" / "models")
        candidates.append(base / "Comfy-Desktop" / "ComfyUI-Installs" / "ComfyUI" / "ComfyUI" / "models")
    if roaming:
        candidates.append(Path(roaming) / "ComfyUI" / "models")
        candidates.extend(_desktop_shared_models(
            Path(roaming) / "Comfy Desktop" / "shared_model_paths.yaml"))
    for root in (
        home / "Documents" / "ComfyUI", home / "ComfyUI", home / "comfyui",
        home / "Library" / "Application Support" / "ComfyUI",
        home / ".config" / "ComfyUI", home / ".local" / "share" / "ComfyUI",
        Path("/opt/ComfyUI"), Path("/usr/local/ComfyUI"),
    ):
        candidates.append(root / "models")

    roots.extend(candidates)
    seen: set[str] = set()
    unique: list[Path] = []
    for path in roots:
        key = sysenv.norm_key(path)
        if key in seen or not path.is_dir():
            continue
        seen.add(key)
        unique.append(path)
    return unique


def ensure_dirs() -> None:
    for path in (DATA_DIR, CANVAS_DIR, BACKUP_DIR, VERSION_DIR,
                 IMPORT_DIR, IMPORT_UPLOAD_DIR, EXPORT_DIR, PREVIEW_DIR, TASK_DIR, SNAPSHOT_DIR,
                 INPUT_DIR, OUTPUT_DIR, LOG_DIR):
        path.mkdir(parents=True, exist_ok=True)


def kind_of(name: str) -> str:
    ext = os.path.splitext(str(name or ""))[1].lower()
    for exts, label in ((IMAGE_EXTS, "image"), (VIDEO_EXTS, "video"),
                        (AUDIO_EXTS, "audio"), (TEXT_EXTS, "text"), (DOC_EXTS, "doc")):
        if ext in exts:
            return label
    return "file"
