# -*- coding: utf-8 -*-
"""新版 UI 内置扩展：全站注入主题样式与脚本，关掉扩展即回原 UI。

0.3.21 起默认集成到所有版本（主干 ``bundled-extensions/ui-theme``，
扩展宿主自动发现加载）：manifest 不带 internal tier。0.3.25 起
九套新主题全版本开放无锁，新用户默认简约深、框体氛围默认星光流萤
（AGENTS §8.5）；原始主题保留为回退。
子开关 theme/pet/perf/widgets 可在扩展管理里单独关。
"""


def register(ctx):
    ctx.static("static")
    if ctx.sub_enabled("theme"):
        ctx.style("css/ui-modern.css", pages=("*",))
        ctx.style("css/ui-modern-pages.css", pages=("*",))
        # 主题全域设计：画布/节点/连线/生成动态/素材/菜单弹窗九主题各一套
        ctx.style("css/ui-theme-canvas.css", pages=("*",))
        # 0.3.23 首帧引导：极小同步脚本放 </head> 前先把 data-ui-theme / 字体
        # 缩放 / 首页极简类落好，否则 300KB 的 ui-modern.js 是 defer 尾脚本，
        # 刷新会先画 1–1.5 秒旧模板再切新版。
        ctx.script("js/ui-theme-early.js", pages=("*",), defer=False, head=True)
        # ui-modern.js 内含主题/Logo/节点动效/背景/宠物；pet 子开关关时
        # 仍加载主题脚本，宠物由前端配置关闭（面板里可关）。
        ctx.script("js/ui-modern.js", pages=("*",))
    if ctx.sub_enabled("widgets"):
        ctx.style("css/ui-widgets.css", pages=("home",))
        ctx.script("js/ui-widgets.js", pages=("home",))
    if ctx.sub_enabled("perf"):
        ctx.script("js/ui-perf.js", pages=("h3",))
    ctx.feature(
        "ui-theme",
        label="新版 UI",
        tag="内置",
        summary="九主题全版本开放，默认简约深 + 星光流萤，Logo 随主题、画布宠物",
        detail="🎨 面板切换主题与动效；扩展管理关掉本扩展即回原 UI。",
    )
