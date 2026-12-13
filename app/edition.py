# -*- coding: utf-8 -*-
"""版本能力门：开源包没有的能力，界面上留一个「仅内部版」的说明入口。

判据是**模块在不在**，不是密码、也不是配置文件：

  开源安装包里 ``app/doubao/``（连同依赖它的 ``app/webchat/``、
  ``agent_providers/deepseek_web.py``）在构建期被剔掉，
  ``importlib.util.find_spec`` 当场找不到 —— 用户改任何 JSON 都解不开，
  因为功能实现真的不在这台机器上。

  视频生成预览**不在门里**：它随开源版一起发（`app/preview_inject.py` 不剔除）。
  曾经想过把它做成内部版能力，结论是不做 —— 它的价值在「采样途中能看见画面」，
  剔掉之后开源用户在画布上只剩百分比，而它又不承载任何厂商秘密（只是往工作流
  里插一个公开节点）。留一项真门（豆包）比留两项真假混杂的门更可信。

为什么不做「打赏后给密码」：那类锁的校验是本地一行 ``if``，改掉就破了，
而且开源用户翻到代码里藏着一把锁，反弹比锁本身更贵。判据换成「模块存在」
之后，破解的成本从「改三行」变成「自己重写六千行豆包驱动 + 每次网页改版
重新逆向」—— 这才配得上收费。

只做**关**、不做**开**：``<数据目录>/edition.json`` 可以把内部版里某一项
临时关掉（调试、发精简包），但写了 ``true`` 也开不出一个不存在的模块。
"""
# hardcode-audit: ui-form —— 这份清单是**界面形态**：一项能力在界面上叫什么、
# 一句话说它干什么、详情怎么讲。改文案就该改这里，不存在「清单改了代码不跟」的
# 另一份数据。真正的判据是 `modules` 里的模块名，那是代码标识符，本来就只能
# 写在代码里；把它外置成 JSON 反而会造出第二套「谁说了算」。
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from typing import Any

from . import config

FILE_NAME = "edition.json"

# 两个包在界面上的说法（一处定义：页面徽标、设置 → 关于、`/api/edition` 都读它）。
#
# 为什么不写在 `FEATURES` 里：那张表是**逐项能力**（前端据此画「本版没有」的说明卡），
# 这里说的是**整个包**是哪一种。两者判据同源（模块在不在），但文案不能互相替代：
# 能力表缺一项的包仍是内部版，能力表齐全的包也可能是开源版加了插件。
MARK: dict[str, dict[str, str]] = {
    "internal": {
        "kind": "internal",
        "label": "内部版",
        "note": "带内部能力模块（本机浏览器渠道等），不随公开仓库分发",
    },
    "open": {
        "kind": "open",
        "label": "开源版",
        "note": "公开分发包：内部能力模块在构建期已剔除，界面保留说明入口",
    },
}

# 内部能力档：开源包里没有的那几项，以及它们在界面上的说法。
# `modules` 是判据，`label` / `summary` / `detail` 是界面上那份说明的唯一来源 ——
# 前端不写第二份文案（同一个功能在设置页、AI 应用页、画布三处出现，
# 各写一句必然走样）。
#
# 只有一项是刻意的：视频生成预览**开源版默认就有**（`app/preview_inject.py`
# 随包走，不设门），所以不在这张表里 —— 它要是加了进来，开源用户会在设置页
# 看到「本版没有视频预览」而实际能跑，那比不做门更糟。
FEATURES: dict[str, dict[str, Any]] = {
    "doubao": {
        "label": "豆包",
        "tag": "本机浏览器",
        "summary": "用你本机浏览器里已登录的豆包账号出片，不占 ComfyUI 的机器。",
        "detail": "账号登录、额度看管、参考图上传与产物回收都在这一套里；"
                  "画布与 AI 应用把它当成一条普通执行渠道，模型和参数照常选。",
        "modules": ("app.doubao.catalog", "app.doubao.runtime"),
    },
}

# 构建期要从包里摘掉的整块东西（键与 FEATURES 对齐）。
#
# 和 `modules` 不是一回事，别合并：判据只需要一个「在不在」的代表模块，
# 而剔除必须摘干净 —— 豆包被剔时 `webchat` 与 `deepseek_web` 必须一起走
# （`webchat/chat.py` 依赖 `doubao/cdp`，谁留下谁 import 就炸）。
# 打包脚本读这份清单，跟运行期判据读同一份，两处不会说两套话。
PACKAGES: dict[str, tuple[str, ...]] = {
    "doubao": ("app.doubao/", "app.webchat/", "app.agent_providers.deepseek_web",
               # 这两个是整块内部模块，容易被漏掉：名字里没有 doubao，但一个只服务
               # 网页助手（`/api/webchat/*`），一个只服务豆包任务执行。
               "app.routes_webchat", "app.tasks_doubao"),
}

# 前端资源（相对仓库根）。2026-12-13 用户拍板：**豆包前端随开源版一起发** ——
# 界面要让用户看见「这一项长什么样、去哪拿」，只是后端实现不在、点了不可用。
# 后端那套（CDP 驱动 / 逆向 / 密钥派生）仍按 PACKAGES 整块剔掉，前端页里没有
# 任何可执行的实现秘密（选择器和请求路径本就对浏览器可见），所以留着不构成泄露。
# 判据仍是「模块在不在」：开源树里 available("doubao") 为假，前端读 /api/edition
# 后显示「仅内部版」横幅并禁用操作，不需要本地开关。
# 静态目录是整目录 add-data；这里留空表，是因为打包脚本与导出脚本都读同一份 ——
# 哪天要把别的前端也剔掉，在这张表里加一行，两处同时生效，不另写路径。
STATIC: dict[str, tuple[str, ...]] = {}

# 剔除后要动的引用点：静态文件没了，页面里那行 script 会变成一条 404。
# 精确整行匹配（含缩进与属性顺序），匹配不上就报错，不做模糊替换 ——
# 静默删错的代价是页面少一个必需的脚本，而那要用户点了才发现。
# 目前为空（豆包前端改为随开源版发布，不再有「删了前端要摘引用」的情形）；
# 保留这份表是因为它跟着 STATIC 一起用，删一项资源时顺手登记引用行即可。
PAGE_REFS: dict[str, tuple[tuple[str, str], ...]] = {}

# 开源树里还要整份删掉的东西：只对内部版成立的用例与调试脚本。
# 删而不是「跳过」—— 它们 import 的是不存在的模块，留在树里就是一堆永远红的
# 用例和跑不起来的工具，而开源用户会以为是自己的环境坏了。
OPEN_ONLY: tuple[str, ...] = (
    "tests/test_doubao.py",
    "scripts/doubao_probe.py",
    "scripts/doubao_picker_check.py",
    # 桌面宿主（WebView2 那一套 Rust 壳）：内部版用它起一个真浏览器窗口并开调试
    # 端口。开源版没有这条后端，留着就是一份「怎么驱一个真浏览器」的实现说明书；
    # 它的产物 exe 也不能随包（打包脚本按同一份清单跳过那条 --add-data）。
    "desktop/doubao-host/",
)

# 开源树里要改的文本行：(相对路径, 原文, 换文)。整行精确匹配，匹配不上就报错。
# 只改**依赖声明与它的说明**，不改代码：`websockets`（CDP 调试端口，只有 doubao/cdp.py 用）
# 与 `cryptography`（母版对称解密，只有 doubao/nomark.py 用）都是豆包后端专属依赖，
# 后端整块剔了，开源版留着这两句等于在依赖清单里暗示「这台机器上还有实现」——
# 没泄露代码，但会让人照着去翻，所以一并剔掉。
# 注意 requirements.txt / LICENSING.md 里这两条是**带注释的多行块**，整行精确匹配
# 要连注释行一起；少删一行就留下一条指向不存在模块的注释，比全留着更怪。
OPEN_EDITS: tuple[tuple[str, str, str], ...] = (
    ("requirements.txt", "websockets>=12", ""),
    ("requirements.txt",
     "# 豆包「母版」这条链要解播放接口给的加密令牌（app/doubao/nomark.py，AES-128-CBC）。\n"
     "# 只做对称解密，不生成密钥、不碰证书；Apache-2.0 / BSD 双许可，见 NOTICE。\n"
     "cryptography>=42", ""),
    ("requirements-lock.txt", "websockets==17.4", ""),
    ("requirements-lock.txt", "cryptography==50.0.2", ""),
    ("NOTICE",
     "  websockets         BSD-3-Clause（豆包渠道的 CDP 连接：调试端口是 WebSocket）", ""),
    ("NOTICE",
     "  cryptography       Apache License 2.0 / BSD-3-Clause（双许可，本项目按其 Apache-2.0 条款使用）\n"
     "                     只用于豆包「母版」链上那段对称解密（AES-128-CBC），不涉及密钥生成", ""),
    ("LICENSING.md",
     "运行时 8 个包（见 `requirements.txt`；其中 `websockets` 承载浏览器调试端口的 CDP 连接，\n"
     "`cryptography` 只承担豆包「母版」链上的对称解密），测试再加 1 个。清单、版权人与许可见 `NOTICE`。",
     "运行时 6 个包（见 `requirements.txt`），测试再加 1 个。清单、版权人与许可见 `NOTICE`。"),
)

_PRESENT: dict[str, bool] = {}


def drop_plan(names: Any) -> tuple[list[str], list[str]]:
    """构建期剔除清单：(模块名, 静态文件相对路径)。

    `names` 是要剔掉的能力名；打包脚本传 `FEATURES` 的全部键就是「开源版」。
    模块名**带包标记**（`app.doubao/` 表示整棵删，不带的表示单文件），消费方
    自己 `rstrip("/")` 拿点分名 —— 包与单文件不能靠「磁盘上是不是目录」区分，
    见 `_module_path`。
    """
    mods: list[str] = []
    files: list[str] = []
    for name in names:
        mods.extend(m for m in PACKAGES.get(name, ()) if m not in mods)
        files.extend(f for f in STATIC.get(name, ()) if f not in files)
    return mods, files


def page_refs(names: Any) -> list[tuple[str, str]]:
    """剔除后要从页面里删掉的引用行：[(页面相对路径, 整行原文)]。"""
    out: list[tuple[str, str]] = []
    for name in names:
        out.extend(PAGE_REFS.get(name, ()))
    return out


def _module_path(module: str) -> str:
    """模块名 → 仓库内相对路径。包里带尾 `/`，单文件模块不带。

    **不按「磁盘上是不是目录」判**：开源树里那个目录早被删了，按磁盘判会让同一份
    清单在两种树上说两套话 —— 在开源树自检时 `app/doubao/` 会变成 `app/doubao.py`，
    于是文档里合法的引用又被判成死链（12-11 实测 4 条假 P1）。
    """
    if module.endswith("/"):
        return module.rstrip("/").replace(".", "/") + "/"
    return module.replace(".", "/") + ".py"


def open_drop_paths(names: Any = None) -> list[str]:
    """**开源树**要整份删掉的路径（目录以 `/` 结尾），唯一来源。

    打包脚本（冻结 exe）与导出脚本（公共库源码树）读同一份 —— 两处各写一遍
    必然漂：某天有人只给打包脚本加了路径，公共库里那份就漏了。
    """
    names = list(FEATURES) if names is None else names
    mods, files = drop_plan(names)
    out: list[str] = []
    for item in [_module_path(m) for m in mods] + files + list(OPEN_ONLY):
        if item not in out:
            out.append(item)
    return out


def open_edits(names: Any = None) -> list[tuple[str, str, str]]:
    """开源树要改的文本行。`names` 保留成签名，跟 `open_drop_paths` 对齐。"""
    return list(OPEN_EDITS)


def path() -> Path:
    """覆盖配置放数据目录：升级冲不掉，用户也好找。"""
    return Path(config.DATA_DIR) / FILE_NAME


def _present(module: str) -> bool:
    """模块在不在。结果缓存：一页界面会问好几次，find_spec 不该被反复扫盘。"""
    if module in _PRESENT:
        return _PRESENT[module]
    try:
        found = importlib.util.find_spec(module) is not None
    except (ImportError, ValueError, AttributeError):
        found = False
    _PRESENT[module] = found
    return found


def _cfg() -> dict[str, Any]:
    """``{"features": {"doubao": {"enabled": false}}}``，读不出来就当没有。"""
    try:
        raw = json.loads(path().read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    feats = raw.get("features")
    return feats if isinstance(feats, dict) else {}


def available(name: str) -> bool:
    """模块齐、且没被显式关掉。任一模块缺失即判不可用，配置说 true 也不算。"""
    meta = FEATURES.get(name)
    if not meta:
        return False
    if not all(_present(m) for m in meta["modules"]):
        return False
    slot = _cfg().get(name)
    return not (isinstance(slot, dict) and slot.get("enabled") is False)


def features() -> dict[str, dict[str, Any]]:
    """给前端的一份清单：可用性 + 说明文案 +（不可用时的）获取方式。

    文案只从 FEATURES 出。`how` 只给不可用项，且整份清单共用一份 —— 两项都缺时
    不重复读两次配置文件。
    """
    out: dict[str, dict[str, Any]] = {}
    how: dict[str, Any] = {}
    for name, meta in FEATURES.items():
        avail = available(name)
        if not avail and not how:
            how = howto()
        out[name] = {
            "name": name,
            "label": meta["label"],
            "tag": meta["tag"],
            "summary": meta["summary"],
            "detail": meta["detail"],
            "available": avail,
            "how": {} if avail else how,
        }
    return out


def gate(name: str) -> dict[str, Any]:
    """单个能力的门面：可用就直接说可用，不可用连「怎么拿」一起给。"""
    row = features().get(name)
    if row is None:
        return {"name": name, "available": False, "label": name, "summary": "",
                "detail": "", "tag": "", "how": {}}
    row["how"] = howto() if not row["available"] else {}
    return row


def internal() -> bool:
    """这台机器上是**内部版**还是**开源版**：判据与 `available()` 同一份（模块在不在）。

    不许看 `edition.json`：那份配置只能关、不能开。用它回答「我是不是内部版」，
    开源包的用户把开关一改，界面就跟着改口，而功能仍然不在这台机器上 —— 界面说谎，
    比不说更糟。判据只看模块，所以开源包里这条必然为假，改不回来。
    """
    return any(_present(module)
               for meta in FEATURES.values() for module in meta["modules"])


def mark() -> dict[str, str]:
    """界面用的版本类型：`{kind, label, note}`（服务端注入页面 / 接口下发，前端不另抄）。"""
    return dict(MARK["internal" if internal() else "open"])


def howto() -> dict[str, Any]:
    """内部版从哪拿：链接、联系方式、一句话说明。

    **不另起一套文案**：设置页赞赏区早就写着「备注已打赏，可优先答疑」，
    这里直接用同一批常量（`__reward_wechat__` / `__reward_note__`），
    两处说的必须是同一件事，否则用户看到两个渠道就会以为有二道贩子。

    体验站已下线（2026-12-12）：获取方式只说微信，`url` 只在
    `distribution.json` 的 `internal` 块显式配了才给（发布流程要挂专门说明页时用），
    不再回落到 demo 域名。真实链接与联系方式不进仓库（R14）。

    整段包 try：`distribution` 拉 `update_check` → `httpx`，缺依赖时「读不到获取
    方式」是小事，把这个接口带崩就变成「界面整个白」。
    """
    try:
        from . import __reward_note__, __reward_wechat__
        from . import distribution      # 纯读文件，不发网络

        cfg = distribution.load()
    except Exception:                   # noqa: BLE001 - 缺依赖就降级，不打断接口
        return {"url": "", "contact": "", "note": ""}

    block = cfg.get("internal")
    block = dict(block) if isinstance(block, dict) else {}
    return {
        "url": distribution._safe_url(block.get("url")) or "",
        "contact": str(block.get("contact") or "").strip()[:120]
                   or str(__reward_wechat__ or "").strip()[:120],
        "note": str(block.get("note") or "").strip()[:200]
                or str(__reward_note__ or "").strip()[:200],
    }
