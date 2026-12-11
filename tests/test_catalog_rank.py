# -*- coding: utf-8 -*-
"""目录排序与说明（catalog_rank）的用例。

这一层的契约只有一条：**只读声明，不猜型号名**。所以用例的重点不是某个数字，
而是「声明的 tier / family / ops / cost_estimate 怎么影响顺序与说明」以及
「没声明时不许凭名字给结论」——后者是 2026-12-11 用户口径「插件更新只搞插件
适配」的落点：新厂商只加包，主程序一行不改。

运行：
  python tests/test_catalog_rank.py
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import catalog_rank as cr  # noqa: E402


def _est(amount: float, per: str = "", when: dict | None = None) -> dict:
    rule = {"amount": amount, "label": "档位"}
    if per:
        rule["per"] = per
    if when:
        rule["when"] = when
    return {"currency": "CNY", "unit": "次", "rules": [rule]}


VIDEO_CHEAP = {
    "capabilities": {"ops": ["video.t2v"]},
    "kinds": ["video"],
    "family": "seed-2.5",
    "tier": "standard",
    "cost_estimate": _est(0.3, "duration", {"tier": "480p"}),
}


class FormatTest(unittest.TestCase):
    """价格折算与说明拼接：纯数据，不认名字。"""

    def test_unit_price_by_duration(self):
        self.assertAlmostEqual(cr.unit_price(_est(0.3, "duration")), 1.5)
        self.assertAlmostEqual(cr.unit_price(_est(2.0)), 2.0)
        self.assertIsNone(cr.unit_price({}))
        self.assertIsNone(cr.unit_price(None))

    def test_price_text_prefers_per_second(self):
        self.assertEqual(cr.price_text(_est(0.3, "duration")), "¥0.3/秒起")
        self.assertEqual(cr.price_text(_est(0.28)), "¥0.28/次起")

    def test_brief_uses_declared_description(self):
        text = cr.brief("x", {"description": "作者写的说明"})
        self.assertEqual(text, "作者写的说明")

    def test_brief_built_from_data(self):
        text = cr.brief("x", {
            "capabilities": {"ops": ["image.t2i", "image.edit"]},
            "kinds": ["image"],
            "params": {"tier": {"options": [{"value": "1k", "tier": "1K"},
                                            {"value": "2k", "tier": "2K"}]}},
            "cost_estimate": _est(0.05),
        })
        self.assertIn("文生图", text)
        self.assertIn("1K/2K", text)
        self.assertIn("¥0.05/次起", text)

    def test_brief_without_declaration_says_so(self):
        self.assertEqual(cr.brief("seedance-2.5-discount-t2v", {}), "未声明用途与参数")

    def test_kind_never_guessed_from_name(self):
        # 名字里全是视频线索，但没声明 → 不许下结论（端点也只给 `openai`）。
        self.assertEqual(cr.kind_of({"endpoints": ["openai"]}), "")
        self.assertEqual(cr.kind_of({}), "")

    def test_kind_from_declaration(self):
        self.assertEqual(cr.kind_of({"capabilities": {"ops": ["video.i2v"]}}), "video")
        self.assertEqual(cr.kind_of({"kinds": ["audio"]}), "audio")
        self.assertEqual(cr.kind_of({"endpoints": ["openai-video"]}), "video")


class OrderTest(unittest.TestCase):
    """排序：低价优先，同价档内看声明档位，再按基础动作。"""

    def test_priced_before_unpriced(self):
        rows = cr.entries(["no-price", "cheap"], {
            "no-price": {"kinds": ["image"], "tier": "flagship"},
            "cheap": {"kinds": ["image"], "tier": "economy",
                      "cost_estimate": _est(0.05)},
        })
        self.assertEqual([row["name"] for row in rows], ["cheap", "no-price"])

    def test_cheaper_first_across_bands(self):
        rows = cr.entries(["pricey", "cheap"], {
            "pricey": {"kinds": ["image"], "tier": "flagship",
                       "cost_estimate": _est(0.5)},
            "cheap": {"kinds": ["image"], "tier": "economy",
                      "cost_estimate": _est(0.05)},
        })
        self.assertEqual([row["name"] for row in rows], ["cheap", "pricey"])

    def test_tier_breaks_tie_inside_same_band(self):
        rows = cr.entries(["std", "top"], {
            "std": {"kinds": ["image"], "tier": "standard",
                    "cost_estimate": _est(0.30)},
            "top": {"kinds": ["image"], "tier": "flagship",
                    "cost_estimate": _est(0.28)},
        })
        self.assertEqual([row["name"] for row in rows], ["top", "std"])

    def test_basic_action_first_inside_family(self):
        base = {"kinds": ["video"], "family": "seed", "tier": "standard",
                "cost_estimate": _est(0.3, "duration")}
        rows = cr.entries(["seed-multi", "seed-i2v", "seed-t2v"], {
            "seed-multi": {**base, "capabilities": {"ops": ["video.r2v"]}},
            "seed-i2v": {**base, "capabilities": {"ops": ["video.i2v"]}},
            "seed-t2v": {**base, "capabilities": {"ops": ["video.t2v"]}},
        })
        self.assertEqual([row["name"] for row in rows],
                         ["seed-t2v", "seed-i2v", "seed-multi"])


class RecommendTest(unittest.TestCase):
    """推荐标签与默认勾选：都只认声明，都按产物分组。"""

    def _rows(self):
        family = {"kinds": ["video"], "family": "seed", "tier": "standard",
                  "cost_estimate": _est(0.3, "duration")}
        declared = {
            "seed-t2v": {**family, "capabilities": {"ops": ["video.t2v"]}},
            "seed-i2v": {**family, "capabilities": {"ops": ["video.i2v"]}},
            "seed-multi": {**family, "capabilities": {"ops": ["video.r2v"]}},
            "other-t2v": {"kinds": ["video"], "family": "other",
                          "capabilities": {"ops": ["video.t2v"]},
                          "cost_estimate": _est(0.4, "duration")},
            "still": {"kinds": ["image"], "capabilities": {"ops": ["image.t2i"]},
                      "cost_estimate": _est(0.2)},
            "bare": {"kinds": ["image"]},
        }
        return cr.entries(list(declared), declared)

    def test_recommended_needs_declared_ops(self):
        rows = {row["name"]: row for row in self._rows()}
        self.assertTrue(rows["seed-t2v"]["recommended"])
        self.assertFalse(rows["bare"]["recommended"])

    def test_family_takes_one_slot(self):
        rows = {row["name"]: row for row in self._rows()}
        used = [name for name in ("seed-t2v", "seed-i2v", "seed-multi")
                if rows[name]["recommended"]]
        self.assertEqual(len(used), 1)
        # 同族同价时代表是基础动作
        self.assertEqual(used[0], "seed-t2v")

    def test_suggested_keeps_sibling_actions(self):
        rows = {row["name"]: row for row in self._rows()}
        picked = [name for name in ("seed-t2v", "seed-i2v", "seed-multi")
                  if rows[name]["suggested"]]
        self.assertEqual(sorted(picked),
                         ["seed-i2v", "seed-multi", "seed-t2v"])
        self.assertFalse(rows["bare"]["suggested"])

    def test_imported_never_marked(self):
        rows = cr.entries(["a"], {"a": {"kinds": ["image"],
                                        "capabilities": {"ops": ["image.t2i"]}}},
                          imported=["a"])
        self.assertFalse(rows[0]["recommended"])
        self.assertFalse(rows[0]["suggested"])

    def test_prefixed_names_collapse(self):
        rows = cr.entries(["zzai/x", "x"], {"x": {"kinds": ["image"],
                                                  "capabilities": {"ops": ["image.t2i"]}}})
        self.assertEqual([row["name"] for row in rows], ["x"])
        self.assertTrue(rows[0]["declared"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
