# -*- coding: utf-8 -*-
"""音色生成/克隆两个新内置应用的 CDP 真实验证。

覆盖对象：
  builtin/audio-voicedesign-qwen3  （音色设计 · Qwen3-TTS：描述造音色）
  builtin/audio-voiceclone-indextts（音色克隆 · IndexTTS 2.5：参考音频克隆+情绪）

每个应用各验四段：
  1. 应用页：/apps 出现卡片；示例卡渲染、点复制真的写剪贴板、点卡填入提示词框；
  2. 首页：audio 标签 chips 出现对应前缀（qwen3 →「Q声·」），点击填入输入框；
  3. 画布：建 voice 节点绑定该应用，参数卡（#cmmParams / .ndpp-cp）出现自定义参数标签
     （qwen3 →「试音台词」「发挥度」；indextts →「情绪控制」「语速倍率」）；
  4. 目录：__cmm.catalog() 条目参数键齐全。

只验 UI 与数据通路，不实跑生成。
报告写 data/tmp/kb-check/voice-apps2-report.json。
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
for _p in (ROOT, ROOT / "scripts"):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

import cdp  # noqa: E402

BASE = "http://127.0.0.1:3200"
OUT = ROOT / "data" / "tmp" / "kb-check"
OUT.mkdir(parents=True, exist_ok=True)

ROWS: list[dict] = []


def check(name: str, ok, detail=""):
    ROWS.append({"name": name, "ok": bool(ok), "detail": str(detail)[:300]})
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f" | {str(detail)[:140]}" if detail else ""), flush=True)


APPS = [
    {
        "id": "builtin/audio-voicedesign-qwen3",
        "label_hit": "音色设计 · Qwen3-TTS",
        "app_page_hit": "音色设计",
        "chip_prefix": "Q声·",
        "param_labels": ["试音台词", "发挥度"],
        "param_keys": ["prompt", "c_speech_text", "c_temperature", "seed"],
        "prompt_min": 6,
    },
    {
        "id": "builtin/audio-voiceclone-indextts",
        "label_hit": "音色克隆 · IndexTTS 2.5",
        "app_page_hit": "音色克隆",
        "chip_prefix": "克隆·",
        "chip_min": 3,
        "param_labels": ["情绪控制", "语速倍率"],
        "param_keys": ["prompt", "c_emotion_mode", "c_emo_text", "c_duration_factor"],
        "prompt_min": 3,
    },
]


def run_app(app: dict, browser) -> None:
    aid = app["id"]
    short = aid.rsplit("/", 1)[1]
    print(f"\n===== {aid} =====", flush=True)

    # ---------------- 1. 应用页 ----------------
    print("[1] 应用页", flush=True)
    page = browser.new_page()
    page.goto(BASE + "/apps")
    page.wait_for(
        "document.body.textContent.indexOf('" + app["app_page_hit"] + "')>=0",
        timeout=25)
    time.sleep(1.0)
    # /apps 卡片是点击跳转型（无 <a href>），找含应用 label 的最小卡片，点它验证跳转
    nav = page.eval("""
      (function(){
        const label = document.body.textContent.indexOf('%HIT%') >= 0 ? 'TEXT_OK' : 'NO_TEXT';
        const cards = Array.from(document.querySelectorAll('a,button,div,li')).filter(el =>
          el.children.length <= 8 && (el.textContent || '').indexOf('%HIT%') >= 0
          && (el.textContent || '').length < 300);
        const el = cards[cards.length - 1];
        if (!el) return label + '|NO_CARD';
        el.click();
        return label + '|' + location.pathname + location.search;
      })()
    """.replace("%HIT%", app["label_hit"]))
    time.sleep(1.2)
    nav_url = str(nav).split("|", 1)[1]
    # 卡片点击的真实交互：同页 query 切详情（/apps?id=builtin%2F<id>）
    nav_ok = str(nav).startswith("TEXT_OK") and short in nav_url
    check("应用页出现卡片且点击跳转", nav_ok, nav)

    page.goto(BASE + "/model-app?id=" + aid)
    page.wait_for(
        "document.body.textContent.indexOf('" + app["app_page_hit"] + "')>=0",
        timeout=25)
    time.sleep(1.5)
    ex_cards = page.eval("document.querySelectorAll('.sx-card').length")
    ex_copies = page.eval("document.querySelectorAll('.sx-copy').length")
    check(f"示例卡渲染（sx-card ≥ {app['prompt_min']}）",
          ex_cards >= app["prompt_min"], f"sx-card={ex_cards}")
    check("复制按钮渲染（sx-copy ≥ 1）", ex_copies >= 1, f"sx-copy={ex_copies}")

    # 点复制 → 数据通路（无头环境剪贴板写权限被拒，stub 接住复制的文本）
    clip = page.eval("""
      (async function(){
        const btn = document.querySelector('.sx-copy');
        if (!btn) return 'NO_BTN';
        let got = '';
        const desc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'clipboard');
        Object.defineProperty(navigator, 'clipboard', { value: {
          writeText: (t) => { got = t; return Promise.resolve(); }
        }, configurable: true });
        btn.click();
        await new Promise(r => setTimeout(r, 600));
        if (desc) Object.defineProperty(navigator, 'clipboard', desc);
        return got;
      })()
    """)
    check("点复制文本正确进入剪贴板调用", isinstance(clip, str) and len(clip) > 10,
          f"len={len(str(clip))}")

    # 点示例卡填表单
    filled = page.eval("""
      (function(){
        const card = document.querySelector('.sx-card');
        if (!card) return '';
        card.click();
        const input = document.getElementById('promptInput');
        return input ? (input.value || '').slice(0, 40) : '';
      })()
    """)
    check("点示例卡填入提示词", len(filled) > 5, filled)

    # 应用页参数区（渲染端由 model-app.js 渲染 params 描述）
    params_html = page.eval(
        "(document.querySelector('.param-panel,#paramBlock,.params-block')||document.body)"
        ".textContent.slice(0, 4000)")
    for lab in app["param_labels"]:
        check(f"应用页参数区含「{lab}」", lab in params_html)

    # ---------------- 2. 首页 chips ----------------
    print("[2] 首页 audio 标签", flush=True)
    page.goto(BASE + "/")
    page.wait_for("!!document.querySelector('.hub-tab,[data-hub-tab]')", timeout=25)
    time.sleep(1.0)
    page.eval("""
      (function(){
        const tab = Array.from(document.querySelectorAll('[data-hub-tab]'))
          .find(b => b.dataset.hubTab === 'audio');
        if (tab) tab.click();
      })()
    """)
    time.sleep(0.8)
    chips = page.eval("""
      Array.from(document.querySelectorAll('.hub-chip')).map(b => (b.textContent || '').trim())
    """)
    prefix = app.get("chip_prefix")
    hits = [c for c in chips if c.startswith(prefix)]
    min_chips = app.get("chip_min", 2)
    check(f"首页出现「{prefix}」chips（≥{min_chips}）", len(hits) >= min_chips, str(hits))
    fill_ok = page.eval("""
      (function(){
        const chip = Array.from(document.querySelectorAll('.hub-chip'))
          .find(b => (b.textContent || '').indexOf('%PREFIX%') >= 0);
        if (!chip) return '';
        chip.click();
        const ta = document.getElementById('hubPrompt');
        return ta ? (ta.value || '').slice(0, 30) : '';
      })()
    """.replace("%PREFIX%", prefix))
    check("点 chip 填入首页输入框", len(fill_ok) > 8, fill_ok)

    page.close()

    # ---------------- 3. 画布节点 ----------------
    print("[3] 画布 voice 节点 + 参数卡", flush=True)
    cpage = browser.new_page()
    cpage.goto(BASE + "/h3")
    cpage.wait_for("!!window.__h3 && !!window.__cmm", timeout=30)
    time.sleep(2.0)
    setup = cpage.eval("""
      (function(){
        const H = window.__h3, C = window.__cmm;
        if (!H || !C) return 'NO_GLOBAL';
        const models = (typeof C.catalog === 'function' ? C.catalog() : []) || [];
        const hit = models.find(m => m.id === '%AID%');
        if (!hit) return 'NO_MODEL';
        const c = H.boardCenter();
        const n = H.addVoiceNodeAt(c.x, c.y);
        if (!n) return 'NO_NODE';
        n.workflow = hit.workflow;
        n.customModel = { id: hit.id, label: hit.label };
        H.render();
        return 'OK:' + n.id;
      })()
    """.replace("%AID%", aid))
    check("建 voice 节点并绑定应用", str(setup).startswith("OK"), setup)
    if not str(setup).startswith("OK"):
        cpage.close()
        return
    node_id = str(setup).split(":", 1)[1]
    cpage.eval(f"""
      (function(){{
        const H = window.__h3;
        const n = H.nodeById('{node_id}');
        if (n && H.openPanel) H.openPanel('{node_id}');
      }})()
    """)
    time.sleep(1.0)
    # 参数卡：右侧面板 #cmmParams 或底栏合并卡 .ndpp-cp（#paramPill 是比例/清晰度那套，别去）
    cp_html = cpage.eval("""
      (document.getElementById('cmmParams') ||
       document.querySelector('.nd-param-pop .ndpp-cp') ||
       {textContent:''}).textContent.slice(0, 3000)
    """)
    for lab in app["param_labels"]:
        check(f"参数卡含「{lab}」", lab in cp_html, cp_html[:80])

    # ---------------- 4. 目录条目 ----------------
    keys = cpage.eval("""
      (function(){
        const C = window.__cmm;
        const m = (typeof C.catalog === 'function' ? C.catalog() : [])
          .find(x => x.id === '%AID%');
        return m ? Object.keys(m.params || {}) : [];
      })()
    """.replace("%AID%", aid))
    check("目录条目参数键齐全", sorted(keys) == sorted(app["param_keys"]), str(keys))

    # 清理测试节点：__h3 未导出删除函数，直接操作 state + render
    cpage.eval(f"""
      (function(){{
        const H = window.__h3;
        const i = H.state.nodes.findIndex(n => n.id === '{node_id}');
        if (i >= 0) {{ H.state.nodes.splice(i, 1); H.render(); H.scheduleSave(); }}
      }})()
    """)
    cpage.close()


def main() -> int:
    with cdp.Browser.launch() as browser:
        for app in APPS:
            run_app(app, browser)

    (OUT / "voice-apps2-report.json").write_text(
        json.dumps(ROWS, ensure_ascii=False, indent=1), encoding="utf-8")
    fails = [r for r in ROWS if not r["ok"]]
    print(f"\n共 {len(ROWS)} 项，未通过 {len(fails)} 项", flush=True)
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
