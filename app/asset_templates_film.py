# -*- coding: utf-8 -*-
# hardcode-audit: data-layer —— 大制作人物多视图模板的提示词/词表是数据，审计跳过
"""大制作人物多视图模板（影视设定板 / 分项框架 / 换装 / 系列变体 / 英文 model sheet）。

来源与提炼
----------
从听音画布三个大制作项目里出现频率最高、最稳的「人物多视图」写法提炼
（三个本地复刻画布的节点与提示词逐个读过）：

  * 《长安异闻录 第三卷｜惊夜》：2×2 四宫格设定板（左上头部正面 /
    右上头部 3/4 侧面 / 左下全身背面 / 右下全身 3/4 正面，右下角人脸
    弱化只展服装）——画布里用了十几次的主力版式；另有分项写法的
    「人物资产提示词框架」、图1 锁脸 + 图2 换装的长写法，以及
    「给角色换成 XX，人物面部特征不变，四宫格布局不变，右下角人脸
    模糊不变」的系列变体。
  * 《古人开麦特别篇〈过来人〉》：英文 model sheet / turnaround
    四格写法（左上大特写 + 正 / 3/4 / 侧三个全身，暖灰影棚）。
  * 《剧情类 AI-MV〈醉拳〉》：画布节点无文本提示词，只提供「多视图
    当镜头统一资产」的用法，不单独出模板。

字段沿用 asset_templates 的占位符约定（fields + placeholder_tokens），
由 `asset_templates.render()` 统一替换；本模块只放数据，不 import 业务。
"""
from __future__ import annotations

from typing import Any

# 影视定妆类风格选项（多视图模板的「风格」字段共用）
_STYLES: list[dict] = [
    {"id": "studio", "label": "影视定妆 · 写实影棚",
     "prompt": "写实摄影，超清细节，真实皮肤质感，影棚人像，电影级服化道"},
    {"id": "film", "label": "电影剧照感",
     "prompt": "电影剧照级写实摄影，柔和自然光，真实皮肤纹理与毛孔，细腻胶片颗粒"},
    {"id": "drama", "label": "古装剧定妆照",
     "prompt": "真人古装影视剧定妆照质感，电影级服化道，真实织物与刺绣细节"},
    {"id": "3d", "label": "3D 次世代",
     "prompt": "3D 次世代游戏角色资产，PBR 材质，细腻建模，全局光照"},
]

# 时代语境：设定板的「不串朝代」开关
_ERAS: list[dict] = [
    {"id": "any", "label": "按人物描述（不限朝代）",
     "prompt": "时代按人物描述来，服化道真实考据，不串朝代"},
    {"id": "tang", "label": "盛唐（开元天宝）",
     "prompt": "盛唐开元天宝年间，历史考据的唐代服化道，真实唐代织物与妆发"},
    {"id": "song", "label": "宋代",
     "prompt": "宋代，历史考据的宋代服化道，素雅克制"},
    {"id": "ming", "label": "明代", "prompt": "明代，历史考据的明代服化道"},
    {"id": "modern", "label": "现代", "prompt": "现代都市，当代真实穿着"},
]

_EN_STYLES: list[dict] = [
    {"id": "cinematic", "label": "Cinematic photorealistic",
     "prompt": "Cinematic photorealistic, shot on a cinema camera, 8k, hyperrealistic, "
               "not an illustration, not a painting, not a 3D render"},
    {"id": "studio", "label": "Neutral studio",
     "prompt": "Photorealistic studio character reference sheet, soft even studio lighting"},
]

# ------------------------------------------------------------------ 1. 四宫格设定板
_FOUR_PANEL_BODY = (
    "一张人物设定板（2×2 四宫格），单一画面四格固定：左上头部正面（清晰面部特写）、"
    "右上头部 3/4 侧面、左下全身背面、右下全身 3/4 正面。\n"
    "四格必须是同一个人物：脸型、年龄感、发型、发色、服装结构、腰带、鞋子、配饰"
    "与整体气质严格一致。\n"
    "人物设定：{人物描述}\n"
    "时代语境：{时代语境}\n"
    "风格：{风格}\n"
    "画面规格：浅灰底、灰色通用模板、干净克制的设定板风格。上方两张头部最清晰，"
    "重点刻画面部特征；右下全身 3/4 正面的人物面部弱化处理（可无脸、柔和模糊或遮挡），"
    "只用于展示服装与站姿。不要增加额外视图，不要加多余文字、标签，不要做成海报。"
)

_FOUR_PANEL_NEGATIVE = (
    "多个不同角色，四格人脸不一致，五官漂移，服装变化，右下角面部清晰，多余视图，"
    "分格边框，白色过曝背景，彩色背景，杂乱背景，海报排版，字幕文字，标签，水印，"
    "畸形手指，多余肢体，脸部崩坏，低质量，模糊，噪点"
)

# ------------------------------------------------------------------ 2. 人物资产分项框架
_ASSET_FRAMEWORK_BODY = (
    "【资产类型】\n人物资产｜{人物身份}\n\n"
    "【时代背景】\n{时代背景}\n\n"
    "【人物身份】\n{人物身份}\n\n"
    "【人物外貌】\n{人物外貌}\n\n"
    "【服装设定】\n{服装设定}\n\n"
    "【人物气质】\n{人物气质}\n\n"
    "【资产构图】\n16:9 横向角色设定图。一张画面包含同一人物的四种展示：\n"
    "左侧：面部正面近特写。\n右上：面部三分之四侧面。\n"
    "右下：完整正面全身。\n左下：完整背面全身。\n"
    "所有视角必须是同一个人物，保持相同面容、发髻、衣服、配饰和体型；"
    "人物完整全身展示时，头顶和鞋底不能被裁切。\n\n"
    "【背景要求】\n统一浅灰色摄影棚背景。背景干净，没有家具、建筑或其他人物。"
    "真实人物站立阴影。\n\n"
    "【摄影与光线】\n{风格}。自然柔和的摄影棚光照。真实皮肤纹理、毛孔与皱纹细节。"
    "服装纹理清晰。不使用夸张美颜，不使用强烈舞台灯光。\n\n"
    "【画面风格】\n超写实真人演员。历史题材影视角色定妆照。真实摄影机拍摄质感。"
    "自然肤色和身体比例。电影级细节。不是绘画、插画或三维建模。\n\n"
    "【负面约束】\n{负面约束}\n\n"
    "【最终目标】\n制作一张能够直接用于后续 AI 视频人物身份绑定的标准人物资产图："
    "人物真实、身份明确、服饰准确、四视角一致，达到真人影视剧定妆照级别。"
)

_DEFAULT_BAN = (
    "不要卡通，不要插画，不要游戏角色，不要塑料皮肤，不要蜡像脸，不要过度磨皮，"
    "不要脸部畸形，不要手指畸形，不要多余肢体，不要人物换脸，不要错误朝代服装，"
    "不要复杂背景，不要文字标签。"
)

# ------------------------------------------------------------------ 3. 多视图换装
_REDRESS_BODY = (
    "以 {{Image 1}} 为唯一角色与版式参考，以 {{Image 2}} 为服装、配色及头饰参考，"
    "为 {{Image 1}} 中的同一角色完成一次自然、合身的多视图整体换装。\n\n"
    "【角色锁定】严格保留 {{Image 1}} 角色的脸型、五官比例、眼型、鼻型、唇形、肤色、"
    "年龄感与人物气质；不得用 {{Image 2}} 人物的面容替换；四个视角必须是同一名角色，"
    "发色、体型与头身比例保持一致。\n\n"
    "【换装要求】将 {{Image 1}} 原有服装与头饰完整替换为：{新造型描述}。"
    "严格继承参考造型的款式、剪裁、配色、纹样、刺绣、层叠关系与头饰结构，"
    "不重新设计，不遗漏。服装必须具有真实可穿着的结构：丝绸内衬、织锦提花、"
    "纱罗外层、手工刺绣、细致滚边与自然缝线；不同面料有明确厚薄、重量、透光与"
    "垂坠差异；服装随身体体积、姿势与重力形成自然褶皱。精美华丽但不过度堆砌。\n\n"
    "【四宫格构图】严格锁定 {{Image 1}} 的版式：{版式说明}。左上与右上两张面部必须"
    "清晰，重点刻画五官与新头饰；左下全身背面合理延续同一件服装的背面剪裁，"
    "不把正面纹样复制到背面；右下全身 3/4 正面展示整体廓形，其面部做自然柔和的"
    "模糊处理（只模糊脸部，不模糊头饰、服装与身体）。\n\n"
    "【摄影与背景】统一纯净浅灰摄影棚背景；柔和自然棚拍照明；真实皮肤质感、"
    "织物纹理与刺绣细节；真人古装影视剧定妆照质感，写实摄影，不是插画、游戏建模"
    "或概念图。\n\n"
    "【严格禁止】改变 {{Image 1}} 角色身份；改变四宫格布局；混用两张参考图的人脸；"
    "右下角面部清晰；其他三格面部模糊；出现道具、扇子、额外人物；服装结构畸变、"
    "袖子数量错误；过度仙侠化、塑料材质、夸张光效；文字、标签与水印。"
)

_REDRESS_NEGATIVE = (
    "不同角色，换脸，五官漂移，两张参考图面容混用，四格人脸不一致，改变四宫格布局，"
    "右下角面部清晰，其他格面部模糊，服装结构畸变，袖子数量错误，多余道具，扇子，"
    "琵琶，额外人物，过度仙侠化，塑料材质，夸张光效，文字，标签，水印，畸形手指，"
    "多余肢体"
)

# ------------------------------------------------------------------ 4. 同角色系列变体
_VARIANT_BODY = (
    "以 {{Image 1}} 为角色与版式基准：把角色的服装与状态调整为：{新服装或状态}。\n"
    "严格保留{保留项}不变：同一张脸、同一发型基础与发色、同一体型与站姿；"
    "四宫格布局与各格景别完全不变，右下角全身 3/4 正面的人脸保持原有模糊处理，"
    "其他三格面部保持清晰。\n"
    "新服装要像真实穿在角色身上：适合其体型与姿势，衣料随身体形成自然褶皱与垂坠；"
    "符合角色所处时代与身份。\n"
    "整体为浅灰底、干净克制的通用设定板风格，柔和平滑影棚光，真实皮肤与布料纹理。\n"
    "不要改变人物身份与长相，不要改变四宫格结构，不要新增视图，不要文字、标签与水印。"
)

_VARIANT_NEGATIVE = (
    "人物换脸，面部特征改变，发型大幅变化，改变四宫格布局，右下角人脸变清晰，"
    "其他格人脸模糊，多余视图，现代服饰元素，服装畸变，文字，标签，水印，"
    "畸形手指，多余肢体，低质量，模糊"
)

# ------------------------------------------------------------------ 5. 英文 model sheet
_EN_BODY = (
    "Ultra-photorealistic cinematic character reference sheet (model sheet / turnaround), "
    "arranged as four clean, evenly spaced panels on a seamless neutral warm-gray studio "
    "background: top-left a large high-resolution frontal head-and-shoulders portrait, "
    "top-right full-body standing front view, bottom-left full-body three-quarter view, "
    "bottom-right full-body profile side view. The SAME character in every panel with "
    "identical face, hair and outfit; every view clearly shows the head; consistent "
    "proportions across all four views.\n\n"
    "Subject and costume: {Subject}\n\n"
    "Style: {风格}. Realistic skin texture and pores, realistic fabric weave, natural soft "
    "studio lighting, shallow depth of field on the head portrait.\n"
    "No text, no watermark, no labels, no captions, no extra characters, no border lines, "
    "consistent face and proportions across all four views."
)

_EN_NEGATIVE = (
    "different characters in each panel, inconsistent face, changing hairstyle, changing "
    "outfit, extra panels, text, watermark, labels, captions, border lines, illustration, "
    "painting, 3D render, cartoon, deformed hands, extra limbs, blurry, low quality"
)

FILM_TEMPLATES: list[dict[str, Any]] = [
    {
        "id": "film-four-panel-sheet",
        "name": "影视定妆 · 四宫格人物设定板",
        "desc": "大制作同款 2×2 四宫格：左上正脸特写 / 右上 3/4 侧脸 / 左下背面全身 / 右下 3/4 正面全身（面部弱化只展服装）。浅灰底、干净克制，一张图锁住脸和全身行头。",
        "kind": "image", "category": "人物",
        "tags": ["人物/四视图", "人物/设定板", "影视/定妆", "模板"], "icon": "▦",
        "fields": [
            {"key": "人物描述", "label": "人物描述", "type": "textarea", "required": True,
             "placeholder": "例：盛唐开元年间洛阳药铺少女，十六七岁，鹅蛋脸、杏眼，乌黑双髻，"
                            "米白交领短袄配浅绿半臂、深色布腰带与布鞋",
             "hint": "写清年龄、脸型、发型、服装结构、配色与配饰；四格靠这段保持一致。"},
            {"key": "时代语境", "label": "时代语境", "type": "select", "required": False,
             "options": _ERAS, "hint": "限定服化道朝代，不选默认按人物描述"},
            {"key": "风格", "label": "风格", "type": "select", "required": False,
             "options": _STYLES, "hint": "定妆照质感，不选默认影视写实影棚"},
        ],
        "prompt_template": _FOUR_PANEL_BODY, "negative_prompt": _FOUR_PANEL_NEGATIVE,
        "defaults": {"时代语境": _ERAS[0]["prompt"], "风格": _STYLES[0]["prompt"]},
        "params": {"width": 2048, "height": 1152, "aspect": "16:9", "megapixels": None},
        "placeholder_tokens": ["人物描述", "时代语境", "风格"],
    },
    {
        "id": "film-asset-framework",
        "name": "人物资产 · 分项框架（时代/身份/外貌/服装/气质）",
        "desc": "大制作里的「人物资产提示词框架」：按项填空，自带 16:9 四视角构图（左侧正脸特写 / 右上 3/4 侧脸 / 右下正面全身 / 左下背面全身）、摄影光线与负面约束，产 AI 视频身份绑定用的标准资产图。",
        "kind": "image", "category": "人物",
        "tags": ["人物/资产卡", "人物/四视角", "影视/定妆", "模板"], "icon": "▣",
        "fields": [
            {"key": "时代背景", "label": "时代背景", "type": "textarea", "required": True,
             "placeholder": "例：盛唐开元年间，洛阳城普通商户人物。",
             "hint": "朝代 + 地域 + 社会阶层；决定服化道考据方向。"},
            {"key": "人物身份", "label": "人物身份", "type": "textarea", "required": True,
             "placeholder": "例：刘信七，四十五岁左右的中年男性，家境尚可的普通商人，"
                            "长期生活于洛阳市井，不是官员，也不是武将。",
             "hint": "姓名 + 年龄 + 职业/身份 + 生活状态。"},
            {"key": "人物外貌", "label": "人物外貌", "type": "textarea", "required": True,
             "placeholder": "例：典型东亚中年男性面容，五官真实自然；脸型偏长、眉骨清晰、"
                            "眼角有细纹，细髭短须，黑发夹少量灰丝梳成发髻，体型中等、肩背略宽。",
             "hint": "脸型五官、发型胡须、体型比例——后续视频锁脸就看这段。"},
            {"key": "服装设定", "label": "服装设定", "type": "textarea", "required": True,
             "placeholder": "例：深紫褐色唐代交领长袍、深蓝内衫、深色布腰带、深褐色布靴；"
                            "棉麻与丝麻混纺，有自然褶皱与穿着痕迹，讲究但不过分华丽。",
             "hint": "款式 + 颜色 + 面料 + 穿着痕迹 + 身份禁区（不穿错朝代/不仙侠）。"},
            {"key": "人物气质", "label": "人物气质", "type": "input", "required": False,
             "placeholder": "例：沉稳、谨慎，有普通商人的生活气息，表情自然克制"},
            {"key": "风格", "label": "风格", "type": "select", "required": False,
             "options": _STYLES},
            {"key": "负面约束", "label": "负面约束", "type": "textarea", "required": False,
             "placeholder": "不要卡通、不要插画、不要换脸……"},
        ],
        "prompt_template": _ASSET_FRAMEWORK_BODY, "negative_prompt": "{负面约束}",
        "defaults": {"人物气质": "沉稳、谨慎，有真实生活气息，不是偶像剧角色，表情自然克制。",
                     "风格": _STYLES[2]["prompt"], "负面约束": _DEFAULT_BAN},
        "params": {"width": 2048, "height": 1152, "aspect": "16:9", "megapixels": None},
        "placeholder_tokens": ["时代背景", "人物身份", "人物外貌", "服装设定",
                               "人物气质", "风格", "负面约束"],
    },
    {
        "id": "film-redress-multiview",
        "name": "多视图换装 · 锁脸换整套造型（图1角色 + 图2服装）",
        "desc": "大制作经典换装写法：图1 锁人物身份与四宫格版式，图2 只做服装/头饰参考；四个视角同步换装，背面结构合理延续，右下角人脸保持模糊。",
        "kind": "image", "category": "人物",
        "tags": ["人物/四视图", "人物/换装", "影视/戏服", "模板"], "icon": "◧",
        "fields": [
            {"key": "新造型描述", "label": "新造型描述", "type": "textarea", "required": True,
             "placeholder": "例：翠鸟主题盛唐戏班演出服：孔雀青、翠蓝、青碧、月白与浅金配色，"
                            "双层广袖、轻透纱罗、修长披帛、层叠长裙、精致腰饰，翠鸟羽翎头饰。",
             "hint": "写款式、配色、面料、纹样与头饰；图2 服装图负责具体样子。"},
            {"key": "版式说明", "label": "版式说明", "type": "input", "required": False,
             "placeholder": "左上头部正面、右上 3/4 侧面、左下全身背面、右下 3/4 正面（右下角面部模糊）"},
        ],
        "prompt_template": _REDRESS_BODY, "negative_prompt": _REDRESS_NEGATIVE,
        "defaults": {"版式说明": "左上头部正面、右上头部 3/4 侧面、左下全身背面、"
                                 "右下全身 3/4 正面（右下角面部模糊）"},
        "params": {"width": 2048, "height": 1152, "aspect": "16:9", "megapixels": None},
        "placeholder_tokens": ["新造型描述", "版式说明"],
    },
    {
        "id": "film-variant-costume",
        "name": "同角色系列变体 · 一句话换服（四宫格不变）",
        "desc": "大制作批量产系列资产的办法：同一张四宫格设定板只改服装或状态（囚服 / 丧服 / 日常服 / 戏服 / 贵气装），一句话出变体，脸、发型与版式不动。",
        "kind": "image", "category": "人物",
        "tags": ["人物/四视图", "人物/变体", "影视/定妆", "模板"], "icon": "◨",
        "fields": [
            {"key": "新服装或状态", "label": "新服装或状态", "type": "textarea",
             "required": True,
             "placeholder": "例：唐朝吊丧的素白麻衣丧服；或「囚服，憔悴，头发略微凌乱」；"
                            "或「墨绿、松针绿、浅金主色的仙鹤纹戏班男戏服（不要龙纹）」",
             "hint": "一次只改服装/状态；想改脸或版式请用四宫格模板重出。"},
            {"key": "保留项", "label": "保留项", "type": "input", "required": False},
        ],
        "prompt_template": _VARIANT_BODY, "negative_prompt": _VARIANT_NEGATIVE,
        "defaults": {"保留项": "人物面部特征、体型、四宫格布局与右下角人脸模糊"},
        "params": {"width": 2048, "height": 1152, "aspect": "16:9", "megapixels": None},
        "placeholder_tokens": ["新服装或状态", "保留项"],
    },
    {
        "id": "film-model-sheet-en",
        "name": "Model Sheet · 英文影视四格 turnaround",
        "desc": "大制作《古人开麦·过来人》同款英文 model sheet 提示词：左上大特写 + 三个全身（正 / 3/4 / 侧）。建议 Subject 用英文写外貌与服装（与中文版互为备份）。",
        "kind": "image", "category": "人物",
        "tags": ["人物/四视图", "人物/turnaround", "英文提示词", "模板"], "icon": "▥",
        "fields": [
            {"key": "Subject", "label": "Subject（英文写外貌与服装）",
             "type": "textarea", "required": True,
             "placeholder": "Example: a young, cold, vengeful king in his mid-20s, lean and wiry, "
                            "sharp narrow jaw, piercing hawk-like eyes, thin black goatee, black "
                            "hair in a topknot with a plain wooden hairpin, coarse dark "
                            "indigo-blue hempen robe, rough cloth sash, worn leather bracers, "
                            "plain bronze short sword at his back, calm and menacing expression",
             "hint": "写年龄、脸型五官、发型、服装结构、材质与气质；英文更贴英文模型。"},
            {"key": "风格", "label": "Style", "type": "select", "required": False,
             "options": _EN_STYLES},
        ],
        "prompt_template": _EN_BODY, "negative_prompt": _EN_NEGATIVE,
        "defaults": {"风格": _EN_STYLES[0]["prompt"]},
        "params": {"width": 2048, "height": 1152, "aspect": "16:9", "megapixels": None},
        "placeholder_tokens": ["Subject", "风格"],
    },
]
