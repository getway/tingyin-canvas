# -*- coding: utf-8 -*-
"""技能包（app/skill_packs.py）的判定用例。

这一层出错的形态都很安静，所以每条判定都得钉住：

- **不是标准包却装进来了**：目录名 ≠ `name`、缺 `description`、没有 `SKILL.md`，
  装进来的东西别的 AI 用不了，我们的索引里也只有一行读不出东西的入口。
- **正文被截断**：技能正文进上下文有上限，规则库却动辄上百 KB；索引只给入口，
  正文必须能分页读全、且一字不改。
- **越界读**：包内路径是模型给的，`..`、绝对路径、盘符、符号链接都能读到包外。
- **脚本被装进来**：包里的 .py 一旦落进运行数据，就是一份「看起来能跑」的假入口
  ——所以装的时候就不收，读的时候也不给。
- **游标串版**：文件改过之后旧游标继续用，会把两版内容拼成一页。
- **删了就没了**：卸载必须进回收站（R2 用户数据只增不毁）。

夹具本身就是一个**标准技能包**（`demo/SKILL.md`，目录名 = name），
所以「装得上」这件事本身就是标准的正例。基准来自 Agent Skills 开放标准
（agentskills.io/specification）：name 1–64 字符小写字母数字连字符、必填
description ≤1024、目录名 = name、未知顶层字段忽略。

全是纯函数与临时目录用例，不联网、不起服务。运行：python tests/test_skill_packs.py
"""
from __future__ import annotations

import hashlib
import io
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_TEMP_ROOT = Path(tempfile.mkdtemp(prefix="skill_packs_test_"))
unittest.addModuleCleanup(shutil.rmtree, _TEMP_ROOT, True)
os.environ["SIMPLE_HOME"] = ""
os.environ["SIMPLE_DATA_DIR"] = str(_TEMP_ROOT / "data")

from app import skill_pack_sync as sps  # noqa: E402
from app import skill_packs as sp  # noqa: E402
from app import skill_standard as std  # noqa: E402

BODY = "正文" + "甲" * 9000
SKILL_MD = '---\nname: demo\nversion: "1.0"\ndescription: 演示包\n---\n\n' + BODY


def _reset() -> None:
    if sp.root().exists():
        shutil.rmtree(sp.root())


def _make_src(base: Path) -> Path:
    """一个标准技能包：技能目录 demo/ 里一份 SKILL.md（目录名 = name）。"""
    src = base / "src-pack"
    skill = src / "demo"
    (skill / "refs").mkdir(parents=True, exist_ok=True)
    (skill / "scripts").mkdir(exist_ok=True)
    (src / ".git").mkdir(exist_ok=True)
    (skill / "SKILL.md").write_text(SKILL_MD, encoding="utf-8")
    (skill / "refs" / "rule.md").write_text("规则一\n规则二\n", encoding="utf-8")
    (skill / "refs" / "data.json").write_text('{"a": 1}', encoding="utf-8")
    (skill / "scripts" / "run.py").write_text("print('x')", encoding="utf-8")
    (src / ".git" / "config").write_text("x", encoding="utf-8")
    return src


def _rows(text: str, folder: str = "demo", extra: dict[str, str] | None = None):
    rows = {folder + "/SKILL.md": text}
    rows.update(extra or {})
    return [(rel, body.encode("utf-8")) for rel, body in sorted(rows.items())]


class Base(unittest.TestCase):
    def setUp(self):
        _reset()
        self.base = _TEMP_ROOT / "case"
        if self.base.exists():
            shutil.rmtree(self.base)
        self.base.mkdir(parents=True)
        self.src = _make_src(self.base)


class InstallTests(Base):
    def test_install_copies_text_only(self):
        sp.install_from_dir(str(self.src), "demo")
        paths = {row["path"] for row in sp.files("demo")["files"]}
        self.assertIn("demo/SKILL.md", paths)
        self.assertIn("demo/refs/rule.md", paths)
        self.assertIn("demo/refs/data.json", paths)
        self.assertNotIn("demo/scripts/run.py", paths, "脚本不该装进运行数据")
        self.assertFalse([p for p in paths if p.startswith(".git")], "隐藏目录不该装")

    def test_install_reads_skill_frontmatter(self):
        pack = sp.install_from_dir(str(self.src), "demo")
        self.assertEqual(pack["skills"][0]["name"], "demo")
        self.assertEqual(pack["skills"][0]["version"], "1.0")
        self.assertEqual(pack["entry"], "demo/SKILL.md")

    def test_install_keeps_files_byte_identical(self):
        """包内文件不许改写：装进来的必须能原样拷给别的 AI 用。"""
        sp.install_from_dir(str(self.src), "demo")
        installed = sp.root() / "demo" / "demo" / "SKILL.md"
        self.assertEqual(installed.read_bytes(), (self.src / "demo" / "SKILL.md").read_bytes())

    def test_install_twice_needs_replace_and_keeps_old(self):
        sp.install_from_dir(str(self.src), "demo")
        with self.assertRaises(sp.PackError) as ctx:
            sp.install_from_dir(str(self.src), "demo")
        self.assertEqual(ctx.exception.status, 409)
        sp.install_from_dir(str(self.src), "demo", replace=True)
        self.assertTrue(list(sp.trash().iterdir()), "覆盖装的旧包必须进回收站")

    def test_empty_dir_rejected(self):
        empty = self.base / "empty"
        empty.mkdir()
        with self.assertRaises(sp.PackError):
            sp.install_from_dir(str(empty), "empty")

    def test_bad_pack_id_rejected(self):
        with self.assertRaises(sp.PackError):
            sp.install_from_dir(str(self.src), "Demo Pack")


class StandardTests(unittest.TestCase):
    """标准判定：只有目录名 = name、带 name/description 的包才算数。"""

    def test_good_pack_passes(self):
        self.assertEqual(std.check_pack(_rows(SKILL_MD)), [])

    def test_pack_without_skill_md_rejected(self):
        problems = std.check_pack([("demo/notes.md", b"\xe5\xa4\x87\xe6\xb3\xa8")])
        self.assertTrue(problems and "SKILL.md" in problems[0], problems)

    def test_root_level_skill_md_rejected(self):
        """包根目录放一份 SKILL.md 不算技能 —— 技能是「一个目录」。"""
        problems = std.check_pack([("SKILL.md", SKILL_MD.encode("utf-8"))])
        self.assertTrue(problems, "根目录 SKILL.md 必须被拒")
        self.assertIn("一个目录", problems[0])

    def test_name_must_match_folder(self):
        problems = std.check_pack(_rows(SKILL_MD, folder="other"))
        self.assertTrue(any("不一致" in p for p in problems), problems)

    def test_bad_name_rejected(self):
        for bad in ("Demo", "-demo", "demo--x", "demo_pack", "a" * 65):
            with self.subTest(name=bad):
                text = '---\nname: %s\ndescription: d\n---\n\n正文' % bad
                problems = std.check_pack(_rows(text, folder="demo"))
                self.assertTrue(problems, bad)

    def test_missing_name_or_description(self):
        no_name = "---\ndescription: 只有描述\n---\n\n正文"
        no_desc = "---\nname: demo\n---\n\n正文"
        self.assertTrue(any("缺 name" in p for p in std.check_pack(_rows(no_name))))
        self.assertTrue(any("缺 description" in p for p in std.check_pack(_rows(no_desc))))

    def test_description_length_capped(self):
        text = "---\nname: demo\ndescription: %s\n---\n\n正文" % ("字" * 1025)
        self.assertTrue(any("超过上限" in p for p in std.check_pack(_rows(text))))

    def test_no_frontmatter_rejected(self):
        problems = std.check_pack(_rows("# 只有正文，没有 frontmatter"))
        self.assertTrue(any("没有 frontmatter" in p for p in problems), problems)

    def test_empty_body_rejected(self):
        text = "---\nname: demo\ndescription: 只有元数据\n---\n\n"
        self.assertTrue(any("没有正文" in p for p in std.check_pack(_rows(text))))

    def test_duplicate_name_across_skills_rejected(self):
        rows = _rows(SKILL_MD) + _rows(SKILL_MD, folder="demo2")
        self.assertTrue(any("重复" in p for p in std.check_pack(rows)))

    def test_duplicate_key_rejected(self):
        text = "---\nname: demo\nname: demo\ndescription: d\n---\n\n正文"
        self.assertTrue(any("不止一次" in p for p in std.check_pack(_rows(text))))

    def test_unknown_fields_and_nested_metadata_ignored(self):
        """标准要求向前兼容：各家 agent 的扩展字段、嵌套 metadata 都不该判死。"""
        text = ("---\nname: demo\ndescription: d\nlicense: MIT\n"
                "compatibility: Requires python3\nallowed-tools: Read Grep\n"
                "metadata:\n  author: someone\n  version: \"2.0\"\n"
                "disable-model-invocation: true\n---\n\n正文")
        self.assertEqual(std.check_pack(_rows(text)), [])

    def test_block_scalar_description_accepted(self):
        text = "---\nname: demo\ndescription: >\n  多行\n  描述\n---\n\n正文"
        self.assertEqual(std.check_pack(_rows(text)), [])
        fields, _dupes = std.parse_frontmatter(text)
        self.assertEqual(fields["description"], "多行 描述")

    def test_compat_too_long_rejected(self):
        text = "---\nname: demo\ndescription: d\ncompatibility: %s\n---\n\n正文" % ("x" * 501)
        self.assertTrue(any("compatibility" in p for p in std.check_pack(_rows(text))))

    def test_real_upstream_packs_are_standard(self):
        """本机源目录里的真实规则库必须过得了这道判定（否则门禁会拦住真包）。"""
        root = ROOT / "skill-sources"
        if not root.is_dir():
            self.skipTest("本机没有 skill-sources")
        packs = [p for p in sorted(root.iterdir()) if p.is_dir() and not p.name.startswith(".")]
        if not packs:
            self.skipTest("skill-sources 里没有包")
        for pack in packs:
            with self.subTest(pack=pack.name):
                rows = []
                for path in sorted(pack.rglob("*")):
                    if not path.is_file() or path.suffix.lower() not in sp.ALLOWED_EXT:
                        continue
                    rel = path.relative_to(pack).as_posix()
                    if sp._skipped(rel):  # noqa: SLF001 - 与安装同一口径
                        continue
                    rows.append((rel, path.read_bytes()))
                problems = std.check_pack(rows)
                self.assertEqual(problems, [], pack.name)


class ReadTests(Base):
    def setUp(self):
        super().setUp()
        sp.install_from_dir(str(self.src), "demo")

    def _pages(self, limit: int = 3000):
        original = (self.src / "demo" / "SKILL.md").read_text(encoding="utf-8")
        page = sp.read_page("demo", "demo/SKILL.md", limit=limit)
        self.assertEqual(page["offset"], 0)
        chunks, cursor, guard = [page["content"]], page["next_cursor"], 0
        while cursor and guard < 20:
            page = sp.read_page("demo", "demo/SKILL.md", cursor=cursor, limit=limit)
            chunks.append(page["content"])
            cursor = page["next_cursor"]
            guard += 1
        return original, page, chunks

    def test_paging_reassembles_exactly(self):
        original, page, chunks = self._pages()
        self.assertEqual("".join(chunks), original, "分页拼回来必须与原文一字不差")
        self.assertTrue(page["complete"])
        self.assertEqual(page["next_cursor"], "")

    def test_digest_matches_file(self):
        original = (self.src / "demo" / "SKILL.md").read_text(encoding="utf-8")
        page = sp.read_page("demo", "demo/SKILL.md")
        self.assertEqual(page["sha256"], hashlib.sha256(original.encode("utf-8")).hexdigest())

    def test_limit_clamped(self):
        page = sp.read_page("demo", "demo/SKILL.md", limit=999999)
        self.assertLessEqual(len(page["content"]), sp.PAGE_MAX)

    def test_bare_filename_resolves_to_unique_file(self):
        """模型常只写「SKILL.md」：包根下没有、包里只有一个时改读它并说明改读了哪个。"""
        page = sp.read_page("demo", "SKILL.md", limit=100)
        self.assertEqual(page["path"], "demo/SKILL.md")
        self.assertIn("已改读", page["note"])

    def test_bare_filename_with_several_hits_lists_candidates(self):
        """同名文件不止一个时不替它选：报 404 并把候选列出来。"""
        refs = sp.root() / "demo" / "demo" / "refs"
        (refs / "SKILL.md").write_text("---\nname: refs\ndescription: d\n---\n\n正文",
                                    encoding="utf-8")
        with self.assertRaises(sp.PackError) as ctx:
            sp.read_page("demo", "SKILL.md")
        self.assertEqual(ctx.exception.status, 404)
        self.assertIn("demo/SKILL.md", str(ctx.exception))

    def test_cursor_invalid_after_change(self):
        page = sp.read_page("demo", "demo/SKILL.md", limit=100)
        target = sp.root() / "demo" / "demo" / "SKILL.md"
        target.write_text(target.read_text(encoding="utf-8") + "\n改了\n", encoding="utf-8")
        with self.assertRaises(sp.PackError) as ctx:
            sp.read_page("demo", "demo/SKILL.md", cursor=page["next_cursor"], limit=100)
        self.assertEqual(ctx.exception.status, 409, "旧游标必须失效，不能把两版拼成一页")


class PathGuardTests(Base):
    def setUp(self):
        super().setUp()
        sp.install_from_dir(str(self.src), "demo")

    def test_traversal_rejected(self):
        for bad in ("../x.md", "demo/../../x.md", "/etc/passwd", "C:\\Windows\\win.ini",
                    "..\\x.md", ""):
            with self.subTest(path=bad):
                with self.assertRaises(sp.PackError):
                    sp.read_page("demo", bad)

    def test_script_extension_rejected_even_if_present(self):
        scripts = sp.root() / "demo" / "demo" / "scripts"
        scripts.mkdir(parents=True, exist_ok=True)
        (scripts / "run.py").write_text("print(1)", encoding="utf-8")
        with self.assertRaises(sp.PackError):
            sp.read_page("demo", "demo/scripts/run.py")

    def test_missing_file_is_404(self):
        with self.assertRaises(sp.PackError) as ctx:
            sp.read_page("demo", "demo/refs/nope.md")
        self.assertEqual(ctx.exception.status, 404)

    def test_unknown_pack_is_404(self):
        with self.assertRaises(sp.PackError) as ctx:
            sp.read_page("nope", "demo/SKILL.md")
        self.assertEqual(ctx.exception.status, 404)

    def test_symlink_escape_rejected(self):
        outside = self.base / "outside.md"
        outside.write_text("包外的秘密", encoding="utf-8")
        link = sp.root() / "demo" / "demo" / "refs" / "link.md"
        try:
            link.symlink_to(outside)
        except (OSError, NotImplementedError):
            self.skipTest("这台机器建不了符号链接")
        with self.assertRaises(sp.PackError):
            sp.read_page("demo", "demo/refs/link.md")


class ZipTests(Base):
    @staticmethod
    def _zip(entries: dict[str, str]) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            for name, data in entries.items():
                zf.writestr(name, data)
        return buf.getvalue()

    GOOD = {"demo/SKILL.md": '---\nname: demo\ndescription: 演示\n---\n\n正文'}

    def test_zip_installs_text_only(self):
        raw = self._zip({**self.GOOD, "demo/scripts/run.py": "print(1)"})
        sp.install_from_zip(raw, "z")
        paths = {row["path"] for row in sp.files("z")["files"]}
        self.assertIn("demo/SKILL.md", paths)
        self.assertNotIn("demo/scripts/run.py", paths)

    def test_zip_traversal_rejected(self):
        raw = self._zip({**self.GOOD, "../evil.md": "x"})
        with self.assertRaises(sp.PackError):
            sp.install_from_zip(raw, "evil")

    def test_zip_without_text_rejected(self):
        raw = self._zip({"demo/run.py": "print(1)"})
        with self.assertRaises(sp.PackError):
            sp.install_from_zip(raw, "demo")

    def test_zip_not_standard_rejected(self):
        """不合标准的 zip 一个字节都不写。"""
        raw = self._zip({"notes/SKILL.md": "---\nname: other\ndescription: d\n---\n\n正文"})
        with self.assertRaises(sp.PackError) as ctx:
            sp.install_from_zip(raw, "bad")
        self.assertEqual(ctx.exception.status, 422)
        self.assertIn("标准的 Agent Skills 包", str(ctx.exception))
        self.assertFalse((sp.root() / "bad").exists(), "拒了就不许留半成品")

    def test_zip_pack_id_overrides_top_dir(self):
        raw = self._zip(self.GOOD)
        pack = sp.install_from_zip(raw, pack_id="mine")
        self.assertEqual(pack["id"], "mine")
        self.assertEqual([row["id"] for row in sp.list_packs()], ["mine"])

    def test_zip_id_guessed_from_single_top_dir(self):
        self.assertEqual(sp.install_from_zip(self._zip(self.GOOD))["id"], "demo")

    def test_zip_same_id_without_replace_is_409(self):
        raw = self._zip(self.GOOD)
        sp.install_from_zip(raw, pack_id="z")
        with self.assertRaises(sp.PackError) as ctx:
            sp.install_from_zip(raw, pack_id="z")
        self.assertEqual(ctx.exception.status, 409)

    def test_zip_replace_swaps_content_and_keeps_old(self):
        old = self._zip({"demo/SKILL.md": '---\nname: demo\ndescription: d\n---\n\n旧版'})
        new = self._zip({"demo/SKILL.md": '---\nname: demo\ndescription: d\n---\n\n新版'})
        sp.install_from_zip(old, pack_id="z")
        sp.install_from_zip(new, pack_id="z", replace=True)
        page = sp.read_page("z", "demo/SKILL.md")
        self.assertIn("新版", page["content"])
        self.assertNotIn("旧版", page["content"])
        self.assertTrue(list(sp.trash().iterdir()), "覆盖装的旧包必须进回收站")


class SourceTests(Base):
    """源目录只由后端枚举：界面拿名字与路径，不让用户手打本机路径。"""

    def test_sources_empty_when_dir_missing(self):
        missing = self.base / "no-sources"
        with mock.patch.object(sp, "source_root", return_value=missing):
            self.assertEqual(sp.list_sources(), [])

    def test_sources_lists_subdirs_and_skips_hidden(self):
        root = self.base / "skill-sources"
        (root / "alpha").mkdir(parents=True)
        (root / "beta").mkdir()
        (root / ".git").mkdir()
        (root / "loose.md").write_text("x", encoding="utf-8")
        with mock.patch.object(sp, "source_root", return_value=root):
            rows = sp.list_sources()
        self.assertEqual([row["name"] for row in rows], ["alpha", "beta"])
        self.assertTrue(rows[0]["path"].endswith("alpha"))

    def test_source_root_follows_home(self):
        from app import config
        self.assertEqual(sp.source_root(), config.HOME_ROOT / "skill-sources")


class IndexTests(Base):
    def test_index_empty_without_packs(self):
        self.assertEqual(sp.index_doc(), "")

    def test_index_gives_entry_not_body(self):
        sp.install_from_dir(str(self.src), "demo")
        doc = sp.index_doc()
        self.assertIn(sp.INDEX_HEAD, doc)
        self.assertIn("skill.read", doc)
        self.assertIn("demo/SKILL.md", doc)
        self.assertLessEqual(len(doc), sp.MAX_INDEX_CHARS)
        self.assertNotIn("甲" * 50, doc, "正文不许进上下文")


class MarkTests(Base):
    """输入框里 `/` 点名的技能：只给 pack + path，正文一个字都不进上下文。

    这一层的失败形态很安静：点名被静默丢掉 → 助手按印象发挥；正文被拼进来 →
    上下文被截成残稿；路径没校验 → 模型照着读一个包外文件。
    """

    def test_empty_and_dirty_payload_gives_nothing(self):
        self.assertEqual(sp.skill_digest(None), "")
        self.assertEqual(sp.skill_digest([]), "")
        self.assertEqual(sp.skill_digest([None, 3, "x", {}]), "")
        self.assertEqual(sp.skill_digest([{"pack": "demo"}]), "")

    def test_marks_give_pack_and_path_not_body(self):
        sp.install_from_dir(str(self.src), "demo")
        doc = sp.skill_digest([{"pack": "demo", "path": "demo/SKILL.md"}])
        self.assertIn(sp.MARK_HEAD, doc)
        self.assertIn("demo/SKILL.md", doc)
        self.assertIn("skill.read", doc)
        self.assertIn("pack=", doc)
        self.assertNotIn("甲" * 50, doc, "正文不许进上下文")

    def test_unknown_pack_and_escape_are_dropped(self):
        sp.install_from_dir(str(self.src), "demo")
        for bad in ([{"pack": "nope", "path": "demo/SKILL.md"}],
                    [{"pack": "demo", "path": "../secret.md"}],
                    [{"pack": "demo", "path": "/etc/passwd"}],
                    [{"pack": "demo", "path": "demo/scripts/run.py"}],
                    [{"pack": "demo", "path": "demo/missing.md"}]):
            with self.subTest(bad=bad):
                self.assertEqual(sp.skill_digest(bad), "",
                                 "包 / 路径不成立时不许留下半句清单")

    def test_marks_dedupe_and_cap(self):
        sp.install_from_dir(str(self.src), "demo")
        one = {"pack": "demo", "path": "demo/SKILL.md"}
        doc = sp.skill_digest([one, one, one])
        self.assertEqual(doc.count("- 技能"), 1, "同一条不许写两遍")

        src2 = self.base / "src-two"
        skill = src2 / "other"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text(
            '---\nname: other\ndescription: 另一个技能\n---\n正文\n', encoding="utf-8")
        sp.install_from_dir(str(src2), "two")
        rows = ([{"pack": "demo", "path": "demo/SKILL.md"}]
                + [{"pack": "two", "path": "other/SKILL.md"}] * 4)
        self.assertLessEqual(sp.skill_digest(rows).count("- 技能"), sp.MAX_MARKS)

    def test_mark_name_falls_back_to_folder(self):
        sp.install_from_dir(str(self.src), "demo")
        doc = sp.skill_digest([{"pack": "demo", "path": "demo/SKILL.md"}])
        self.assertIn("「demo」", doc, "没给 name 时取技能目录名")


class MarkWiringTests(Base):
    """点名清单要真的接进这一轮输入：清单生成了却没拼进去，等于用户白点一次。"""

    def test_compose_message_carries_marks_before_body(self):
        sp.install_from_dir(str(self.src), "demo")
        from app import routes_agent as ra          # 重依赖，按需导入
        marks = sp.skill_digest([{"pack": "demo", "path": "demo/SKILL.md"}])
        text = ra._compose_message("照规则写一镜", [], marks=marks)
        self.assertIn("demo/SKILL.md", text)
        self.assertIn("照规则写一镜", text)
        self.assertLess(text.index(sp.MARK_HEAD), text.index("照规则写一镜"),
                        "清单排在正文之前：先知道按哪套规则做，再读需求")
        self.assertNotIn("甲" * 50, text, "正文不许跟着清单进上下文")

    def test_compose_message_without_marks_is_unchanged(self):
        from app import routes_agent as ra
        self.assertEqual(ra._compose_message("就这么写", []), "就这么写")


class ExamplesTests(unittest.TestCase):
    """仓库里的示例必须自己就是标准包 —— 示例腐烂比没有示例更糟。"""

    @staticmethod
    def _packs() -> list[Path]:
        root = ROOT / "examples" / "skill-packs"
        if not root.is_dir():
            return []
        return [p for p in sorted(root.iterdir()) if p.is_dir() and not p.name.startswith(".")]

    def test_every_example_passes_standard(self):
        packs = self._packs()
        self.assertTrue(packs, "少了 skills 示例目录 examples/skill-packs")
        for pack in packs:
            with self.subTest(pack=pack.name):
                rows = [(p.relative_to(pack).as_posix(), p.read_bytes())
                        for p in sorted(pack.rglob("*")) if p.is_file()]
                self.assertEqual(std.check_pack(rows), [], pack.name)

    def test_examples_install_cleanly(self):
        for pack in self._packs():
            with self.subTest(pack=pack.name):
                _reset()
                got = sp.install_from_dir(str(pack))
                self.assertEqual(got["id"], pack.name)
                self.assertTrue(got["entry"].endswith("/SKILL.md"), got["entry"])
                self.assertTrue(got["skills"], "示例里至少要有一个技能")

    def test_suite_example_has_two_skills(self):
        suite = ROOT / "examples" / "skill-packs" / "suite"
        if not suite.is_dir():
            self.skipTest("没有 suite 示例")
        _reset()
        got = sp.install_from_dir(str(suite))
        self.assertEqual(len(got["skills"]), 2)


class AttributionTests(Base):
    def test_third_party_readme_repo_and_license_extracted(self):
        (self.src / "README.md").write_text(
            "# Demo Pack\n\nRepo: https://github.com/octocat/demo-pack\nLicense: [MIT](LICENSE)\n",
            encoding="utf-8",
        )
        pack = sp.install_from_dir(str(self.src), "demo-pack")
        attr = pack["attribution"]
        self.assertEqual(attr["origin"], "third_party")
        self.assertEqual(attr["url"], "https://github.com/octocat/demo-pack")
        self.assertEqual(attr["author"], "octocat")
        self.assertEqual(attr["license"].upper(), "MIT")

    def test_builtin_pack_attribution(self):
        pack = sp.install_from_dir("builtin:ty-film-lab")
        attr = pack["attribution"]
        self.assertEqual(attr["origin"], "builtin")
        self.assertEqual(attr["author"], "听音")
        self.assertEqual(attr["license"], "Apache-2.0")


class RemoteSyncTests(Base):
    def test_parse_repo_url_enforces_https_and_host_allowlist(self):
        ok = sps.parse_repo_url("https://github.com/lixiaoxiao9888-create/forest-laoli-h3.git")
        self.assertEqual(ok["host"], "github.com")
        self.assertEqual(ok["repo"], "forest-laoli-h3")
        self.assertEqual(ok["url"], "https://github.com/lixiaoxiao9888-create/forest-laoli-h3")

        for bad in (
            "http://github.com/a/b",
            "https://127.0.0.1/a/b",
            "https://evil.example.com/a/b",
            "https://user:pass@github.com/a/b",
            "https://github.com/a/b?x=1",
            "https://github.com/only-owner",
        ):
            with self.subTest(url=bad):
                with self.assertRaises(sp.PackError):
                    sps.parse_repo_url(bad)

    def test_strip_zip_wrapper_flattens_github_archive(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("owner-demo-abc1234/README.md", "# Demo\nhttps://github.com/owner/demo\nMIT")
            zf.writestr("owner-demo-abc1234/demo/SKILL.md", SKILL_MD)
        stripped = sps._strip_zip_wrapper(buf.getvalue())
        with zipfile.ZipFile(io.BytesIO(stripped)) as zf:
            names = set(zf.namelist())
        self.assertEqual(names, {"README.md", "demo/SKILL.md"})

    def test_update_pack_rejects_builtin_and_updates_via_zip_fallback(self):
        sp.install_from_dir("builtin:tingyin-director")
        with self.assertRaises(sp.PackError) as ctx:
            sps.update_pack("tingyin-director")
        self.assertEqual(ctx.exception.status, 400)

        (self.src / "README.md").write_text(
            "# Demo\nhttps://github.com/octocat/demo\nMIT\n", encoding="utf-8")
        sp.install_from_dir(str(self.src), "demo")

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("README.md", "# Demo v2\nhttps://github.com/octocat/demo\nMIT\n")
            zf.writestr("demo/SKILL.md", SKILL_MD.replace('version: "1.0"', 'version: "2.0"'))
        with mock.patch.object(sps.shutil, "which", return_value=None), \
                mock.patch.object(sps, "_download_zip", return_value=buf.getvalue()):
            res = sps.update_pack("demo")
        self.assertTrue(res["ok"])
        self.assertEqual(res["via"], "zip-download")
        self.assertEqual(res["pack"]["skills"][0]["version"], "2.0")
        self.assertTrue(list(sp.trash().iterdir()), "更新前旧版必须留底回收站")


class UninstallTests(Base):
    def test_uninstall_moves_to_trash(self):
        sp.install_from_dir(str(self.src), "demo")
        out = sp.uninstall("demo")
        self.assertTrue(out["trashed"])
        self.assertEqual(sp.list_packs(), [])
        self.assertTrue((sp.trash() / out["trashed"]).is_dir(), "卸载必须留底")
        with self.assertRaises(sp.PackError):
            sp.read_page("demo", "demo/SKILL.md")


if __name__ == "__main__":
    unittest.main(verbosity=2)
