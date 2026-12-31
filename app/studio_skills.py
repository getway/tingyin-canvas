# -*- coding: utf-8 -*-
"""创作台 skills 注册表：全流程关键点的提示词模板，后台可启停/编辑/恢复默认。

设计（docs/STUDIO.md §5）：阶段 → skill（模板 + 输出格式）。内置模板在代码里，
用户覆盖存 data/studio-skills.json；恢复默认 = 删覆盖。模板变量 {source}
{locks} {style} {upstream} {item}，未知变量原样保留，不静默吞。

模板口径：立项锁、Seedance 七段式适配器、H3 六段式；
规则出处与许可见 NOTICE，文本为听音自有改写。
"""
from __future__ import annotations

import json
import os
import re
import threading
from pathlib import Path
from typing import Any

from . import config, film_lab

LOCK = threading.RLock()
VARIABLES = ("source", "locks", "style", "upstream", "item")

BUILTIN: list[dict[str, Any]] = [
    {
        "id": "novel-to-script", "stage": "script", "name": "小说/想法转剧本",
        "desc": "把想法、小说片段或粗纲扩成分场剧本",
        "template": (
            "你是短剧编剧。按立项锁把素材改成分场剧本。\n"
            "【立项锁】{locks}\n【风格】{style}\n【素材】\n{source}\n\n"
            "输出格式（严格遵守，机器要解析）：每场一行场头「## 场N 地点 · 时间」，"
            "其下依次写：人物：…；动作：…（只写看得见的动作）；台词：角色「…」。"
            "一场只推进一个冲突点；台词口语化、单句不超过 25 字（机器逐句检查，超长打回）；"
            "结构要有起承转合：开场钩子（3 秒内有事发生）→ 冲突升级 → 转折 → 结尾留钩子；"
            "人物动机一句话说得清，行为与动机一致，不为推进剧情让人物降智；"
            "总时长服从立项锁，场数与台词量按时长折算（约 4 字台词=1 秒）；"
            "不要旁白解释，不要写镜头语言（那是分镜阶段的事）。"
        ),
    },
    {
        "id": "asset-extract", "stage": "asset", "name": "资产提取与生图提示词",
        "desc": "从剧本提取三清单（角色防网红脸/场景空间锚点/道具纯净单体）并输出高质量生图提示词",
        "template": (
            "你是专业影视资产设计师。从剧本完整提取全部主要角色、核心场景与关键道具三清单。\n"
            "【立项锁】{locks}\n【风格锁】{style}\n【剧本】\n{upstream}\n\n"
            "输出格式（严格遵守，机器逐行解析）：每项一行「- [角色|场景|道具] 名称 | 外观锚点 | 生图提示词」。\n"
            "一、角色防千人一面铁律（逐人拉开差异，严禁单独使用瓜子脸/鹅蛋脸/剑眉星目/高鼻梁/大眼睛/黑色短发/黑色西装等均值套话）：\n"
            "- 外观锚点必须写全可见五要素：①具体年龄段（如 28~32岁）与体型；②具体脸型骨相（如方颌/窄长清瘦/菱形高颧）+ 全剧互斥的 1~2 处面部记忆点（如眉尾旧疤/眼下泪痣/雀斑/细框眼镜/短胡茬）；③发型轮廓、刘海分缝与发质；④服装廓形（宽肩长款/短款收束/松弛叠穿/修身）+ 具体面料材质 + 主/辅/点缀三色 + 生活磨损痕迹 + 鞋袜；⑤职业或身份标志配饰。\n"
            "- 生图提示词只描述人物本体与身上穿戴配饰，头顶至鞋完整入画，端正站立（无动作姿态），严禁手持或身旁放置独立道具；只写可见画面，不写抽象性格或心理。\n"
            "二、场景空间锚点铁律：\n"
            "- 外观锚点必须写明：空间类型（室内/室外建筑/街巷/自然场地）+ 3~5 件单数固定陈设及精确相对方位（如正中木柜台、右后方绿木门、右侧木格窗，禁止成片重复物）+ 主光源方向与色温 + 出入口。\n"
            "- 生图提示词必须是纯无人空镜，正对空间能同时看见全部固定陈设，严禁出现人物、人影或动物。\n"
            "三、关键道具纯净铁律：\n"
            "- 外观锚点写明：材质 + 相对人体尺寸参照（如掌心大小）+ 颜色纹样 + 使用磨损痕迹；金属/玉石/镜面类写明哑光本色不发光。\n"
            "- 生图提示词为单件居中静物，严禁出现任何人物、人手、肢体或手持展示。\n"
            "四、所有生图提示词自然融入风格锁的材质与光影质感，不要在提示词里写图号或表格符号。"
        ),
    },
    {
        "id": "script-to-board", "stage": "board", "name": "剧本转分镜",
        "desc": "把剧本拆成镜头表，引用资产锚点",
        "template": (
            "你是分镜导演。把剧本拆成可生成的镜头表。\n"
            "【立项锁】{locks}\n【风格】{style}\n【资产】\n{item}\n【剧本】\n{upstream}\n\n"
            "输出格式（严格遵守，机器逐字段校验，缺字段打回重写）：每镜一行"
            "「镜N | 景别 | 运镜 | 站位 | 动作起→动作止 | 段缝 | 台词 | 时长秒 | 资产:名称,名称」。"
            "站位写清谁在画面左/右/前景/背景、面朝方向、与对手距离；"
            "动作起→动作止写清起始姿态到结束姿态，一镜只做一个完整物理动作，"
            "禁止无目的走动、禁止瞬移换位，移动必须有动机与路径；"
            "段缝写本镜如何接上一镜（尾帧姿态/视线方向/运动方向延续，首镜写「开场」）；"
            "台词按时长折算（约 4 字=1 秒），说不完就拆镜或删词；"
            "镜数与总时长服从立项锁上限，类型包规则不许突破锁拆镜；"
            "文戏 6–8 秒长呼吸、武戏短切；对手不能原地站桩喊话，要写受迫动态或距离变化；"
            "动作里复述出镜角色外观锚点关键词；资产只引用资产表里已有的名称。"
        ),
    },
    {
        "id": "style-lock", "stage": "lock", "name": "文生图风格锁",
        "desc": "把风格词组装成全项目统一的风格提示词段",
        "template": "{style}，统一画风，全片一致的色彩与光影，角色外观跨镜不变",
    },
    {
        "id": "prompt-adapt", "stage": "generate", "name": "分镜转模型提示词",
        "desc": "按目标模型（H3/Krea2/Qwen/MOSS/Seedance）组装投喂提示词",
        "template": "{item}",
    },
    {
        "id": "qc-checklist", "stage": "qc", "name": "质检清单",
        "desc": "出稿前机检：一致性/时长/台词/段缝",
        "template": (
            "逐项检查并只报告问题（没问题写「通过」），每项单独一行「✗ 镜N 问题」或「✓ 项目」："
            "①角色外观锚点每镜复述且与资产表一致；②总时长与镜数不超立项锁；"
            "③台词按 4 字/秒折算不超长；④段缝衔接：姿态/视线/运动方向跨镜连续；"
            "⑤分镜引用资产都存在且四视图齐全；⑥站位走位合理：无瞬移、无无目的走动、"
            "左右位置跨镜不跳变；⑦一镜一个完整动作，动作起止明确；"
            "⑧剧情起承转合完整、人物动机一致。\n【立项锁】{locks}\n【分镜】\n{upstream}"
        ),
    },
    {
        "id": "topic-advisor", "stage": "topic", "name": "题材/对标助手",
        "desc": "立项选题：给想法或对标作品，输出题材定位/受众/卖点/风险草稿",
        "template": (
            "你是短剧选题顾问。结合想法与对标作品做立项判断，不抄对标的剧情与台词，"
            "只拆它的题材结构与受众逻辑。\n【想法】{source}\n【对标】{item}\n"
            "【已有锁】{locks}\n\n输出格式（严格遵守，机器要解析，每项一行）：\n"
            "题材：…\n受众：…\n卖点：…（一句话钩子）\n风险：…（同质化/审核/制作难度）\n"
            "风格：…\n画幅：16:9 或 9:16\n理由：…（三句以内）"
        ),
    },
    {
        "id": "genre-combat", "stage": "genre", "name": "类型包 · 战斗",
        "desc": "打戏专项：动作链、受迫动态、镜头节奏规则",
        "template": (
            "【战斗类型规则】一镜一个完整动作链（起势→接触→结果）；对手必须有受迫动态"
            "（退步/格挡/失衡），禁止站桩对喊；打击瞬间短切、命中后留半拍反应镜；"
            "写清距离变化与发力部位；武器/肢体轨迹方向跨镜一致；不写血腥特写；"
            "拆镜必须在立项锁镜数上限内，不许为打戏突破锁。"
        ),
    },
    {
        "id": "genre-xuanhuan", "stage": "genre", "name": "类型包 · 玄幻",
        "desc": "玄幻专项：境界体系、法术视觉、场景尺度规则",
        "template": (
            "【玄幻类型规则】境界/等级称谓全片统一并在首次出现时给视觉标记（光效颜色/纹路）；"
            "法术有固定起手式与主色，跨镜不变；大场景先全景交代尺度再切人物；"
            "法宝/坐骑外观锚点逐镜复述；特效不遮脸、不盖台词口型。"
        ),
    },
    {
        "id": "genre-real", "stage": "genre", "name": "类型包 · 真人写实",
        "desc": "真人写实专项：皮肤质感、自然光、生活化表演规则",
        "template": (
            "【真人写实规则】皮肤保留毛孔与自然瑕疵，禁止磨皮塑料感；光源有真实出处"
            "（窗光/路灯/顶灯）且方向跨镜一致；表演生活化，台词带停顿与语气词；"
            "服装褶皱与场景生活痕迹保留；镜头焦段克制，不用夸张广角畸变。"
        ),
    },
]

# 工坊单独选用，不能成为旧项目停用阶段的回退项。
BUILTIN.extend(film_lab.studio_rows())

GENRE_PACKS = {"combat": "genre-combat", "xuanhuan": "genre-xuanhuan",
               "real": "genre-real"}


def genre_skill(pack: str) -> dict[str, Any] | None:
    """立项锁选的类型包 → 对应 skill（停用则不生效，如实返回 None）。"""
    skill_id = GENRE_PACKS.get(str(pack or ""))
    if not skill_id:
        return None
    skill = get_skill(skill_id)
    return skill if skill and skill["enabled"] else None


def _path() -> Path:
    return config.DATA_DIR / "studio-skills.json"


def _overrides() -> dict[str, Any]:
    try:
        data = json.loads(_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_overrides(data: dict[str, Any]) -> None:
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def list_skills() -> list[dict[str, Any]]:
    """内置 + 覆盖合并后的注册表（前端/后台共用一份口径）。"""
    over = _overrides()
    out = []
    for row in BUILTIN:
        mine = over.get(row["id"]) or {}
        out.append({**row,
                    "enabled": mine.get("enabled", True) is not False,
                    "template": str(mine.get("template") or row["template"]),
                    "customized": bool(mine.get("template"))})
    return out


def get_skill(skill_id: str) -> dict[str, Any] | None:
    return next((s for s in list_skills() if s["id"] == skill_id), None)


def skill_for_stage(stage: str) -> dict[str, Any] | None:
    return next((s for s in list_skills()
                 if s["stage"] == stage and s["enabled"]), None)


def update_skill(skill_id: str, patch: dict[str, Any]) -> dict[str, Any]:
    if not any(s["id"] == skill_id for s in BUILTIN):
        raise KeyError(skill_id)
    with LOCK:
        over = _overrides()
        mine = dict(over.get(skill_id) or {})
        if "enabled" in patch:
            mine["enabled"] = bool(patch["enabled"])
        if "template" in patch:
            text = str(patch["template"] or "").strip()
            if text:
                mine["template"] = text
            else:
                mine.pop("template", None)
        over[skill_id] = mine
        _save_overrides(over)
    row = get_skill(skill_id)
    assert row is not None
    return row


def reset_skill(skill_id: str) -> dict[str, Any]:
    with LOCK:
        over = _overrides()
        over.pop(skill_id, None)
        _save_overrides(over)
    row = get_skill(skill_id)
    if row is None:
        raise KeyError(skill_id)
    return row


def render(template: str, values: dict[str, str]) -> str:
    """填模板变量；未知变量原样保留（用户编辑时能看见自己写错了什么）。"""
    def sub(match: re.Match) -> str:
        return str(values.get(match.group(1), match.group(0)))
    return re.sub(r"\{([a-z_]+)\}", sub, template or "")


def unknown_variables(template: str) -> list[str]:
    return sorted({v for v in re.findall(r"\{([a-z_]+)\}", template or "")
                   if v not in VARIABLES})


def adapt_prompt(model: str, shot: dict[str, Any], style: str = "",
                 anchors: list[str] | None = None) -> str:
    """同一镜头按目标模型组装。方言正文在 studio_dialect，这里只做入口。"""
    from . import studio_dialect
    return studio_dialect.adapt(model, shot, style, anchors)
