"""真实浏览器验证设置、独立模型、素材直传和切回工作流。只替换生成执行器。"""
import os
import wave
import sys
import time
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import cdp_full_flow as flow


def check(page, base):
    page.goto(base + "/settings?tab=general")
    page.wait_for("document.querySelector('#nativeInfo')?.textContent.includes('H3')", timeout=25)
    cid = flow.api(base, "/api/canvases", {"title": "独立推理", "kind": "h3"})["canvas"]["id"]
    page.goto(base + "/h3/" + cid)
    page.wait_for("window.__h3?.state?.canvas && window.__cmm?.catalog().some(m=>m.provider==='native')",
                  timeout=30)
    if not flow.click(page, '.h3-empty [data-act="add-imagegen"]'):
        flow.click(page, '.h3-nav[data-act="add-imagegen"]')
    page.wait_for("window.__h3.state.nodes.length>0", timeout=10)
    page.eval("document.querySelector('.h3-node')?.click()")
    page.wait_for("""!!document.querySelector('.nd-nd[data-act="channel"]')""", timeout=10)
    time.sleep(0.6)
    assert flow.click(page, '.nd-nd[data-act="channel"]')
    page.wait_for("""!!document.querySelector('[data-card-vendor="@local"]')""", timeout=10)
    assert flow.click(page, '[data-card-vendor="@local"]')
    page.wait_for("""!!document.querySelector('[data-extmodel="native/image"]:not([hidden])')""", timeout=10)
    assert flow.click(page, '[data-extmodel="native/image"]')
    page.wait_for("window.__h3.state.nodes.at(-1).channelId==='__local_media__'", timeout=10)
    result = page.eval("""(async()=>{
      const n=window.__h3.state.nodes.at(-1), m=window.__cmm;
      m.pick('',n);
      const old=n.channelId || '';
      m.pick('native/image',n);
      const post=async(u,b)=>(await fetch(u,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify(b)})).json();
      const ref=await post('/api/upload/ensure',{url:'/assets/input/test.png',channel_id:n.channelId});
      const r=await post('/api/canvas/resources/compose',{node:n,values:{prompt:'tea',seed:42},
        refs:{images:[ref.comfy_name]}});
      const task=await post('/api/canvas-comfy-tasks',{...r.body,filled:r.filled,snapshot:{node_id:n.id}});
      m.pick('',n);
      return [ref.comfy_name,task.status,(n.channelId||'')===old];
    })()""")
    assert result == ["/assets/input/test.png", "queued", True], result
    payload = flow.SHOTS[-1]
    assert payload["model_id"] == "native/image" and payload["prompt"] == "tea", payload
    assert payload["refs"]["images"] == ["/assets/input/test.png"], payload
    assert payload["params"]["seed"] == 42, payload
    page.eval("""(() => {
      const h=window.__h3;
      h.addVoiceNodeAt(100,100);
      const n=h.state.nodes.at(-1);
      window.__cmm.pick('native/audio',n);
      h.setPromptOf(n,'gentle rain');
      h.render();
      document.querySelector('.h3-node[data-id="' + n.id + '"]').click();
    })()""")
    time.sleep(0.6)
    assert flow.click(page, '[data-nd="run"]')
    page.wait_for("window.__h3.state.nodes.at(-1).images[0]?.kind==='audio'", timeout=10)
    assert flow.SHOTS[-1]["model_id"] == "native/audio"
    assert flow.SHOTS[-1]["prompt"] == "gentle rain"


def main(home):
    os.environ.update(SIMPLE_HOME=str(home), SIMPLE_NATIVE_BIN=sys.executable,
                      SIMPLE_NATIVE_MODELS=str(home / "models"))
    for folder in ("DATA", "ASSET", "LOG"):
        os.environ["SIMPLE_" + folder + "_DIR"] = str(home / folder.lower())
    from app import native_setup
    for name in ("diffusion_models/h3_ref2va_int8", "vae/h3_video", "vae/h3_audio", "text_encoders/qwen_32b"):
        path = home / "models" / (name + ".safetensors")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"fixture")
    native_setup.save(True, "")
    flow.install_fake_executor(home / "output")
    from app import tasks, native_models
    native_models.procutil.ffmpeg_available = lambda: True
    with wave.open(str(home / "output" / "test.wav"), "wb") as wav:
        wav.setparams((1, 2, 8000, 0, "NONE", ""))
        wav.writeframes(bytes(1600))
    original = tasks.get

    def audio_task(tid):
        job = original(tid)
        if job and job["model_id"] == "native/audio":
            job["result"] = {"items": [{"kind": "audio", "url": "/assets/output/test.wav"}]}
        return job
    tasks.get = audio_task
    port = flow.free_port()
    server = flow.start_server(port)
    try:
        with flow.cdp.Browser.launch(headless=True) as browser:
            check(browser.new_page(viewport=(1280, 720)), f"http://127.0.0.1:{port}")
            assert not browser.console_errors, browser.console_errors
    finally:
        server.should_exit = True


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        main(Path(folder))
    print("独立推理浏览器检查通过")
