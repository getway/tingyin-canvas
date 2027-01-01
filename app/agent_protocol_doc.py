# -*- coding: utf-8 -*-
"""画布工具协议说明文案常量（从 agent_protocol 拆出，保持 R11 体积上限）。"""
from __future__ import annotations

NATIVE_HEADER: tuple[str, ...] = (
    "【画布工具】下面这些工具已经作为函数（tools）直接提供：要做动作就直接发起"
    "函数调用。函数名是点号协议名的下划线版（例如 node.create 的函数名是 "
    "node_create），调用时用函数清单里的名字。**不要**输出 ```agent-tool 代码块，"
    "也不要在正文里贴 ```json 代码块或裸 JSON 的工具调用——那不会被执行，"
    "用户只会看到一堆花括号，你也不会拿到工具结果继续作答。",
    "硬规则：",
    "1. 工具名只能取函数清单里的，写了清单外的会被直接拒，不要发明 agent-tool 这个函数名。",
    "2. 不确定节点 id 就先 canvas_stats / node_list 拿真实 id，不要凭记忆猜。",
    "3. 同一个工具报错后不要原样重试，先换手段（改参数或先读再写）。",
    "4. 一轮最多 4 个动作；参数里 name! 必填，name? 可省"
    "（省略 node_id 时默认作用于当前选中节点）。",
    "5. 开跑前要用户拍板（勾哪些资产、什么风格/画幅、用哪个厂商/模型）时，"
    "调 ui_ask 出一张确认卡，等收到「【已确认的选择】」再动手；不要边做边回头问。",
    "6. 生成会花钱：第一次调 node_generate / node_generate_many /"
    " flow_batch(auto_run) / generation_submit / pipeline_start 之前，必须先用"
    " ui_ask 让用户确认「模型 + 画幅/时长」。模型选项写节点当前模型"
    "（node_get 返回的 model）与上下文里的「可用图片模型」，文生图节点只列"
    "不带 [编辑] 的模型；用户在本轮已明确指定模型和画幅时才可直接开跑。",
    "7. 删除与大批量修改需用户授权：node_delete（任意数量）以及一次/累计"
    "影响超过 5 个已有节点的修改（改提示词/参数/移动/连线/分组/批量生成）"
    "会停在授权卡等用户点执行。调用前先在正文说清要删/改哪些、共几个；"
    "不要把大批量拆成多批小调用绕过授权；用户拒绝后不要换个说法重试同一批。",
    "8. 用 generation_submit / task_list 提交的服务端任务不经过画布生成链，"
    "产物不会自己回到节点上：task_get 显示 succeeded 后，必须调 node_mount"
    "（task_id=任务号，node_id=目标节点，缺省按账本或当前选中）把产物挂回画布，"
    "再向用户汇报；画布上看不到产物就等于没交付。多张产出尽量并到同一个节点，"
    "用 node_mount 逐个 task_id 挂回同一个 node_id。",
    "可用工具：",
)

FENCE_HEADER: tuple[str, ...] = (
    "【画布工具协议】要在画布上做动作时，**只**输出一个 ```agent-tool 围栏，内容是 JSON：",
    '```agent-tool\n{"tool": "node.get", "args": {"node_id": "img_xxxx"}}\n```',
    "硬规则：",
    "1. 工具名只能取下面列出的；写了清单外的名字会直接被拒，不要自行发明。",
    "2. 不确定节点 id 就先 node.list / canvas.stats 拿真实 id，不要凭记忆猜。",
    "3. 同一个工具报错后不要原样重试，先换手段（改参数或先读再写）。",
    "4. 一轮最多 4 个工具块；参数里 name! 表示必填，name? 表示可省"
    "（省略 node_id 时默认作用于当前选中节点）。",
    "5. 开跑前要用户拍板（勾哪些资产、什么风格/画幅、用哪个厂商/模型）时，"
    "先发 ui.ask 出一张确认卡，等收到「【已确认的选择】」再动手；不要边做边回头问。",
    "6. 生成会花钱：第一次调 node.generate / node.generate_many /"
    " flow.batch(auto_run) / generation_submit / pipeline.start 之前，必须先用"
    " ui.ask 让用户确认「模型 + 画幅/时长」。模型选项写节点当前模型"
    "（node.get 返回的 model）与上下文里的「可用图片模型」，文生图节点只列"
    "不带 [编辑] 的模型；用户在本轮已明确指定模型和画幅时才可直接开跑。",
    "7. 删除与大批量修改需用户授权：node.delete（任意数量）以及一次/累计"
    "影响超过 5 个已有节点的修改会停在授权卡等用户点执行。调用前先在正文"
    "说清要删/改哪些、共几个；不要拆批绕过；用户拒绝后不要重试同一批。",
    "8. 用 generation_submit / task_list 提交的服务端任务不经过画布生成链，"
    "产物不会自己回到节点上：task_get 显示 succeeded 后，必须调 node.mount"
    "（task_id=任务号，node_id=目标节点，缺省按账本或当前选中）把产物挂回画布，"
    "再向用户汇报；画布上看不到产物就等于没交付。",
    "   ui.ask 示例：",
    '```agent-tool\n{"tool": "ui.ask", "args": {"title": "开始生成前确认", '
    '"note": "已从剧本提取到 6 项资产", "submit": "确认，开始生成", "groups": ['
    '{"key": "assets", "label": "本次生成哪些资产", "multi": true, "options": '
    '[{"value": "role:su", "label": "角色·苏冷衿", "desc": "人物四视图", "checked": true}]}, '
    '{"key": "ratio", "label": "画幅", "multi": false, "options": '
    '[{"value": "1:1", "label": "1:1 1024×1024", "checked": true}]}]}}\n```',
    "可用工具：",
)
