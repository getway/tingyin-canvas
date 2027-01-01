# -*- coding: utf-8 -*-
"""音色设计三入口 CDP 真实验证。

验四件事：
  1. 应用页：/apps 里出现「音色设计」，示例卡与复制按钮渲染、点复制真的写剪贴板；
  2. 首页：audio 标签 chips 出现「音色·」快捷示例，点击填入输入框；
  3. 画布：voice 节点选音色设计工具后，面板出现「音色示例」按钮，点开菜单
     （填入/复制），点填入真的写进提示词框；
  4. 参数卡：音色设计节点的参数区出现 c_speech_text / c_space 等自定义参数。

只验 UI 与数据通路，不实跑生成（生成链路已由 ComfyUI 直测覆盖）。
报告写 data/tmp/kb-check/voicedesign-report.json。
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


def main() -> int:
    with cdp.Browser.launch() as browser:
        page = browser.new_page()

        # ---------------- 1. 应用页 ----------------
        print("[1] 应用页", flush=True)
        page.goto(BASE + "/apps")
        page.wait_for("!!document.querySelector('.app-card,.model-card,[data-app-id]') || document.body.textContent.indexOf('音色设计')>=0", timeout=25)
        time.sleep(1.2)
        hit = page.eval("""
          (function(){
            const cards = Array.from(document.querySelectorAll('a,button,div')).filter(el =>
              el.children.length <= 6 && /音色设计/.test(el.textContent || '') &&
              !/音色设计器|音色设计工具/.test(el.textContent || ''));
            const el = cards.find(c => (c.getAttribute('href') || '').indexOf('audio-voicedesign') >= 0)
              || cards.find(c => (c.textContent || '').length < 200);
            return el ? ((el.getAttribute('href') || el.closest('[href]') || {}).href || el.textContent.slice(0, 60)) : '';
          })()
        """)
        check("应用页出现「音色设计」", bool(hit), hit)

        page.goto(BASE + "/model-app?id=builtin/audio-voicedesign-h3")
        page.wait_for("document.body.textContent.indexOf('音色设计')>=0", timeout=25)
        time.sleep(1.5)
        n_prompts = page.eval("(JSON.parse(document.getElementById('modelAppState')?.textContent||'{}').model?.examples?.prompts||[]).length") if page.eval("!!document.getElementById('modelAppState')") else None
        ex_cards = page.eval("document.querySelectorAll('.sx-card').length")
        ex_copies = page.eval("document.querySelectorAll('.sx-copy').length")
        pe_chips = page.eval("document.querySelectorAll('.pe-chip').length")
        check("示例卡渲染（sx-card ≥ 6）", ex_cards >= 6, f"sx-card={ex_cards}")
        check("复制按钮渲染（sx-copy ≥ 6）", ex_copies >= 6, f"sx-copy={ex_copies}")
        check("提示词下示例 chips 渲染（pe-chip ≥ 6）", pe_chips >= 6, f"pe-chip={pe_chips}")
        check("demo 音频挂载", page.eval("!!(document.querySelector('#coverImg')||{}).src || document.body.innerHTML.indexOf('voicedesign-sample')>=0"),
              page.eval("(document.querySelector('#coverImg')||{src:''}).src"))

        # 点复制 → 数据通路（无头环境剪贴板写权限被拒，用 stub 接住复制的文本）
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
        check("点复制文本正确进入剪贴板调用", isinstance(clip, str) and len(clip) > 30, f"len={len(str(clip))}")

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
        check("点示例卡填入提示词", len(filled) > 10, filled)

        # 参数区出现自定义参数
        params_html = page.eval("(document.querySelector('.param-panel,#paramBlock,.params-block')||document.body).textContent.slice(0,4000)")
        check("参数区含「试音台词」", "试音台词" in params_html)
        check("参数区含「收音距离」", "收音距离" in params_html)

        # ---------------- 2. 首页 ----------------
        print("[2] 首页 audio 标签", flush=True)
        page.goto(BASE + "/")
        page.wait_for("!!document.querySelector('.hub-tab,[data-hub-tab]')", timeout=25)
        time.sleep(1.0)
        page.eval("""
          (function(){
            const tab = Array.from(document.querySelectorAll('[data-hub-tab]')).find(b => b.dataset.hubTab === 'audio');
            if (tab) tab.click();
          })()
        """)
        time.sleep(0.8)
        chips = page.eval("""
          Array.from(document.querySelectorAll('.hub-chip')).map(b => (b.textContent || '').trim())
        """)
        voice_chips = [c for c in chips if c.startswith("音色·")]
        check("首页出现音色示例 chips（≥4）", len(voice_chips) >= 4, str(voice_chips))
        fill_ok = page.eval("""
          (function(){
            const chip = Array.from(document.querySelectorAll('.hub-chip')).find(b => (b.textContent || '').indexOf('音色·') >= 0);
            if (!chip) return '';
            chip.click();
            const ta = document.getElementById('hubPrompt');
            return ta ? (ta.value || '').slice(0, 30) : '';
          })()
        """)
        check("点 chip 填入首页输入框", len(fill_ok) > 8, fill_ok)

        # ---------------- 3. 画布节点 ----------------
        print("[3] 画布 voice 节点", flush=True)
        page.goto(BASE + "/h3")
        page.wait_for("!!window.__h3 && !!window.__cmm", timeout=30)
        time.sleep(2.0)
        # 建 voice 节点并绑定音色设计（addVoiceNodeAt 内部已 render + openPanel）
        setup = page.eval("""
          (function(){
            const H = window.__h3, C = window.__cmm;
            if (!H || !C) return 'NO_GLOBAL';
            const models = (typeof C.catalog === 'function' ? C.catalog() : []) || [];
            const hit = models.find(m => m.id === 'builtin/audio-voicedesign-h3');
            if (!hit) return 'NO_MODEL';
            const c = H.boardCenter();
            const n = H.addVoiceNodeAt(c.x, c.y);
            if (!n) return 'NO_NODE';
            n.workflow = hit.workflow;
            n.customModel = { id: hit.id, label: hit.label };
            H.render();
            return 'OK:' + n.id;
          })()
        """)
        check("建 voice 节点并绑定音色设计", str(setup).startswith("OK"), setup)
        if not str(setup).startswith("OK"):
            (OUT / "voicedesign-report.json").write_text(json.dumps(ROWS, ensure_ascii=False, indent=1), encoding="utf-8")
            return 1
        node_id = str(setup).split(":", 1)[1]
        # 面板已随 addVoiceNodeAt 自动打开，确认后再补一次（幂等）
        page.eval(f"""
          (function(){{
            const H = window.__h3;
            const n = H.nodeById('{node_id}');
            if (n && H.openPanel) H.openPanel('{node_id}');
          }})()
        """)
        time.sleep(1.0)
        has_btn = page.eval("!!document.querySelector('#panelTools [data-tool=\"voiceex\"]')")
        check("面板出现「音色示例」按钮", has_btn)

        # 点开菜单
        page.eval("document.querySelector('#panelTools [data-tool=\"voiceex\"]').click()")
        time.sleep(0.5)
        rows_n = page.eval("document.querySelectorAll('#voiceExPop .vx-row').length")
        check("音色示例菜单渲染（≥6 行）", rows_n >= 6, f"rows={rows_n}")
        # 复制动作 → 数据通路（stub 剪贴板接住文本；无头环境真剪贴板写被拒）
        copy_ok = page.eval("""
          (async function(){
            const btn = document.querySelector('#voiceExPop [data-vx-copy]');
            if (!btn) return 'NO_BTN';
            let got = '';
            const desc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'clipboard');
            Object.defineProperty(navigator, 'clipboard', { value: {
              writeText: (t) => { got = t; return Promise.resolve(); }
            }, configurable: true });
            btn.click();
            await new Promise(r => setTimeout(r, 500));
            if (desc) Object.defineProperty(navigator, 'clipboard', desc);
            const t = document.body.textContent || '';
            const toast_ok = t.indexOf('音色描述已复制') >= 0;
            return (got.length > 30 ? 'TEXT_OK' : 'NO_TEXT:' + got) + '|' + (toast_ok ? 'TOAST_OK' : 'NO_TOAST');
          })()
        """)
        check("菜单复制文本进剪贴板且出提示", str(copy_ok) == "TEXT_OK|TOAST_OK", copy_ok)
        fill2 = page.eval("""
          (function(){
            const btn = document.querySelector('#voiceExPop [data-vx-fill]');
            if (!btn) return 'NO_BTN';
            btn.click();
            const box = document.getElementById('promptBox');
            return box ? (box.textContent || '').slice(0, 30) : '';
          })()
        """)
        check("菜单填入写进提示词框", len(fill2) > 8, fill2)
        menu_closed = page.eval("document.getElementById('voiceExPop').hidden")
        check("填入后菜单收起", bool(menu_closed))

        # ---------------- 4. 画布参数区 ----------------
        print("[4] 画布参数区", flush=True)
        params_n = page.eval("""
          (function(){
            const H = window.__cmm;
            const n = H.spec ? H.spec('builtin/audio-voicedesign-h3') : null;
            return n ? Object.keys(n.params || {}).length : 0;
          })()
        """)
        check("目录条目参数 ≥ 7", int(params_n or 0) >= 7, f"n={params_n}")
        # 参数卡：右侧面板 #cmmParams（openPanel 即由 renderParamsBlock 渲染），
        # 或底栏合并卡 .ndpp-cp。#paramPill 的弹层是比例/清晰度那套（voice 没有
        # 对应分支，只会显示 image 段），断言别去那里找。
        page.eval(f"""
          (function(){{
            const H = window.__h3;
            if (H.nodeById('{node_id}') && H.openPanel) H.openPanel('{node_id}');
          }})()
        """)
        time.sleep(0.8)
        cp_html = page.eval("""
          (document.getElementById('cmmParams') ||
           document.querySelector('.nd-param-pop .ndpp-cp') ||
           {textContent:''}).textContent.slice(0, 3000)
        """)
        check("参数卡含「试音台词」", "试音台词" in cp_html, cp_html[:80])
        check("参数卡含「收音距离」", "收音距离" in cp_html)

        # 清理测试节点：__h3 未导出删除函数，直接操作 state + render
        page.eval(f"""
          (function(){{
            const H = window.__h3;
            const i = H.state.nodes.findIndex(n => n.id === '{node_id}');
            if (i >= 0) {{ H.state.nodes.splice(i, 1); H.render(); H.scheduleSave(); }}
          }})()
        """)

    (OUT / "voicedesign-report.json").write_text(
        json.dumps(ROWS, ensure_ascii=False, indent=1), encoding="utf-8")
    fails = [r for r in ROWS if not r["ok"]]
    print(f"\n共 {len(ROWS)} 项，未通过 {len(fails)} 项", flush=True)
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
