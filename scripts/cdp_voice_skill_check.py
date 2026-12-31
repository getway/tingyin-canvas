# -*- coding: utf-8 -*-
"""音色技能三入口 CDP 真实验证。

验四段：
  1. 技能清单：/api/prompt-skills 含 voice-design（音色生成配方），targets 含 audio，
     且 /api/prompt-tasks target=audio 被接受（系统分支生效，响应带 skill）；
  2. 首页：audio 标签「克隆·」chips 仍渲染且点击填入（回归）；
  3. 画布：建 voice 节点 → 面板出现 cpa-bar（提示词技能下拉）→ 下拉含「音色生成配方」
     （voice 节点被识别为 audio 载体、技能按 targets=audio 过滤命中）；
  4. 参数卡：「音色示例」工具按钮仍在（既有三入口不回退）。

一键适配的 LLM 生成环节依赖已配置的对话模型，这里只验 UI 通路与请求构建；
生成质量由配置了模型的真机人工确认（脚本断言到「请求发出前」的所有环节）。
报告写 data/tmp/kb-check/voice-skill-report.json。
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
    # ---------------- 1. API 层 ----------------
    print("[1] 技能清单与 prompt-tasks audio 载体", flush=True)
    page = cdp.Browser.launch().__enter__() if False else None
    with cdp.Browser.launch() as browser:
        page = browser.new_page()
        page.goto(BASE + "/")
        page.wait_for("!!document.body", timeout=15)
        time.sleep(0.5)
        skills_raw = page.eval("""
          fetch('/api/prompt-skills').then(r => r.json()).then(b => {
            const hit = (b.skills || []).find(s => s.id === 'voice-design');
            return JSON.stringify(hit ? {name: hit.name, targets: hit.targets,
              installed: hit.installed, on_demand: hit.on_demand} : 'MISSING');
          })
        """)
        try:
            skills = json.loads(str(skills_raw))
        except (ValueError, TypeError):
            skills = {}
        if isinstance(skills, dict):
            check("技能清单含 voice-design", True, skills.get("name"))
            check("targets 含 audio", "audio" in (skills.get("targets") or []),
                  str(skills.get("targets")))
            check("可被点中（installed 或 on_demand）",
                  skills.get("installed") is not False or skills.get("on_demand") is True,
                  f"installed={skills.get('installed')} on_demand={skills.get('on_demand')}")
        else:
            check("技能清单含 voice-design", False, str(skills_raw)[:120])

        # prompt-tasks target=audio 被接受：200=改写成功；400=人话报错（没配模型）；
        # 502=上游 LLM 报错透传（如 402 余额不足）——能到 502 说明 audio 已进真实生成链路；
        # 只有 422/500 说明 audio target 没被契约接受。
        probe = page.eval("""
          fetch('/api/prompt-tasks', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({task: 'expand', target: 'audio', prompt: '温柔女声'})
          }).then(r => r.text().then(t => JSON.stringify({code: r.status, body: t.slice(0, 160)})))
        """)
        try:
            probe_box = json.loads(str(probe))
            code = int(probe_box.get("code") or 0)
            check("prompt-tasks 接受 target=audio", code in (200, 400, 502),
                  f"code={code} body={probe_box.get('body')}")
        except (ValueError, TypeError):
            check("prompt-tasks 接受 target=audio", False, str(probe)[:120])
        page.close()

        # ---------------- 2. 首页回归 ----------------
        print("[2] 首页 chips 回归", flush=True)
        page = browser.new_page()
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
        clone_chips = [c for c in chips if c.startswith("克隆·")]
        check("首页「克隆·」chips 仍在（≥3）", len(clone_chips) >= 3, str(clone_chips))
        page.close()

        # ---------------- 3. 画布 voice 节点 + 技能下拉 ----------------
        print("[3] 画布 voice 节点技能下拉", flush=True)
        cpage = browser.new_page()
        cpage.goto(BASE + "/h3")
        cpage.wait_for("!!window.__h3 && !!window.__cmm", timeout=30)
        time.sleep(2.5)
        setup = cpage.eval("""
          (function(){
            const H = window.__h3, C = window.__cmm;
            if (!H || !C) return 'NO_GLOBAL';
            const models = (typeof C.catalog === 'function' ? C.catalog() : []) || [];
            const hit = models.find(m => m.id === 'builtin/audio-voicedesign-qwen3');
            if (!hit) return 'NO_MODEL';
            const c = H.boardCenter();
            const n = H.addVoiceNodeAt(c.x, c.y);
            if (!n) return 'NO_NODE';
            n.workflow = hit.workflow;
            n.customModel = { id: hit.id, label: hit.label, kind: 'audio' };
            H.render();
            return 'OK:' + n.id;
          })()
        """)
        check("建 voice 节点并绑定应用", str(setup).startswith("OK"), setup)
        if not str(setup).startswith("OK"):
            cpage.close()
            (OUT / "voice-skill-report.json").write_text(
                json.dumps(ROWS, ensure_ascii=False, indent=1), encoding="utf-8")
            return 1
        node_id = str(setup).split(":", 1)[1]
        cpage.eval(f"""
          (function(){{
            const H = window.__h3;
            if (H.nodeById('{node_id}') && H.openPanel) H.openPanel('{node_id}');
          }})()
        """)
        time.sleep(1.2)
        bar = cpage.eval("!!document.querySelector('.cpa-bar[data-cpa-scope=\"panel\"]')")
        check("面板出现提示词 AI 动作条（cpa-bar）", bar)
        skill_opts = cpage.eval("""
          (function(){
            const bar = document.querySelector('.cpa-bar[data-cpa-scope="panel"]');
            if (!bar) return 'NO_BAR';
            const sel = bar.querySelector('[data-cpa-role="skill"]');
            if (!sel) return 'NO_SEL';
            return JSON.stringify(Array.from(sel.options).map(o => o.textContent));
          })()
        """)
        try:
            opts = json.loads(str(skill_opts))
        except (ValueError, TypeError):
            opts = []
        has_voice = any("音色" in str(o) for o in opts)
        check("技能下拉含「音色生成配方」", has_voice, str(opts)[:120])
        # targetOf 判据：voice 节点应被判成 audio（通过 syncBar 后下拉过滤间接验证，
        # 直接验证：视频/图片配方不该出现在 voice 节点的下拉里）
        check("下拉不含视频/图片专属配方", all("H3" not in str(o) and "生图" not in str(o)
                                              for o in opts), str(opts)[:120])
        voiceex = cpage.eval("!!document.querySelector('#panelTools [data-tool=\"voiceex\"]')")
        check("「音色示例」工具按钮仍在", voiceex)
        cpage.eval(f"""
          (function(){{
            const H = window.__h3;
            const i = H.state.nodes.findIndex(n => n.id === '{node_id}');
            if (i >= 0) {{ H.state.nodes.splice(i, 1); H.render(); H.scheduleSave(); }}
          }})()
        """)
        cpage.close()

    (OUT / "voice-skill-report.json").write_text(
        json.dumps(ROWS, ensure_ascii=False, indent=1), encoding="utf-8")
    fails = [r for r in ROWS if not r["ok"]]
    print(f"\n共 {len(ROWS)} 项，未通过 {len(fails)} 项", flush=True)
    return 0 if not fails else 1


if __name__ == "__main__":
    sys.exit(main())
