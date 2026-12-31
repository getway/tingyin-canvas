"""仙宫云单独设置页（2026-12-24 用户口径）静态锁：
设置左栏 ComfyUI 与仙宫云分开两栏；ComfyUI 页只留摘要+入口不再内嵌；
仙宫云页含抢卡策略/GPU/预算与定时销毁/通知分区导航。"""
import pathlib, unittest
ROOT = pathlib.Path(__file__).resolve().parent.parent
def read(p): return (ROOT / p).read_text(encoding="utf-8")
class SeparateTest(unittest.TestCase):
    def test_two_settings_tabs(self):
        s = read("static/js/settings-modal.js")
        self.assertIn("{ id: 'comfy', label: 'ComfyUI'", s)
        self.assertIn("{ id: 'xiangongyun', label: '仙宫云', icon: 'cloud', page: '/xiangongyun'", s)
        self.assertNotIn("xiangongyun: { tab: 'comfy'", s)
    def test_comfy_page_summary_only(self):
        h = read("static/comfy-simple.html")
        self.assertIn('id="comfyEndpoints"', h)
        self.assertIn('href="/settings?tab=xiangongyun"', h)
        self.assertNotIn('src="/xiangongyun?embed=1"', h)
    def test_xgy_page_sections(self):
        h = read("static/xiangongyun.html")
        for frag in ['抢卡策略','GPU 优先级','预算与定时销毁','通知渠道','xgyBudget','xgyAutoDestroy','xgyInterval']:
            self.assertIn(frag, h)
    def test_old_entries_use_tab(self):
        self.assertIn("open('xiangongyun')", read("static/js/canvas-xgy-status.js"))
        self.assertIn("tab=xiangongyun", read("static/js/comfy-endpoints.js"))
if __name__ == "__main__":
    unittest.main()
