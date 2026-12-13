# -*- coding: utf-8 -*-
"""体检结论的文案层：每类问题 → 用户能照着做的步骤 + 能直接粘给 AI 的说明。

单独一份的理由：判定（`workflow_health.py`）是逻辑，措辞是产品。
两者混在一起时，改一句提示要通读检查代码，加一个检查项又要重排文案。

**路径要么给得出、要么不写**：`.env`、工作流文件、`models` 子目录都是真实位置；
ComfyUI 的 `custom_nodes` 绝对路径程序拿不到（它不告诉客户端装在哪），所以只写
「<ComfyUI 安装目录>/custom_nodes」并让 AI 按用户实际安装位置补全。

**每条路径都要说清在哪台机器上**：执行端可能是云上容器，此时「models/text_encoders」
是那台机器上的目录，本机的 `.env` / 模板文件则是本地。混在一起写会被读成「把权重
放到本机这个目录」，所以 `paths` 可以带标签（`(文本, 标签)`），由弹窗逐个显示。

**平台不同，命令写法就不同**：云端执行端基本都是 Linux 容器，本机可能是 Windows。
平台判断与「按哪个系统给命令」统一走 `app/host_os.py`，这里只取标签与命令片段；
探不到平台时给两套（兼容模式），不默认成 Windows。
"""
from __future__ import annotations

from . import config, host_os

LEVELS = {"ok": 0, "warn": 1, "error": 2}

# 模型文件输入 → ComfyUI 的 models 子目录。只用于「该放哪」这句提示；
# 猜不到就不写，不编一个目录让用户去放。**只放纯路径**（要能一键复制），
# 「旧版叫什么」在 `MODEL_DIRS_LEGACY`，由文案拼进去。
MODEL_DIRS = {
    "ckpt_name": "models/checkpoints",
    "unet_name": "models/diffusion_models",
    "clip_name": "models/text_encoders",
    "clip_name1": "models/text_encoders",
    "clip_name2": "models/text_encoders",
    "clip_name3": "models/text_encoders",
    "vae_name": "models/vae",
    "lora_name": "models/loras",
    "control_net_name": "models/controlnet",
    "upscale_model": "models/upscale_models",
    "model_name": "models/clip_vision",
    "style_model_name": "models/style_models",
    "gligen_name": "models/gligen",
}
# 旧版 ComfyUI 的目录名（同一个东西，只是改过名）：只用于说明，不当路径发出去
MODEL_DIRS_LEGACY = {
    "unet_name": "models/unet",
    "clip_name": "models/clip",
    "clip_name1": "models/clip",
    "clip_name2": "models/clip",
    "clip_name3": "models/clip",
}


def _host(executor: dict) -> str:
    """「这个目录在哪台机器上」：云端执行端不能写成本机；能认平台就带上平台。"""
    return host_os.host_label(executor)


def _tag(executor: dict, kind: str) -> str:
    """执行端那侧的标签带平台：远端 Linux 目录与本机 Windows 文件要一眼分得开。

    本机侧不加平台 —— 就一个平台，写出来是噪音。
    """
    name = host_os.label((executor or {}).get("os"))
    return "执行端（%s）· %s" % (name, kind) if name else "执行端 · %s" % kind


def _scope(executor: dict) -> str:
    """给 AI 的平台提示：按「这条建议要操作的那台机器」写命令，并点明是哪台。"""
    return host_os.prompt_scope(host_os.target_os(executor), "执行端那台机器")


def _dir_text(name: str) -> str:
    """`models/text_encoders`（旧版叫 `models/clip`）—— 拼给用户看的一句话。"""
    path = MODEL_DIRS.get(name, "")
    legacy = MODEL_DIRS_LEGACY.get(name, "")
    if path and legacy:
        return "`%s`（旧版叫 `%s`）" % (path, legacy)
    return "`%s`" % path if path else "models 下对应子目录"

# 占位符 → `.env` 键。没配映射时导入能过、提交才报，用户看到的是
# 「placeholder 没有映射」这种不知道去哪改的话。这里把落点直接写出来。
PLACEHOLDER_ENV = {
    "h3-base-model.safetensors": "SIMPLE_MODEL_H3_UNET",
    "h3-single-unit-model.safetensors": "SIMPLE_MODEL_H3_UNET_SINGLE",
    "h3-text-encoder.safetensors": "SIMPLE_MODEL_H3_TEXT_ENCODER",
}


def _path_row(entry) -> tuple[str, str]:
    """`"x"` / `("x", "本机")` / `{"text": "x", "tag": "本机"}` → (文本, 标签)。"""
    if isinstance(entry, dict):
        return str(entry.get("text") or ""), str(entry.get("tag") or "")
    if isinstance(entry, (list, tuple)):
        return (str(entry[0]) if entry else ""), (str(entry[1]) if len(entry) > 1 else "")
    return str(entry or ""), ""


def item(code: str, level: str, title: str, detail: str, *, fixable: bool = False,
         fix_kind: str = "guide", steps: list[str] | None = None,
         paths: list | None = None, ai_prompt: str = "",
         action: dict | None = None) -> dict:
    rows = [_path_row(p) for p in (paths or [])]
    rows = [(text, tag) for text, tag in rows if text]
    return {"code": code, "level": level, "title": title, "detail": detail,
            "fixable": bool(fixable), "fix_kind": fix_kind if fixable else "none",
            "steps": [str(s) for s in (steps or [])],
            "paths": [text for text, _ in rows],
            "path_tags": [tag for _, tag in rows],
            "ai_prompt": ai_prompt, "action": action or {}}


def all_ok() -> dict:
    return item("all_ok", "ok", "可以跑", "节点齐、模型齐，最近一次执行也没有卡住。")


def unknown_model(mid: str) -> dict:
    return item("unknown_model", "error", "没有这个应用",
                "目录里找不到 %s，可能已撤下。" % mid)


def external_ok() -> dict:
    return item("external_app", "ok", "云端 / 外部接口应用",
                "这条应用走厂商接口，不依赖本地节点与权重，无需体检。")


def no_workflow() -> dict:
    return item("workflow_missing", "error", "这条应用没有工作流",
                "目录条目里没有 workflow 字段，跑不了。",
                steps=["撤下这条应用后重新导入一次工作流"])


def workflow_missing(name: str, wf_path: str) -> dict:
    return item("workflow_missing", "error", "工作流文件不见了",
                "目录里登记的是 %s，磁盘上找不到。" % name,
                steps=["从备份恢复该文件，或撤下这条应用后重新导入"],
                paths=[(wf_path, "本机 · 工作流文件")])


def workflow_broken(name: str, wf_path: str, error: str) -> dict:
    return item("workflow_broken", "error", "工作流文件读不出来",
                "%s：%s" % (name, error),
                steps=["在 ComfyUI 里用「导出（API 格式）」重新导出一份，再导入替换"],
                paths=[(wf_path, "本机 · 工作流文件")])


def executor_ok(executor: dict) -> dict:
    name = host_os.label(executor.get("os"))
    return item("executor_ok", "ok", "执行端可用",
                "ComfyUI 在线（%s%s），读到 %d 个节点。" % (
                    (name + " · ") if name else "", executor.get("base") or "地址未知",
                    int(executor.get("nodes") or 0)))


def executor_down(executor: dict) -> dict:
    base = executor.get("base") or ""
    name = host_os.label(host_os.target_os(executor))
    # 平台已知：只按那台机器给命令；未知：这里把两套命令都写出来（兼容模式），
    # 不再叠一句「请先判断系统」—— 同一段说两遍，AI 会当成两件事。
    if name:
        scope = _scope(executor) + "\n"
        hint = "3) 在 %s 上用哪些命令确认端口与监听（给具体命令）；" % name
    else:
        scope = ""
        hint = ("3) 执行端系统没探到：先说明怎么确认（Linux／macOS 跑 `uname -a`，"
                "Windows 跑 `[Environment]::OSVersion.VersionString`），再分开给确认命令 —— "
                "Windows 用 `netstat -ano` / `Get-NetTCPConnection`，"
                "Linux／macOS 用 `ss -lntp` / `lsof -i`；")
    return item(
        "executor_down", "warn", "连不上 ComfyUI 执行端",
        "体检需要执行端返回节点表与模型清单，现在没连上：%s" % (
            executor.get("error") or "没有配置执行端"),
        steps=[
            "确认 ComfyUI 已启动（浏览器打开 %s 能进界面）" % (base or "执行端地址"),
            "如果地址不对：设置 → 执行端 / 渠道，换成实际端口（默认 8188）",
            "改完点「重新检查」；这一条不影响画布编辑，只影响能不能出片",
        ],
        paths=[(base, "执行端地址")] if base else [],
        ai_prompt=("我的听音画布连不上 ComfyUI 执行端：%s。%s"
                   "请告诉我怎么排查：1) 端口是否被占用或改过；2) 服务是否只监听 127.0.0.1；"
                   "%s"
                   "4) 如果 ComfyUI 在另一台机器上，听音的渠道地址该怎么填。"
                   % (base or "（未配置）", scope, hint)))


def node_missing(missing: list[str], executor: dict, wf_path: str) -> dict:
    shown = "、".join(missing[:10]) + ("（共 %d 个）" % len(missing) if len(missing) > 10 else "")
    base = executor.get("base") or "执行端地址"
    target = host_os.target_os(executor)
    return item(
        "node_missing", "error", "缺 %d 个节点包" % len(missing),
        "执行端不认这些节点：%s" % shown,
        steps=[
            "点下面「复制给 AI」，把这段发给任意 AI，它会按你的节点逐个给安装步骤",
            *host_os.clone_steps(target),
            "装完重启 ComfyUI，回到这里点「重新检查」",
            "验证：浏览器打开 %s/object_info，搜上面任意一个节点名，能搜到就装好了" % base,
        ],
        paths=[(host_os.node_dir(target), _tag(executor, "节点目录")),
               (wf_path, "本机 · 工作流文件")],
        ai_prompt=(
            "我在用「听音画布」跑一份 ComfyUI 工作流，执行端报缺节点。请帮我装齐。\n\n"
            "执行端：%s（%s，读到 %d 个节点）\n%s\n工作流文件：%s\n"
            "缺的节点 class_type：\n%s\n\n"
            "请按这个格式回答：\n"
            "1. 每个 class_type 属于哪个自定义节点包（给仓库地址）；\n"
            "2. 逐步安装：进 custom_nodes → git clone 或下载解压 → 装 requirements → 重启；\n"
            "3. 装完怎么验证（/object_info 里搜 class_type）；\n"
            "4. 如果某个节点根本找不到来源，告诉我可以用哪个已装节点替代。"
            % (executor.get("base") or "（地址未知）",
               host_os.label(host_os.target_os(executor)) or "平台未探到",
               int(executor.get("nodes") or 0), _scope(executor), wf_path,
               "\n".join("- " + name for name in missing[:30]))))


def model_missing(missing: list[dict], executor: dict, wf_path: str) -> dict:
    lines = ["%s.%s = %s" % (row["node"], row["input"], row["value"]) for row in missing[:10]]
    inputs = sorted({str(row["input"]).split(".")[-1] for row in missing})
    dirs = sorted({row["dir"] for row in missing if row.get("dir")})
    near = ["%s 上相近的文件：%s" % (row["value"], "、".join(row["near"])) for row in missing
            if row.get("near")]
    target = "、".join(_dir_text(name) for name in inputs) or "models 下对应子目录"
    steps = [
        "点「复制给 AI」：这段带上节点号、文件名、该放哪个目录，AI 能直接给下载与放置步骤",
        "手动：把文件放到%s的 ComfyUI 安装目录下的 %s" % (_host(executor), target),
    ]
    if not host_os.is_local(executor):
        steps.append("文件要落到那台机器上（不是本机）：走它的文件上传 / 管理入口，"
                     "或放到它挂载进 ComfyUI 的 models 目录")
    steps += ["文件名要与工作流里写的一字不差（含子目录层级；反斜杠要改成斜杠）",
              "放好不用重启 ComfyUI，回来点「重新检查」"]
    return item(
        "model_missing", "error", "缺 %d 个模型文件" % len(missing),
        "执行端找不到这些权重：\n" + "\n".join(lines) + ("\n" + "\n".join(near) if near else ""),
        steps=steps,
        paths=[(path, _tag(executor, "相对目录")) for path in dirs]
        + [(wf_path, "本机 · 工作流文件")],
        ai_prompt=(
            "我在用「听音画布」跑一份 ComfyUI 工作流，执行端报缺模型文件。\n\n"
            "执行端：%s（%s）\n%s\n工作流文件（本机）：%s\n"
            "缺的文件（节点.输入 = 值）：\n%s\n%s\n"
            "请告诉我：\n"
            "1. 每个文件的标准名称与获取途径（官方仓库 / HuggingFace / 网盘，给具体链接）；\n"
            "2. 放到执行端那台机器的 ComfyUI 安装目录下哪个子目录（按工作流里写的路径推出相对位置）；\n"
            "3. 如果只是写法不同（反斜杠 vs 斜杠、多了子目录），应该改成什么值；\n"
            "4. 找不到同名文件时，哪些替代权重能用、需要改哪些节点参数。"
            % (executor.get("base") or "（地址未知）",
               host_os.label(host_os.target_os(executor)) or "平台未探到",
               _scope(executor), wf_path,
               "\n".join("- " + line for line in lines),
               ("\n" + "\n".join("- " + line for line in near)) if near else "")))


def model_path_mismatch(rows: list[dict], executor: dict, wf_path: str) -> dict:
    """文件名对得上、只是写法不同（反斜杠 / 多一层子目录）：**不要**让人去下载。"""
    lines = ["%s.%s = %s → 执行端是 %s" % (row["node"], row["input"], row["value"], row["fix"])
             for row in rows[:10]]
    dirs = sorted({row["dir"] for row in rows if row.get("dir")})
    return item(
        "model_path_mismatch", "warn", "%d 个模型名写法与执行端不同（文件其实在）" % len(rows),
        "文件名一致，只是分隔符或子目录层级不一样；ComfyUI 按字面比对，第一次提交会被拒：\n"
        + "\n".join(lines),
        steps=[
            "不用下载：执行端本来就有这个文件，只是工作流里写成了另一种路径写法",
            "直接提交也可以：ComfyUI 拒绝后程序会按它列的候选清单改一次再提，事件里会写改了哪几处",
            "想彻底消掉这条：把本机 .env（或 data/model_maps.json 里该端点的改名表）的值改成"
            "上面「执行端是」那种写法",
            "改完回来点「重新检查」",
        ],
        paths=[(path, _tag(executor, "相对目录")) for path in dirs]
        + [(wf_path, "本机 · 工作流文件")],
        ai_prompt=(
            "我在用「听音画布」跑 ComfyUI 工作流。执行端（%s）有这个权重，但工作流里写的路径"
            "写法不同（反斜杠 vs 斜杠、或多了子目录），ComfyUI 报 Value not in list：\n%s\n"
            "工作流文件：%s\n\n%s\n请告诉我：1) 为什么两种写法在 ComfyUI 里不等价；"
            "2) 应该把映射改成哪个字符串（给准确值）；3) 改了会不会影响本机（%s）那台 ComfyUI。"
            % (executor.get("base") or "（地址未知）",
               "\n".join("- " + line for line in lines), wf_path, _scope(executor),
               host_os.label(host_os.LOCAL, "本机"))))


def required_missing(rows: list[dict], wf_path: str, writable: bool, executor: dict) -> dict:
    lines = ["%s（%s）.%s" % (row["node"], row["class_type"], row["input"]) for row in rows[:10]]
    where = _host(executor)
    return item(
        "required_missing", "error", "缺 %d 个必填输入" % len(rows),
        "节点类要求填写、图里没有、也没有默认值可补：\n" + "\n".join(lines),
        fixable=writable, fix_kind="auto" if writable else "guide",
        steps=(["点下面「一键修复」：给这些输入补上默认值并写回工作流文件（原文件先进回收目录）"]
               if writable else
               ["这条要求来自 %s 上那份节点声明（节点版本不同，必填项会不一样）" % where,
                "这条工作流是随程序发布的内置模板，不改文件；提交时只会补「声明里有默认值」和"
                "「空着合法的 autogrow 组」，这些补不了 —— 提交会报 Required input is missing",
                "要跑通：在 ComfyUI 里给这个节点填上/连上对应的输入，导出（API 格式）后"
                "导入成自己的应用；或换用与模板配套的节点版本"]),
        paths=[(wf_path, "本机 · 工作流文件")],
        ai_prompt=(
            "我的 ComfyUI 工作流提交时报「Required input is missing」，这些输入在节点声明里"
            "没有默认值：\n%s\n工作流文件（在本机，执行端是 %s）：%s\n\n请告诉我：1) 这些输入"
            "分别是什么用途、安全的填法是什么；2) 在 ComfyUI 界面里怎么给它们赋值并重新导出"
            "（API 格式）；3) 如果它们应该连到别的节点，正确的连线是什么。"
            % ("\n".join("- " + line for line in lines), where, wf_path)),
        action={"type": "fill_defaults"} if writable else {})


def placeholder_unmapped(rows: list[dict], wf_path: str) -> dict:
    lines = ["%s.%s = %s → .env 的 %s" % (r["node"], r["input"], r["value"], r["env"])
             for r in rows[:10]]
    names = sorted({r["value"] for r in rows})
    env_path = config.HOME_ROOT / ".env"
    return item(
        "placeholder_unmapped", "error", "模型名还是占位符（没配映射）",
        "这些值是模板占位符，本机 .env 里没配对应的真实文件名：\n" + "\n".join(lines),
        steps=[
            "打开程序数据目录下的 .env（下面给了路径），在 SIMPLE_MODEL_MAP 里加一行："
            "{\"占位符\":\"真实文件名.safetensors\"}",
            "h3-base-model / h3-text-encoder 这几个有专用键，见 .env 里的注释",
            "保存后不用重启，回这里点「重新检查」",
        ],
        paths=[(str(env_path), "本机 · .env"), (wf_path, "本机 · 工作流文件")],
        ai_prompt=(
            "我在用「听音画布」，工作流里的模型名是占位符，.env 里没配映射，所以提交会报错。\n\n"
            "占位符：%s\n工作流文件：%s\n.env 路径：%s\n%s\n\n"
            "请告诉我：1) SIMPLE_MODEL_MAP 的正确写法（给完整一行；JSON 里反斜杠要转义，"
            "建议统一写正斜杠，Windows 也认）；"
            "2) 我本机 ComfyUI 里这些模型实际叫什么、怎么查（/object_info 里对应输入）；"
            "3) 改完怎么验证映射生效。"
            % ("、".join(names), wf_path, env_path,
               host_os.prompt_scope(host_os.LOCAL, "本机（改的是本机这份 .env）"))))
