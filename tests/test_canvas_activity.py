"""活动栏（右上角任务队列）的接线契约。

2026-12-13 用户口径：「右侧消息栏可以参考 comfyui，有个活动栏」，并给了 ComfyUI
队列面板的截图：顶上「N 个活动任务」、下面是「任务队列」，分「全部 / 已完成 / 失败」，
按天分组，每行一张缩略图 + 名字 + 耗时。

这里只锁「接线与判据」，不锁像素：颜色字号由 CSS 管，用例断言的是
「数据从哪儿来、行的名字怎么定、点了会去哪、别碰消息铃铛与基线」。
"""
import re
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class CanvasActivityWiringTests(unittest.TestCase):
    def setUp(self):
        self.js = (ROOT / "static/js/canvas-activity.js").read_text(encoding="utf-8")
        self.html = (ROOT / "static/h3.html").read_text(encoding="utf-8")
        self.css = (ROOT / "static/css/canvas-topbar-hub.css").read_text(encoding="utf-8")

    def test_script_ships_on_canvas_page(self):
        self.assertIn("canvas-activity.js", self.html, "画布页没挂活动栏脚本")
        # 补丁层：不许改基线
        baseline = (ROOT / "static/js/h3-canvas.js").read_text(encoding="utf-8")
        self.assertNotIn("canvas-activity", baseline, "活动栏进了基线（R3：补丁层不许动基线）")

    def test_mounted_next_to_topbar_right(self):
        self.assertIn(".h3-top-right", self.js, "活动栏挂在顶栏右列")
        self.assertIn("insertBefore", self.js)
        self.assertIn("h3-act-pill", self.js)
        # 浮层挂 body：顶栏 overflow 会把浮层裁掉
        self.assertIn("document.body.appendChild(panel)", self.js)

    def test_reads_the_task_ledger_not_a_new_list(self):
        self.assertIn("/api/task-center/tasks", self.js, "活动栏读的是任务中心那本账")
        for token in ("status_label", "run_s", "outputs", "node_id"):
            self.assertIn(token, self.js, "账本字段没接上：" + token)

    def test_rows_name_and_thumbnail_follow_comfyui(self):
        """名字用产物文件名（和 ComfyUI 一致），缩略图只认图/视频。

        账本里 `outputs` 还带着节点日志（.txt），拿它当封面就是破图 —— 这条判据
        曾在真机上把 4 个 txt 排在 png 前面。
        """
        self.assertIn("function firstMedia(", self.js)
        self.assertIn(r"png|jpe?g|webp|gif|bmp|avif", self.js)
        self.assertIn(r"mp4|webm|mov|m4v", self.js)
        self.assertIn("function titleOf(", self.js)
        self.assertIn(".split('/').pop()", self.js)

    def test_tabs_and_day_groups(self):
        # 2026-12-13 第三轮：筛选补「进行中」，全部仍兜底
        for tab in ("'全部'", "'进行中'", "'已完成'", "'失败'"):
            self.assertIn(tab, self.js, "缺 tab：" + tab)
        self.assertIn("state.filter === 'running'", self.js, "「进行中」要真按运行态过滤")
        self.assertIn("今天", self.js)
        self.assertIn("昨天", self.js)
        self.assertIn("function dayKey(", self.js)

    def test_pill_and_panel_title_are_just_task(self):
        """胶囊与面板标题只写「任务」（用户：「名字太长，默认就是任务」）。

        在跑的数量退成右侧小数字，不写「N 个活动任务」把胶囊撑长；
        面板标题同理，别一边「任务」一边「任务队列」。
        """
        self.assertIn("'<span>任务</span>'", self.js)
        self.assertIn("<b>任务</b>", self.js, "面板标题也只写「任务」")
        self.assertIn("'<em>' + active + '</em>'", self.js, "在跑数量退成小数字")
        # 只看胶囊渲染这几个函数体（注释里提到旧文案不算回退）
        code = self.js.split("function renderTabs(", 1)[-1].split("function load(", 1)[0]
        self.assertNotIn("个活动任务", code, "长名字已撤，别回退")

    def test_row_click_opens_right_drawer_instead_of_jumping(self):
        """点一行在右侧开抽屉看详情，不再 location.href 去 /tasks（2026-12-13 第三轮）。

        数据走同一个账本的详情接口；「在画布定位」留在抽屉底部，节点没了就地说明，
        用户想全量筛选再去任务中心（新标签，不打断画布）。
        """
        self.assertIn("function openDrawer(", self.js)
        self.assertIn("API + '/' + encodeURIComponent", self.js, "详情要拼账本的详情接口（不是另造一份）")
        self.assertIn("h3-act-drawer", self.js, "抽屉本体")
        self.assertIn("function closeDrawer(", self.js)
        self.assertIn("focusNode", self.js, "「在画布定位」仍在抽屉里回到那个节点")
        self.assertIn("/tasks", self.js, "节点没了/要看全部时仍能去任务中心")
        # 点行不许再整页跳走
        self.assertNotIn("location.href = '/tasks'", self.js, "行点击不该再跳页面")
        row_click = self.js.split("closest('.h3-act-row')", 1)[-1]
        self.assertIn("openDrawer(", row_click, "点行应该开抽屉")

    def test_drawer_shows_what_the_ledger_knows(self):
        """抽屉字段只从详情出参来：状态/来源/耗时/报错/产物/提示词/参数/流水。"""
        self.assertIn("function bodyHtml(", self.js)
        for token in ("inArgs.prompt", "inArgs.params", "inArgs.vars", "degraded", "events"):
            self.assertIn(token, self.js, "抽屉没接上详情字段：" + token)
        self.assertIn("copy-err", self.js, "失败任务要能一键复制报错")
        self.assertIn("pointerdown", self.js, "点抽屉外面要能收起来")
        self.assertIn("'Escape'", self.js)

    def test_auto_refresh(self):
        self.assertIn("setInterval", self.js)
        # 面板开着才勤刷；关着只更新胶囊上的数字（别为一行读数一直打接口）
        self.assertIn("document.visibilityState", self.js)

    def test_does_not_touch_message_bell(self):
        self.assertNotIn("msg-bell", self.js, "活动栏不该抢消息铃铛")
        self.assertNotIn("msgBell", self.js)

    def test_styles_use_theme_tokens(self):
        """颜色只读主题令牌，不写死深色背景 —— 浅色主题下要跟着变。"""
        block = self.css.split(".h3-sys-dots")[0]
        self.assertIn("--h3-", self.css)
        # 活动栏样式全在自身脚本里注入，别散落到全局 CSS（这里只确认没被塞进来）
        self.assertNotIn(".h3-act-pill", self.css)
        self.assertNotIn(".h3-act-row", block)


if __name__ == "__main__":
    unittest.main()
