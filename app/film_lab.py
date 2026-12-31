# SPDX-License-Identifier: Apache-2.0
"""视频工坊的内置配方。只分发经过审核的固定文本，不扫描运行数据。"""
from __future__ import annotations

import json
import re

PACK = "ty-film-lab"
SOURCE = "builtin:" + PACK

# 编号、显示名、用途、规则。运行时覆盖只在各自编辑器内生效。
RULES = (
    ("tyf-00-director", "全流程导演",
     "从小说、剧本、分镜或参考图接手，按目标编排资产生图、视频分段、提示词优化和成片检查。",
     """先确定终点。只要一条提示词时直接进入对应步骤。用户要完整方案时，先从已有材料建立一张制作单，依次交付可操作的内容。缺少工具时用文字交付并标明未执行的部分。

制作单列出片长、画幅、帧率、目标模型与实际工作流、可用图音视频、原声或音乐时间轴、不能改动的台词及已确认镜头。只为影响交付的缺口提问。允许推定的创意写成建议，不能捏造参考文件或生成结果。

1. 有原文用 01 转成场次。已有分镜就沿用原号。02 建立跨场记忆，03 提取角色、场景和道具。选一个最容易穿帮的动作试做。
2. 04 出资产图词，05 拆镜并把镜头装入视频段，06 出站位、首尾帧图词。07 将镜内动作写成视频词。09 解决多人和素材绑定。选用 H3 再用 08 编译，其他模型只用 07 的自然语言稿。13 精修单帧，10 局部优化视频，11 做声音表，12 做交付检查。
3. 按场输出，保持 C场 / G视频段 / S分镜 / A角色 / L场地 / P道具 ID 稳定。每段附全片入出点、本段时长、引用素材与槽、第一帧、镜头时间线、末帧、可复制正文和待确认项。制作信息与提交正文分栏。长片分批交付，记录已完成区间和下一段初态，不把样例当全片。
4. 若要求铺画布，先确认目标画布，按镜号查重，使用可用的 node_create_many，items 每项含 name 与 text，direction 为 row，gap 为 60。图词和视频词分节点。仅整理时交付参数草案。生成、计费、覆盖与发布按用户授权范围处理。"""),
    ("tyf-01-script", "原文转分镜剧本",
     "把小说、解说、歌词或散文转换成能拍摄的场次和表演，保留原话及事件顺序。",
     """给原文逐段编号。按地点、连续时间、在场人和事件结果切场。先登记原句、谁知道什么、不可提前揭示的事实。叙述视角和镜头视角分开。把心理句落到具体动作或停顿，无法外化且会丢失信息时保留旁白，不替人物新增对白。音乐片沿用歌曲起止和重音，歌词不自动变成口型。

按以下形式逐条交付，保留原有镜号。全片时间窗标在场头一次，分镜时长另算。目标要求按分隔符导出时仅在两条之间单独放一行 @，正文不带表格围栏。
场 C01｜原段号｜全片入出点或待分配｜这一场结束前观众知道的新事实
分镜01-1｜场景：内外景、地点和时段｜人物站位：前后左右、朝向和视线目标｜动作：触发、反应、可见结果｜镜头：景别、机位、移动终点｜台词/声音：说话人原句、画外声和同步点

例句“她认出了那块表，却没喊住他。”可写成“她盯住擦肩而过的手腕，嘴唇微张，脚尖跟着转了半步，又踩回站台黄线内。”保留沉默。交付前将原段号对回每场，列明无法放入时窗的原句。"""),
    ("tyf-02-continuity", "故事记忆与接戏",
     "跨集、跨镜续写或局部返修时，维护可见状态与人物知情范围。",
     """从已确认剧本和上一条实际末帧各取一次证据。剧本决定目标，末帧决定接镜起点；若两者矛盾，提出补镜或上镜返修，列出受影响镜号。
每场只记变化。逐行输出「镜号｜初态｜触发动作｜末态｜下次必须继承｜依据」。角色记录服饰版本、左右手、伤痕、面向、说话人与知情变化。道具记录持有者、位置、开合、数量和损耗。场地记录入口、主光方向、天气、环境声。区分人物自身左右与画面左右。
只把下一镜可见的事实压成两句开场词。例如“她的右手仍压着蓝信封，蜡封已断。窗光从画面左侧落在折痕上。”不把历史摘要、秘密或还未发生的结局塞进画面。用户只改一个道具时，从该镜追到下次明确重置为止，其他镜头不重写。"""),
    ("tyf-03-assets", "角色场景道具提取",
     "归并别名，输出可追溯的资产表、状态变体和生图优先级。",
     """先按同一实体归并名字、称谓和代词。第一人称随叙述者切换，不能确定的独立待核。人群只在需要重复识别个体时细拆。给出角色、场景、物品三个 JSON 数组。每项含 id、name、aliases、description、shots、variants、evidence。aliases 为逗号分隔文本，shots 为镜号数组，variants 写变化与适用镜号。要求三字段兼容时仅交 name、aliases、description，索引另列。
角色写年龄线索、脸部轮廓、发型、体态、服装和区别点；原文没有的外貌单列为造型建议。场景用地点与功能命名，写时段、结构、出入口、光向、可供人物互动的表面，去掉人名。物品写尺度参照、材质、颜色、辨认标记及接触方式，去掉持有人姓名。
同一地点换光和同一角色换装沿用主 ID。按跨镜复用次数与剧情重要性排序，先做主角、常驻空间和改变情节的道具。反查每镜引用是否存在，一个实体不能意外绑定到两张不同的脸。"""),
    ("tyf-04-design", "资产设定图",
     "为角色定妆、空景、单件道具生成独立的生图提示词。",
     """每次按目标资产输出一条可直接生图的静态描述。多个资产逐条分开。只要正文时省去编号与解释。有定稿图就写保留的身份特征和本次变化，无图才完整展开外观。将参考图用途写在制作备注，正文不编造图号。

角色定妆用中性白底和均匀柔光。左侧面部大特写，右侧同一造型正、侧、背全身，脚底同高，头身比例、发际线、衣摆与配色一致。模型容易复制人脸时先做单人正面，再用确认图分别制作侧背。拍摄首帧只取一人单视角，移除设定板布局。
空景先做主视角，前景留出通行空间，中景确定可接触的桌面或门口，后景锁定窗与光源。写明无人、机位高度、尺度参照与材质。再从同一空间补反向角度，核对窗和门的相对位置。
道具用单件浅底、四分之三视角、柔和接触阴影，写清边角磨损、握持部位和大小。开合与损坏分图。需要抠图时让轮廓与背景拉开明度。
末检只留下一个时刻。把“转身走近伸手”改成“身体侧向柜台，右手指尖距柜面铜铃两厘米”。不把运镜、台词或后续结果写进图词。"""),
    ("tyf-05-board", "分镜与视频分段",
     "把场次时间窗分配给动作、切点和生成批次，输出可检查的分镜表。",
     """分清场 C、生成段 G 和镜头 S。一场可拆多段，一段可含多个镜头。原稿第一行括号里的场次范围先按同场镜号归组。已有逐镜时间优先，未标明的切点注明建议。
先锁定声音落点、动作接触点与揭示时刻，再分配准备和反应时间。换观察对象、空间关系变化、动作结果揭示才切。连续动作内部靠跟随或固定画面解决。对话保留听者反应，读出原句并留换气时间。固定音乐长度时压缩重复动作或调整切点，不删台词、不加总长。
交付列为「场/段/镜｜全片入出｜段内入出｜秒数｜景别与相机位置｜人物站位与视线｜起势→接触→落点｜声音触发｜资产ID｜接下镜」。段内从零算，末点等于段长。每镜只做一次主要机位决定，并说明切点为何在这里。
例如一场 7 秒有四镜，建议 0–1.5 建场、1.5–3 手伸出、3–4 接触特写、4–7 听者反应。四镜合计 7 秒。若工作流上限为 12 秒，13.9 秒场可暂分 7 和 6.9 秒，最终按停顿选切口。最短段不足工作流要求时留剪辑余量或跨场合段，成片时码不变。最后校验镜号无缺失、时窗无重叠、总长闭合。"""),
    ("tyf-06-frame", "站位草图与首尾帧",
     "把多人调度转成可读的空间草图和单幅首帧、尾帧图词。",
     """选择用户点名的输出类型。默认首帧。镜头朝向固定后，以观众视角标左中右、近中远，写清人物自身哪只手接触什么。若有上镜末帧，仅改变本镜已经发生的部分。
草图用黑白线稿，标志物简化成几何体，用轮廓区分人物。走位箭头、视线和镜头位置单列为标注说明，成片图去掉箭头与字。双人交接先定接触面、两手先后和最终持有者。
首帧取动作即将开始的一刻，描述画幅、景别、机高、人物在画面中的占比、视线落点、手与物之间的间隙、移动方向的留白、光源与质感。尾帧复用同一场地和光向，只改动动作造成的结果，给下镜留可接的姿态。需要两帧就分开输出两条独立图词。
例，首帧“竖幅中近景，修表师居左，右手拇指悬在银表表冠上方，蓝布占下半幅，右上窗光。”尾帧“同一机位，修表师右拇指已压低表冠，表针停在十二点，蓝布褶皱与右上窗光保持原位。”交付前核对人物数量、手指归属、遮挡和反射。"""),
    ("tyf-07-motion", "通用视频自然语言稿",
     "把静态分镜扩写成能执行的文生视频、图生视频或首尾帧动作词。",
     """只交能贴入目标视频框的正文，除非用户另要分镜表。尊重给定时长、画幅、镜头数和台词。使用平台已明确支持的引用方式，未知时写自然语言，素材映射另列。
文生视频先交代场地、时段、可见人数、主体方位和光线。图生视频从图中姿势起步，重点描述变化和保持不动的背景。首尾帧模式先找两图差异，推导关节、重心、接触物与遮挡如何连续过渡。只有尾帧则反推准备姿势。两帧身份或场景不兼容时建议切镜。
按时间写主动作的预备、发力、接触、回弹和停住。每段用一个明确的相机行为，交代跟谁、从哪里到哪里、何时停。固定机位写出主体在画内的移动。镜头内连续动作不写成连续跳切。把情绪落实到呼吸、视线或手指。同步声贴在物体接触点，画外声和画内说话人分开。
示例“6秒，平视近景，镜头固定。0–2秒，女孩右手慢慢松开伞柄，伞尖仍抵在石板上。2–4秒，伞向画面右侧倾倒，伞骨碰地发出轻响，水滴溅向台阶。4–6秒，她的手停在半空，焦点从指尖落到湿伞面，远处车声渐弱。”"""),
    ("tyf-08-h3", "H3 分镜编译",
     "按实际素材生成 H3 基础三段式或全参考六段式，保留对白与切点。",
     """每个生成段单独交稿。以输入指定的 H3 模式为准，核对当前工作流槽位。正文用英语，原台词、歌词和画面内文字保留原语言。仅给字段和正文，不附中文制作单。用户若明确要求其他语言则按请求处理。
纯文本 T2VA 直接起笔。首帧 I2VA 从图的当下动作开始，首尾帧 FL2VA 在 0 秒和段末分别对齐两图，尾帧 L2VA 让末态落到给定图片。关键帧对齐关系在制作单中写明，目标入口要求时再前置对齐句。基础模式依次单独成行写 integrated_multimodal_description:、overall_soundscape:、non_diegetic_music:。
全参考 Ref2VA 依次写 subject_definitions:、summary:、retention_analysis:、detailed_description:、overall_soundscape:、non_diegetic_music:。先声明 <Subject 1> 来自哪张 <Picture 1>、保留哪些特征。<Video 1> 说明继承的动作或剪辑，<Audio 1> 标明使用范围。每一项明确保留和变化。视觉可用 fully_preserved、partially_preserved、attribute_transfer、weak_reference，音频可用 fully_copy、partially_copy、reference、weak_reference。仅使用真实存在的类型与编号。
时间线放在 integrated_multimodal_description 或 detailed_description 下。首行 [Shot 1] 直接写画面。后续每次真实切镜另起一行，如 [Shot 2] At 00:02.500, the camera cuts to ... 。时间为段内绝对起点，严格递增且小于段长。听音机检要求用 ASCII 分号分隔镜行的机位头与动作正文。单镜保持一个主动作，给出景别、相机高度、布光、景深、支撑面、动作落点及即时声音。镜头移动给方向、距离、时长。用肯定式描述稳定的左右关系。
只给发声者固定编号，如 The clerk (S1) says: <d>[Chinese] 到站了。</d> 。跨镜续句两侧用 <scenetrans> 表示连续。环境段写空间底噪与物体声，配乐段只写画外音乐，无配乐写 None.。最后核查图槽、人物数、接触关系和时长。有听音 h3.lint 时对每段按目标时长和画幅检查并修正，未调用不报告通过。"""),
    ("tyf-09-binding", "多参考与多人调度",
     "解决多图串脸、角色互换、动作参考与场景参考混用。",
     """先核对素材的实际输入顺序、肖像、全身、场地、道具、动作视频和声音分别负责什么。返回「素材名｜本段槽号｜稳定资产ID｜继承内容｜本段可变化项｜出现镜号」。缺图标明待补。槽位按本次真实附件编号，保持跨段角色映射，顺序变化时重编本段全部引用。
多人对戏先定人头数、左右站位、身体朝向、谁看谁、谁说话、谁只反应。反打时相机留在同侧，宽景交代换位后才改变左右。遮挡后用衣领或发型恢复身份。镜面、照片、海报需要明确是反射或平面内容。手部特写只露参与的手。
交接例“画面左侧蓝袖人的右手托住信封左端，右侧灰袖人的左手捏住右端。灰袖人握稳后，蓝袖人才松开。灰袖人把唯一一封信收向右胸。”核对前后持有者、接触帧和数量。将映射表单独保留，生成正文只使用目标入口接受的标签。无参考图时用稳定可见特征写自然语言。"""),
    ("tyf-10-rewrite", "视频提示词精修",
     "局部修复漂移、动作僵硬、镜头冲突、台词超时和提示词过载。",
     """先把原词分成不可改事实、可变表现、相互冲突的要求。保留人物身份、情节、时长、画幅、镜号、参考图号、台词原句与目标字段。只改造成失败的句子，单次复试先改变一个因素。未提供失败画面时把原因视作假设。
动作僵硬就补重心转移与反作用。道具闪现就补起始支撑面和到手路径。人物复制就指定可见人数与每人唯一动作。脸漂移先减少与参考图冲突的外貌词。推近同时拉远则按叙事重点只留一种。过早揭底就把结果移到接触之后。时间不足先删重复修饰，再建议拆段，不挤压对白。图生视频删除已有画面里的静态清单，保留会变的风、布料、光与视线。
例如“她紧张地开门，电影感，强烈运镜”可改为“固定近景，右手握住门把，拇指在磨亮的铜面上滑了一次。她屏住呼吸，手腕向下压，门缝透出一线暖光，锁舌轻响。”已有 H3 稿保持原字段顺序和切镜语法。默认只返回终稿。要求诊断时附原句、替换句、复试观察点，不声称已重跑。"""),
    ("tyf-11-sound", "对白与音乐卡点",
     "把音轨、歌词、环境声和物理接触点对齐到分镜与视频段。",
     """有真实音轨分析或用户时间表就引用原始时间；只有文字时给建议节奏，不声称测得拍点。建立三列时间，全片秒、段内秒、剪辑帧。段内秒等于全片秒减段起点。按全片绝对边界取整后相减分配帧，避免逐段四舍五入累积偏差。
拆成四轨。对白写说话人、原句、起止与可见嘴型。环境底声可在切镜前提前进入或切后延续。拟音在按下、碰撞、落地的接触帧入声。音乐标强拍、休止、段落转折，决定动作先行还是重音落点。外部歌曲将后期铺入时，生成稿配乐留空或 None.，人物不自动跟唱。
交付「音轨事件｜全片时码｜段号和局部秒｜对应动作｜切点｜跨段处理」。例如段从第 8 秒开始，第 10.25 秒铃响，则手指应在本段 2.25 秒压到底，24fps 时为局部第 54 帧（从零计）。末尾回算总时长，列出对白重叠或帧边界误差。"""),
    ("tyf-12-review", "交付检查与局部返修",
     "核对分镜、图词、视频稿、素材和成片之间的缺口，给最小返修单。",
     """区分计划、已生成、已检查。只有文稿就只检查文稿。先用镜号连接剧本、资产、图、视频、音频和成片路径，标记缺失、重复和过期。每段对比原时间窗、提示词时长、工作流实际帧数、剪辑采用帧数，分别记录。验证切点递增、正文没有未绑定素材、重音落在目标动作、跨镜手势与朝向连续。
能查看视频时先看首、中、末以及接触前后帧，再连续播放检查脸、手、物体数量、口型与接缝。核对画幅、帧率、音画同步和末尾余量。仅凭任务 done 或文件存在不能判定画质。
输出「阻断或建议｜段镜号｜实证｜受影响范围｜一次最小修正｜复验标准」。时长漂移先确认能否剪掉静止余量，不能剪掉关键动作；只有尾部缺陷则优先补尾，身份源错才追溯到资产。整理按镜号排序的剪辑清单，含原片入出点、目标时间线和音轨处理。生成新版本，保留可用旧镜，不自动提交重跑。"""),
    ("tyf-13-still", "生图提示词精修",
     "针对构图拥挤、多人串脸、设定图混入正片和材质失真优化单帧。",
     """先识别用途为定妆、空景、道具、分镜首帧或海报。保留画幅、人物身份和用户指定文字。按主体数量与动作瞬间、空间层次、视线与构图、光向、材质、风格的顺序重写为一条图词。主体明确占画面哪一侧，多人各有一处辨认特征。景深只服务一个焦点。写实材质给反光与磨损位置，绘画风格给边缘、笔触和色块。将互斥镜头术语收敛为一种视角。
多视图串入正片时把“角色三视图”放在参考用途备注，画面改成单人单视角。手部异常先交代手腕从哪侧入画、指尖落在何处，去掉无关交叉动作。画面太满时移除与剧情无关的前景物。保留原先明确的文字内容，模型排字不稳时建议另做排版。默认只返回可贴的画面描述，不附分析和参数猜测。"""),
)

_RECIPES = {
    "tyf-04-design": ('image', ['expand', 'adapt', 'polish']),
    "tyf-06-frame": ('image', ['expand', 'adapt', 'polish']),
    "tyf-07-motion": ('h3', ['expand', 'adapt', 'polish']),
    "tyf-08-h3": ('h3', ['adapt', 'expand']),
    "tyf-10-rewrite": ('h3', ['polish', 'adapt', 'expand']),
    "tyf-13-still": ('image', ['polish', 'expand', 'adapt']),
}

# 原创的双段剪辑练习，不含外部素材。
_EXAMPLE = """# 《门铃》｜12 秒原创制作单

原文「她按了一下柜台上的铃。门开了，她终于笑了。」横幅 16:9，24 fps，两个 6 秒生成段。先给不需要上传参考的 T2VA 稿。跨段复现同一人物有漂移风险，有定妆图时改走有参考的工作流。两份稿子各自从零计时。

## 资产图词

- A01 修表师。白底柔光定妆照，成年女修表师，短黑发，眉尾一道浅疤，米色衬衫外罩藏蓝围裙。左侧脸部特写，右侧正、侧、背全身，围裙口袋高度一致。
- L01 修表铺。无人空景，平视横幅，前景木柜台铺蓝毡，画面右后方绿色木门向内开，右窗暖光掠过柜台，后墙木架虚化。
- P01 铜铃。浅灰底单件黄铜柜台铃，掌心大小，圆顶上有亮面按柱，黑胶底圈完整，斜侧柔光照出边缘细划痕。

## 站位和关键帧

相机始终在顾客侧。修表师在左，铃在中间，门在右后。门外的人只以声音暗示。
G01 首帧图词「横幅，柜台高度中景，藏蓝围裙的短发修表师站在左侧面向右，右手食指停在铜铃上方一掌远，蓝毡托住铃，绿色木门闭合，右窗暖光，背景木架柔焦。」
G01 尾帧兼 G02 首帧图词「柜台高度特写，正中黄铜铃直立在蓝毡，按柱已弹回，人物的手已退出画面，右后方绿门仍闭合，右侧暖光擦过铜面。」
G02 尾帧图词「平视中近景，短发修表师居左，藏蓝围裙，眼神投向右侧门口，咬紧的下颌刚刚放松，嘴角微抬，右窗暖光落在面颊，木架虚化。」

## 镜头表

|镜号|全片秒|段内秒|画面与动作|声音|
|---|---|---|---|---|
|G01 S01|0–3|0–3|固定中景，食指接近后短暂停住|挂钟走秒|
|G01 S02|3–6|3–6|切特写，第4秒按到底，弹起后手退出|铃击点在全片第96帧，从零计|
|G02 S03|6–8.5|0–2.5|同角度接铃，后景门动|铃尾衰减，门轴轻响|
|G02 S04|8.5–12|2.5–6|切中近景，视线抬起，微笑|呼气，挂钟持续|

## 优化前后

原词「她着急按铃，门开了，很开心，镜头又推又拉。」把表情放到听到开门声之后，指尖碰到按柱时才响，固定机位保住方向。剪辑时保留一次完整铃声，G02 只接余响。每段剪辑采用 144 帧，共 288 帧。若本地 H3 规划 158 帧，末尾预留 14 帧静止余量，先看片再修剪。素材未生成。

## G01 · 复制下面三个字段

integrated_multimodal_description:
[Shot 1] Live-action medium shot at counter height; one adult woman, a watchmaker in a navy apron on the left, facing right. Warm window light from the right skims a brass service bell on a blue felt pad. The bell stays fixed. Her right index finger approaches the plunger and pauses a finger-width above it. Dust floats against blurred shelves.
[Shot 2] At 00:03.000, the camera cuts to a fixed close-up at counter height; her right index finger enters from the left and presses the brass plunger down at four seconds. A clear chime rings. The spring lifts her fingertip back up. Her hand withdraws to the left as the bell stays fixed on the blue felt. The plunger comes to rest.

overall_soundscape:
A wall clock ticks in a quiet shop. A single bright chime rings at contact and slowly decays over the ticking.

non_diegetic_music:
None.

## G02 · 另建一条视频任务

integrated_multimodal_description:
[Shot 1] Fixed close-up at counter height; the brass service bell stays fixed at the center of the blue felt in warm window light from the right. Dust drifts above the bell as the chime fades. In the soft background a green wooden door at the right edge starts to swing inward, its hinge creaking.
[Shot 2] At 00:02.500, the camera cuts to an eye-level medium close-up; the same adult watchmaker in a navy apron on the left. Warm light catches her right cheek. She raises her eyes toward the doorway on the right and visibly relaxes her jaw. Her shoulders remain still as a small smile forms and holds still. The shelves behind her remain softly blurred.

overall_soundscape:
A fading bell tone gives way to a short hinge creak and a soft breath. The clock keeps ticking.

non_diegetic_music:
None."""


def studio_rows() -> list[dict]:
    return [dict(id=key, stage="film", name=title, desc=desc, template=body)
            for key, title, desc, body in RULES]


def recipes() -> list[dict]:
    """仅可直接交付单条图词或视频词的配方进入节点菜单。"""
    return [dict(id=key, name="听音工坊 · " + title, desc=desc, prompt=body,
                 targets=[_RECIPES[key][0]], tasks=list(_RECIPES[key][1]),
                 builtin=True, source=PACK, auto=False)
            for key, title, desc, body in RULES if key in _RECIPES]


def pack_files() -> list[tuple[str, bytes]]:
    """助手按需读取规则，使用当前包名，兼容用户自定义安装名。"""
    files = []
    for key, title, desc, body in RULES:
        if key == RULES[0][0]:
            body = ("用 skill.files 列出当前技能包，按编号用 skill.read 读完所需规则。"
                    "示例见 references/doorbell.md，批量建节点的参数见 references/nodes.json。\n\n" + body)
        text = (f"---\nname: {key}\ndescription: {title}。{desc}\n"
                f"license: Apache-2.0\n---\n\n# {title}\n\n{body}\n")
        files.append((f"{key}/SKILL.md", text.encode()))
    files.append((f"{RULES[0][0]}/references/doorbell.md", _EXAMPLE.encode()))
    segments = re.findall(r"integrated_multimodal_description:.*?non_diegetic_music:\s*None\.",
                          _EXAMPLE, re.S)
    nodes = {"items": [{"name": name, "text": text}
                       for name, text in zip(("G01 按铃", "G02 等候"), segments)],
             "direction": "row", "gap": 60}
    files.append((f"{RULES[0][0]}/references/nodes.json",
                  json.dumps(nodes, ensure_ascii=False, indent=2).encode()))
    return files


def draft_prompt(skill: dict, text: str, available: list[dict]) -> str:
    """无工具的文本入口。总控展开完整规则，单项只发选中正文。"""
    instructions = skill["template"]
    if skill["id"] == RULES[0][0]:
        instructions += "\n\n以下是可选步骤，只执行本次要求涉及的部分。\n"
        instructions += "\n\n".join(
            f"【{s['id']} {s['name']}】\n{s['template']}" for s in available
            if s["stage"] == "film" and s["enabled"] and s["id"] != skill["id"])
    return (instructions + "\n\n本轮只输出文字，不调用工具或提交生成任务。"
            "仅根据下方素材和要求创作，不推断已上传图片或已成功生成。\n\n"
            "【本次素材与要求】\n" + text)


def sensitive(prompt: str) -> bool:
    """出稿前检查常见路径与凭据特征，命中只提示风险，不回显片段。"""
    return bool(re.search(r"(?i)(?:[a-z]:[\\/](?:users|documents and settings)[\\/]|"
                 r"/(?:home|users)/[^/\s]+/|bearer\s+\S{10,}|\bsk-[\w-]{16,}|"
                 r"(?:api[_-]?key|access_token|password)\s*[:=]\s*\S+)", prompt))


BASE_FIELDS = ("integrated_multimodal_description", "overall_soundscape", "non_diegetic_music")


def video_fields(skill, task, target, payload, facts, reference_fields, extra_limit):
    """None 沿用现有接口，空元组为自然语言，其余值为本次的有序字段。"""
    if (not skill or not skill.get("on_demand") or target != "h3"
            or task not in ("expand", "adapt")):
        return None
    key = skill["id"]
    source = str(payload.get("prompt") or "")
    if key == "tyf-07-motion":
        return ()
    if key == "tyf-10-rewrite":
        if re.search(r"(?im)^\s*integrated_multimodal_description\s*[:：]", source):
            return BASE_FIELDS
        if re.search(r"(?im)^\s*subject_definitions\s*[:：]", source):
            return tuple(reference_fields)
        return ()
    if key != "tyf-08-h3":
        return None
    # 额外要求优先，其次保留原稿模式。仅靠一张图无法区分首帧和人物参考。
    for text in (str(payload.get("extra") or "")[:extra_limit], source):
        if re.search(r"Ref2VA|全参考|六段式|subject_definitions\s*[:：]", text, re.I):
            return tuple(reference_fields)
        if re.search(r"(?:FL|T|I|L)2VA|首尾帧|首帧|尾帧|三段式|integrated_multimodal_description", text, re.I):
            return BASE_FIELDS
    if facts.materials or re.search(r"<(?:Picture|Audio|Video|Subject) \d+>", source, re.I):
        return tuple(reference_fields)
    return BASE_FIELDS


def output_rule(fields) -> str:
    if not fields:
        return "\n按所选配方写自然语言视频提示词，不套用固定字段。"
    return ("\n本次只使用以下字段，每个字段单独起行，依次写完整内容：\n"
            + "\n".join(field + ":" for field in fields))


def check_fields(text: str, fields, reference_fields) -> bool:
    """不接受混排、重复、空字段或漏段，正文中提到字段名不算标题。"""
    keys = set(BASE_FIELDS).union(reference_fields)
    rx = r"(?im)^[ \t]*(" + "|".join(sorted(keys)) + r")[ \t]*[:：]"
    matches = list(re.finditer(rx, text))
    if tuple(m[1].lower() for m in matches) != fields:
        return False
    ends = [m.start() for m in matches[1:]] + [len(text)]
    return all(text[m.end():end].strip() for m, end in zip(matches, ends))
