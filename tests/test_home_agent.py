"""首页 Agent。隔离服务真实保存画布，仅模拟助手、工具发现和生成执行端。"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from scripts.cdp_full_flow import api, cdp, free_port, start_server  # noqa: E402

MOCK = r"""
(() => {
  const real = window.fetch.bind(window);
  const json = data => new Response(JSON.stringify(data), {headers:{'Content-Type':'application/json'}});
  const sse = (...events) => new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),
    {headers:{'Content-Type':'text/event-stream'}});
  const log = (key, item) => {
    const list = JSON.parse(sessionStorage.getItem(key) || '[]');
    list.push(item);
    sessionStorage.setItem(key, JSON.stringify(list));
  };
  const models = ['image','video'].map(capability => ({
    id:'demo-'+capability, capability, kind:capability, enabled:true, label:'演示'+capability,
    inputs:{images:{max:1}}, params:{aspect_ratio:{options:['16:9','9:16']},
      ...(capability==='video'?{duration_seconds:{min:2,max:10,step:1,default:5},
        resolution:{options:[
          {value:'1280x720',aspect_value:'16:9',tier:'720p',tier_label:'720P · 1280×720'},
          {value:'720x1280',aspect_value:'9:16',tier:'720p',tier_label:'720P · 1280×720'}
        ]}}:{})}
  }));
  Object.assign(models[0], {source_kind:'imported', workflow:'imported/demo.json', output_kind:'image'});
  const tool = {id:models[0].id, key:'demo-alias', workflow:models[0].workflow,
    name:'演示image', runnable:true, modes:['t2i'], default:true};
  window.fetch = async (url, init = {}) => {
    const path = new URL(url.url || url, location.href).pathname;
    const body = typeof init.body==='string' ? JSON.parse(init.body) : {};
    if (path==='/api/agents/state' && sessionStorage.offline) return json({agents:[]});
    if (path==='/api/agents/bind') log('binds',body);
    if (path==='/api/agents/chat') {
      log('chats',body);
      if (body.no_tools && window.answer) {
        if (window.delay) await new Promise(r=>setTimeout(r,450));
        return sse({type:'text',delta:JSON.stringify(window.answer)});
      }
    }
    if (path==='/api/mcp/clients') log('discoveries',1);
    if (path==='/api/gen/models') return json({models});
    if (path==='/api/canvas/resources/tools' && body.class==='image') return json({ok:true,tools:[tool]});
    if (path.startsWith('/api/canvases/') && init.method==='PUT' && !location.pathname.startsWith('/h3/'))
      log('saved',body);
    if (path==='/api/canvas/resources/compose' && body.class==='image') {
      log('compose',body);
      return json({body:{workflow_json:tool.workflow},filled:body.values});
    }
    if (path==='/api/canvas-comfy-tasks' && init.method==='POST') {
      log('runs',body);
      return json({task_id:'rerun'});
    }
    if (path==='/api/canvas-comfy-tasks/rerun')
      return json({status:'succeeded',result:{images:['/static/images/logo.png?rerun']}});
    if (path==='/api/gen/tasks' && init.method==='POST') {
      log('tasks',body);
      return json({task_id:'example'});
    }
    if (path==='/api/gen/tasks/example') {
      if (window.failed) return json({status:'failed',error:'模拟失败'});
      return json({status:'succeeded',result:{url:window.output || '/static/images/logo.png'}});
    }
    if (path==='/api/canvases' && init.method==='POST') log('created',body);
    return real(url,init);
  };
})();
"""

CLIP = r"""(async () => {
  const c=document.createElement('canvas');
  c.width=128; c.height=72;
  const ctx=c.getContext('2d'), stream=c.captureStream(12);
  const recorder=new MediaRecorder(stream), chunks=[];
  recorder.ondataavailable=e=>chunks.push(e.data);
  const stop=new Promise(r=>recorder.onstop=r);
  recorder.start();
  for(let i=0;i<4;i++){
    ctx.fillStyle='darkblue'; ctx.fillRect(0,0,128,72);
    ctx.fillStyle='white'; ctx.fillRect(i*16,8,20,20);
    await new Promise(r=>setTimeout(r,100));
  }
  recorder.stop(); await stop;
  stream.getTracks().forEach(t=>t.stop());
  const fd=new FormData();
  fd.append('files',new Blob(chunks,{type:'video/webm'}),'clip.webm');
  const data=await (await fetch('/api/upload',{method:'POST',body:fd})).json();
  return window.output=data.files[0].url;
})()"""


def home(browser, base):
    page = browser.new_page(viewport=(1280, 720))
    page.send("Page.addScriptToEvaluateOnNewDocument", source=MOCK)
    page.goto(base + "/")
    page.wait_for("!!document.querySelector('#hubToolsToggle') && document.querySelector('#hubCard').getAttribute('aria-busy')==='false'", timeout=8)
    page.wait_for("document.querySelector('#hubChips').textContent.includes('一句话生图')")
    return page


def send(page, text, answer):
    page.eval(f"window.answer={json.dumps(answer)};document.querySelector('#hubPrompt').value={json.dumps(text)};"
              "document.querySelector('#hubSendBtn').click()")


def click(page, selector):
    page.eval(f"document.querySelector('{selector}').click()")


def records(page, key):
    return page.eval(f"JSON.parse(sessionStorage.getItem('{key}')||'[]')")


def confirm(page):
    page.eval("const btn=document.querySelector('[data-agent-act=confirm]');btn.click();btn.click()")
    page.wait_for("location.pathname.startsWith('/h3/') && !!window.__h3?.state?.canvas?.id", timeout=12)
    assert len(records(page, "created")) == 1
    assert len(records(page, "binds")) == 1 and records(page, "binds")[0]["agent_id"] == "chosen"


def attach(page):
    page.eval("""(async () => {
      const file = new File([await (await fetch('/static/images/logo.png')).blob()],'ref.png',{type:'image/png'});
      const input = document.querySelector('#hubFileInput'), data = new DataTransfer();
      data.items.add(file);
      input.files = data.files;
      input.dispatchEvent(new Event('change'));
    })()""")
    page.wait_for("!!document.querySelector('[data-att-rm]')", timeout=5)


def check_direct(page, kind):
    video = kind == "video"
    url = page.eval(CLIP) if video else "/static/images/logo.png"
    if not video:
        attach(page)
    send(page, "生成晨光视频" if video else "生成晨光图片", None)
    page.wait_for("!!document.querySelector('#hubPlanPrompt')", timeout=5)
    assert not records(page, "created") and not records(page, "tasks")
    assert not records(page, "discoveries")
    if video:
        label = page.eval("document.querySelector('[data-plan-field=tier]').selectedOptions[0].textContent")
        assert '720×1280' in label and '1280×720' not in label, label
    page.eval("const prompt=document.querySelector('#hubPlanPrompt');prompt.value='山间晨光，薄雾';"
              "prompt.dispatchEvent(new Event('input'))")
    confirm(page)
    tasks = records(page, "tasks")
    assert len(tasks) == 1 and tasks[0]["prompt"] == "山间晨光，薄雾", tasks
    assert tasks[0]["model_id"] == "demo-" + kind, tasks
    if video:
        assert tasks[0]["params"]["resolution"] == "720x1280", tasks
    else:
        assert tasks[0]["params"]["aspect_ratio"] == "9:16", tasks
    page.eval("new Promise(r=>setTimeout(r,600))")
    before = page.eval("performance.timeOrigin")
    page.send("Page.reload")
    page.wait_for(f"performance.timeOrigin > {before} && document.readyState==='complete'")
    page.wait_for("window.__h3?.state?.nodes?.some(n=>n.nodeKind==='gen')", timeout=10)
    node = page.eval("window.__h3.state.nodes.find(n=>n.nodeKind==='gen')")
    assert node["prompt"] == tasks[0]["prompt"]
    if video:
        assert tasks[0]["params"]["duration_seconds"] == 7
        assert node["type"] == "minimax" and node["segments"][0]["result"]["url"] == url
        page.wait_for("!!document.querySelector('[data-play]')", timeout=5)
        click(page, "[data-play]")
        page.wait_for("Array.from(document.querySelectorAll('video')).some(v=>!v.paused && v.currentTime>0)", timeout=8)
        click(page, "[data-play]")
    else:
        saved = next(n for n in records(page, "saved")[0]["nodes"] if n["nodeKind"] == "gen")
        assert saved["imageModel"] == "demo-alias" and saved["workflow"] == "imported/demo.json", saved
        assert node["type"] == "image" and node["images"][0]["url"] == url
        check_image_bar(page)
        source = page.eval("window.__h3.state.nodes.find(n=>n.nodeKind==='asset')")
        assert source["images"][0]["url"] == tasks[0]["refs"]["images"][0]["url"]
        assert source["images"][0]["url"] == records(page, "chats")[0]["attachments"][0]["url"]
        edge = page.eval("window.__h3.state.connections[0]")
        assert edge["from"] == source["id"] and edge["to"] == node["id"]


def check_image_bar(page):
    page.wait_for("!!document.querySelector('.h3-node[data-id=img_1]')", timeout=5)
    click(page, ".h3-node[data-id=img_1]")
    page.wait_for("!!document.querySelector('.nd-main[data-act=all]')", timeout=5)
    page.wait_for("document.querySelector('.nd-nd[data-act=channel]')?.textContent.includes('演示image')", timeout=5)
    assert not page.eval("document.querySelector('.nd-params')?.textContent.includes('目录里没有')")
    assert page.eval("window.__h3.imageModelOf(window.__h3.nodeById('img_1')).catalogId") == "demo-image"


def check_legacy_binding(browser, base):
    cid = api(base, "/api/canvases", {"title": "旧版首页"})["canvas"]["id"]
    old = {"id": "img_1", "type": "image", "nodeKind": "gen", "x": 160, "y": 140, "w": 360, "h": 270,
           "genTaskId": "example", "imageModel": "demo-image", "prompt": "旧提示词",
           "images": [{"kind": "image", "url": "/static/images/logo.png"}]}
    api(base, "/api/canvases/" + cid, {"nodes": [old], "connections": []}, "PUT")
    page = browser.new_page(viewport=(1280, 720))
    page.send("Page.addScriptToEvaluateOnNewDocument", source=MOCK)
    page.goto(base + "/h3/" + cid)
    page.wait_for("window.__h3?.nodeById('img_1')?.imageModel==='demo-alias'", timeout=5)
    check_image_bar(page)
    current = page.eval("window.__h3.nodeById('img_1')")
    assert current["workflow"] == "imported/demo.json" and current["prompt"] == old["prompt"]
    assert not records(page, "tasks")
    click(page, "[data-nd=run]")
    page.wait_for("!!sessionStorage.runs", timeout=6)
    assert records(page, "compose")[0]["tool"] == "demo-image"
    assert records(page, "runs")[0]["workflow_json"] == "imported/demo.json"
    page.wait_for("JSON.stringify(window.__h3.nodeById('img_1').images).includes('?rerun')", timeout=6)
    external = page.eval("TingyinUI2.homeImageBinding({id:'api/demo',source_kind:'external',capability:'image'})")
    assert external["customModel"]["id"] == "api/demo" and "imageModel" not in external
    assert not page.eval("TingyinUI2.homeImageBinding({id:'missing',source_kind:'builtin',"
                         "workflow:'imported/demo.json',capability:'image'},window.__h3.imageModels)")


def check_tools(page):
    attach(page)
    click(page, "#hubToolsToggle")
    page.wait_for("document.querySelector('#hubMcp')?.options.length===3", timeout=4)
    assert page.eval("document.querySelector('#hubMcp option[value=down]').disabled")
    for selector in ("#hubSkill", "#hubMcp"):
        page.eval(f"document.querySelector('{selector}').selectedIndex=1;"
                  f"document.querySelector('{selector}').dispatchEvent(new Event('change'))")
    send(page, "帮我做古镇晨光", {"intent": "clarify", "reply": "什么风格？", "options": ["国风"]})
    page.wait_for("!!document.querySelector('[data-agent-opt]')", timeout=5)
    page.eval("window.answer={intent:'execute',reply:'确定',plan:{kind:'image',summary:'分镜'}}")
    click(page, "[data-agent-opt]")
    page.wait_for("!!document.querySelector('[data-agent-act=confirm]')", timeout=5)
    assert not page.eval("!!document.querySelector('#hubPlanPrompt')")
    assert not records(page, "created")
    confirm(page)
    page.wait_for("window.__h3.state.nodes.some(n=>n.type==='prompt')", timeout=8)
    assert "远景，青桥晨光" in page.eval("JSON.stringify(window.__h3.state.nodes)")
    chats = records(page, "chats")
    assert chats[0]["no_tools"] and not chats[0]["permission"]["capabilities"]["write"]
    assert chats[1]["messages"][0]["content"] == "帮我做古镇晨光"
    body = chats[2]
    assert body["permission"]["mode"] == "request" and body["agent_id"] == "chosen"
    assert all(t in body["message"] for t in ("古镇晨光", "国风", "mcp__demo__"))
    assert body["attachments"] == chats[0]["attachments"] and body["attachments"][0]["kind"] == "image"
    assert body["skills"] == [{"pack": "story", "path": "shot/SKILL.md", "name": "shot"}]
    assert not records(page, "tasks")
    assert not page.eval("sessionStorage.getItem('tingyin.homeHandoff.v1')")


def check_safety(page):
    send(page, "怎么做视频？", {"intent": "consult", "reply": "咨询答复"})
    page.wait_for("document.querySelector('#hubLive').textContent.includes('咨询答复')", timeout=4)
    answer = {"intent": "execute", "reply": "确认", "plan": {"kind": "image", "prompt": "晨光"}}
    page.eval("window.delay=true")
    send(page, "生成一张图", answer)
    click(page, "[data-agent-act=reset]")
    page.wait_for("!document.querySelector('#hubSendBtn').disabled")
    page.eval("new Promise(r=>setTimeout(r,600))")
    assert page.eval("document.querySelector('#hubLive').hidden")
    page.eval("window.delay=false")
    send(page, "生成一张图", answer)
    page.wait_for("!!document.querySelector('[data-agent-act=cancel]')", timeout=5)
    click(page, "[data-agent-act=cancel]")
    assert not records(page, "tasks") and not records(page, "created")
    page.eval("window.failed=true")
    send(page, "生成一张图", answer)
    page.wait_for("!!document.querySelector('#hubPlanPrompt')", timeout=5)
    click(page, "[data-agent-act=confirm]")
    page.wait_for("document.querySelector('#hubLive').textContent.includes('模拟失败')", timeout=6)
    assert len(records(page, "tasks")) == 1 and not records(page, "created")


def fake_rpc(server, method, params, session=""):
    if server["id"] == "down":
        raise OSError("模拟离线")
    if method == "initialize":
        return {}, "session"
    if method == "tools/list":
        return {"tools": [{"name": "lookup", "description": "查取景地",
                           "annotations": {"readOnlyHint": True},
                           "inputSchema": {"type": "object", "properties": {}}}]}, session
    assert method == "tools/call" and params["name"] == "lookup"
    return {"content": [{"type": "text", "text": "取景地为青桥"}]}, session


def upstream(request):
    """保留真实的对话协议、工具权限与流式解析，只替换最外层模型响应。"""
    body = json.loads(request.content)
    names = {t["function"]["name"] for t in body.get("tools", [])}
    history = json.dumps(body["messages"], ensure_ascii=False)
    results = [m["content"] for m in body["messages"] if m["role"] == "tool"]
    if not names:
        assert "direct" in history
        plan = {"kind": "video" if "生成晨光视频" in history else "image",
                "ratio": "9:16", "duration": 7, "prompt": "山间晨光"}
        delta = {"content": json.dumps({"intent": "execute", "reply": "请确认", "plan": plan})}
    elif "mcp__demo__" in history and "青桥晨光" not in history:
        assert "shot/SKILL.md" in history
        if not results:
            calls = [("skill_read", {"pack": "story", "path": "shot/SKILL.md"}), ("mcp__demo__lookup", {})]
        else:
            assert "先写景别" in "".join(results) and "取景地为青桥" in "".join(results), results
            calls = [("node_create", {"node_type": "prompt", "text": "远景，青桥晨光"})]
        assert all(name in names for name, _ in calls)
        delta = {"tool_calls": [{"id": f"call_{i}", "index": i, "type": "function",
                                 "function": {"name": name, "arguments": json.dumps(args)}}
                                for i, (name, args) in enumerate(calls)]}
    else:
        delta = {"content": "已添加提纲"}
    frame = json.dumps({"choices": [{"delta": delta, "finish_reason": None}]})
    return httpx.Response(200, headers={"Content-Type": "text/event-stream"},
                          content=f"data: {frame}\n\ndata: [DONE]\n\n".encode())


def configure_agents(home_dir):
    from app import agent_store, skill_packs
    for aid in ("first", "chosen"):
        agent_store.upsert({"name": aid, "type": "openai-http", "models": ["planner"],
                            "base_url": "http://127.0.0.1:1/v1"}, aid)
        agent_store.mark_tested(aid, True)
    agent_store.bind("__global__", "chosen")
    source = Path(home_dir) / "tmp" / "story" / "shot"
    source.mkdir(parents=True)
    (source / "SKILL.md").write_text(
        "---\nname: shot\ndescription: 分镜构图\n---\n\n先写景别，再写地点。", encoding="utf-8")
    skill_packs.install_from_dir(str(source.parent), "story")


def fake_client(url, timeout):
    return httpx.AsyncClient(transport=httpx.MockTransport(upstream), timeout=timeout)


def check_fallback(page):
    page.eval("sessionStorage.offline='1'")
    page.goto(page.eval("location.href"))
    page.wait_for("document.querySelector('#hubCard')?.getAttribute('aria-busy')==='false'")
    send(page, "生成一张山间晨光的插画", None)
    page.wait_for("!!document.querySelector('#hubPlanPrompt')", timeout=5)
    assert not records(page, "chats") and not records(page, "tasks")
    click(page, "[data-agent-act=cancel]")


def run_checks():
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as home_dir, patch.dict(
            os.environ, SIMPLE_HOME=home_dir, SIMPLE_PORT="0"):
        port = free_port()
        previous = set(threading.enumerate())
        server = start_server(port)
        base = f"http://{cdp.LOOPBACK}:{port}"
        try:
            configure_agents(home_dir)
            servers = [{"id": sid, "url": "http://127.0.0.1:1/mcp", "allow_tools": [], "deny_tools": []}
                       for sid in ("demo", "down")]
            with (patch("app.mcp_client.load_servers", return_value=servers),
                  patch("app.mcp_client._rpc", new=fake_rpc),
                  patch("app.agent_providers.openai_http._key", return_value=""),
                  patch("app.agent_providers.openai_http._async_client", new=fake_client),
                  cdp.Browser.launch(headless=True) as browser):
                check_direct(home(browser, base), "image")
                check_direct(home(browser, base), "video")
                check_legacy_binding(browser, base)
                check_tools(home(browser, base))
                check_safety(home(browser, base))
                check_fallback(home(browser, base))
                assert not browser.exceptions, browser.exceptions
        finally:
            server.should_exit = True
            for thread in set(threading.enumerate()) - previous:
                if thread.name.endswith("(run)"):
                    thread.join(timeout=5)


class HomeAgentTests(unittest.TestCase):
    @unittest.skipIf(os.environ.get("TINGYIN_SKIP_BROWSER"), "要求跳过浏览器测试")
    def test_home_agent(self):
        subprocess.run([sys.executable, "-B", str(Path(__file__).resolve()), "--run"], check=True, timeout=150)


if __name__ == "__main__":
    if "--run" in sys.argv:
        run_checks()
    else:
        unittest.main(verbosity=2)
