# -*- coding: utf-8 -*-
"""画布库卡片式展示契约（2026-12-11 用户：重新规划画布管理页前端展示）。

锁三件事：
  ① 参考作品库的呈现：筛选栏（全部/画布/文件夹）+ 排序 + 网格/列表切换 +
     渐变封面 + 描述 + 编辑时间 + 首张「新建画布」卡；
  ② 功能不丢：转移脚本依赖的 .card[data-id]/.card-cover/.card-title 与全部
     data-* 动作、文件夹管理键、封面取景、搜索唯一真相等既有契约仍在；
  ③ 项目即文件夹：侧栏只有全局导航，项目树整体收进主区文件夹视图；
     文件夹视图顶层只列文件夹卡片，点进去才显示里面的画布。
纯静态契约，不启服务、不花钱。
"""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class CanvasLibraryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.page = (ROOT / "static" / "canvas-list.html").read_text(encoding="utf-8")
        cls.js = (ROOT / "static" / "js" / "canvas-list.js").read_text(encoding="utf-8")
        cls.css = (ROOT / "static" / "css" / "canvas-list.css").read_text(encoding="utf-8")
        cls.mobile = (ROOT / "static" / "css" / "mobile.css").read_text(encoding="utf-8")

    def test_library_toolbar_wired(self):
        for fid in ("libraryBar", "libTabs", "sortSelect", "libView"):
            self.assertIn('id="%s"' % fid, self.page, "筛选栏缺功能槽 " + fid)
        for view in ("all", "canvas", "folder"):
            self.assertIn('data-view="%s"' % view, self.page, "缺分组视图 " + view)
        for layout in ("grid", "list"):
            self.assertIn('data-layout="%s"' % layout, self.page, "缺视图切换 " + layout)
        for sort in ("updated", "created", "title", "nodes"):
            self.assertIn('value="%s"' % sort, self.page, "缺排序项 " + sort)
        # 脚本确实接了这些控件
        for token in ("state.view = btn.dataset.view", "state.sort = sort.value",
                      "state.layout = btn.dataset.layout"):
            self.assertIn(token, self.js, "筛选栏控件没接上：" + token)

    def test_cards_have_cover_desc_time_and_new_card(self):
        for token in ("card-grad", "gradientFor", "card-desc", "describeCanvas",
                      "编辑于 ${timeAgo(c.updated_at)}", "card-new", "newCardHtml"):
            self.assertIn(token, self.js, "卡片缺参考图呈现字段：" + token)
        self.assertIn(".card-grad{", self.css)
        self.assertIn(".card-desc{", self.css)
        self.assertIn(".card-new{", self.css)
        # 文件夹视图按项目分组
        self.assertIn("function groupedCanvases", self.js)
        self.assertIn("state.view === 'folder'", self.js)
        # 顶层只列文件夹卡片，不铺画布卡、不摆「新建画布」卡
        self.assertIn("function folderCardHtml", self.js)
        self.assertIn("function folderGroupsForHome", self.js)
        self.assertIn("const atFolderHome = state.view === 'folder' && !state.activeProject", self.js)
        self.assertIn("html = folders.map(folderCardHtml).join('')", self.js)
        self.assertIn(".folder-card{", self.css)
        # 空文件夹（只活在 customProjects 里）也要出卡
        self.assertIn("state.customProjects.forEach(name => {", self.js)
        # 列表形态对文件夹卡生效
        self.assertIn(".grid.as-folder.as-list", self.css)

    def test_existing_contracts_not_broken(self):
        # 转移脚本 / e2e 依赖的 DOM 钩子
        for token in ('class="card" data-id=', 'class="card-cover" data-open=',
                      'class="card-title" data-rename=', "coverPositionStyle(c.cover_position)",
                      'data-setcover', 'data-move', 'data-pin', 'data-dup', 'data-del',
                      "window.__canvasList", "canvaslist:render"):
            self.assertIn(token, self.js, "既有契约被破坏：" + token)
        # 侧栏只留导航 + 回收站 + 版本，项目树不再占菜单
        for fid in ("appNav", "trashEntry", "appVersion"):
            self.assertIn('id="%s"' % fid, self.page, "丢了功能槽 " + fid)
        for fid in ("projectAll", "projectList", "newProjectBtn"):
            self.assertNotIn('id="%s"' % fid, self.page, "侧栏还留着项目树 " + fid)
        self.assertNotIn('class="side-group">项目', self.page)
        # 当前页入口不再被隐藏：侧栏没有「全部画布」了，导航要补回来
        self.assertIn('<div id="appNav"></div>', self.page)
        # 搜索框唯一真相 + 关掉自动填充
        self.assertIn("state.search", self.js)
        search_line = [ln for ln in self.page.splitlines() if 'id="searchInput"' in ln][0]
        self.assertIn('autocomplete="off"', search_line)

    def test_folder_management_moved_into_main_area(self):
        # 新建 / 退出筛选在工具条，重命名 / 删除挂文件夹标题上
        for fid in ("folderTools", "newFolderBtn", "clearFolderBtn"):
            self.assertIn('id="%s"' % fid, self.page, "文件夹管理入口缺 " + fid)
        self.assertIn("state.view !== 'folder'", self.js)  # folderTools 显隐口径
        self.assertIn("data-folder-rename=", self.js)
        self.assertIn("data-folder-del=", self.js)
        self.assertIn("[data-folder-rename]", self.js)
        self.assertIn("[data-folder-del]", self.js)
        # 文件夹视图顶层按项目出卡，点卡片仍能筛到该文件夹
        self.assertIn("function groupedCanvases", self.js)
        self.assertIn("state.activeProject = el.dataset.folderOpen", self.js)
        self.assertIn('data-folder-open="${esc(openKey)}"', self.js)
        # 旧侧栏项目树渲染已彻底移除
        self.assertNotIn("$('#projectList')", self.js)
        self.assertNotIn("data-project-rename=", self.js)

    def test_card_action_bar_fits_narrow_card(self):
        # 2026-12-26 用户截图：6 枚文字键操作条合计 286px，列宽最小 262px 的卡片放不下，
        # 被 .card 的 overflow:hidden 从左缘裁掉「打开」；置顶态「取消置顶」更宽。
        # 现行口径：桌面收成 6 枚定宽 28px 图标键（整条 196px），语义靠 title / aria-label，
        # 文字还给移动端底栏；封面徽标在桌面挪到左下，与右上操作条、右下导出键互不遮挡。
        self.assertIn(".card-actions .btn{width:28px;height:28px;padding:0;justify-content:center", self.css)
        self.assertIn(".card-actions .act-t{display:none}", self.css)
        self.assertIn(".card-actions .btn.on{color:#f4c96b}", self.css)
        self.assertIn("@media (min-width:561px){\n  .cover-badge{top:auto;bottom:9px}", self.css)
        self.assertIn(".grid.as-list .cover-badge{top:9px;bottom:auto}", self.css)
        for icon in ("ICON_OPEN", "ICON_COVER", "ICON_MOVE", "ICON_PIN", "ICON_COPY", "ICON_DEL"):
            self.assertIn("const %s = '<svg" % icon, self.js, "操作条缺图标 " + icon)
        self.assertEqual(self.js.count('<span class="act-t">'), 6, "六枚图标键都要带文字兜底")
        bar = self.js.split('<div class="card-actions">', 1)[1].split("</div>", 1)[0]
        self.assertEqual(bar.count("aria-label="), 6, "六枚图标键都要有无障碍名")
        # 移动端底栏恢复文字、收起图标，不能只剩六个无字图标
        self.assertIn(".grid .card .card-actions .btn svg { display: none; }", self.mobile)
        self.assertIn(".grid .card .card-actions .btn .act-t { display: inline; }", self.mobile)


if __name__ == "__main__":
    unittest.main()
