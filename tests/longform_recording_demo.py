"""从隔离浏览器采集真实界面帧，保存无配乐的教程素材；不读取用户画布。"""
from __future__ import annotations

import base64
import json
from pathlib import Path
import subprocess
import time


def recorder_browser_check(page):
    """真实 MediaRecorder 编码，替换授权选择器和磁盘句柄；不申请系统分享。"""
    page.eval(r"""(() => {
      const native = { picker: window.showSaveFilePicker, share: navigator.mediaDevices.getDisplayMedia };
      window.__recordCheck = { native, chunks: [], closed: false };
      const c = document.createElement('canvas'); c.width=320; c.height=180;
      const ctx=c.getContext('2d'); let frame=0;
      window.__recordCheck.timer=setInterval(()=>{ctx.fillStyle=frame++%2?'#334c70':'#6e4c70';ctx.fillRect(0,0,320,180);},50);
      window.showSaveFilePicker=async()=>({name:'browser-check.webm',createWritable:async()=>({
        write:async blob=>{window.__recordCheck.chunks.push(blob);},close:async()=>{window.__recordCheck.closed=true;},abort:async()=>{}})});
      navigator.mediaDevices.getDisplayMedia=async()=>c.captureStream(20);
      window.__lfdUx.recorder.open();
    })()""")
    for action in ("choose", "start"):
        page.eval(f"document.querySelector('[data-lfr={action}]').click()")
        phase = "ready" if action == "choose" else "recording"
        page.wait_for(f"window.__lfdUx.recorder.state.phase==='{phase}'")
    page.eval("new Promise(resolve=>setTimeout(resolve,1400))")
    page.eval("document.querySelector('[data-lfr=pause]').click()")
    page.wait_for("window.__lfdUx.recorder.state.phase==='paused'")
    page.eval("document.querySelector('[data-lfr=mark]').click();document.querySelector('[data-lfr=pause]').click()")
    page.eval("new Promise(resolve=>setTimeout(resolve,1100))")
    page.eval("document.querySelector('[data-lfr=stop]').click()")
    page.wait_for("window.__lfdUx.recorder.state.phase==='saved'")
    result = page.eval(r"""(async()=>{
      const t=window.__recordCheck, blob=new Blob(t.chunks,{type:'video/webm'});
      const video=document.createElement('video');video.src=URL.createObjectURL(blob);
      await new Promise((resolve,reject)=>{video.onloadeddata=resolve;video.onerror=reject;video.load();});
      const out={closed:t.closed,bytes:blob.size,width:video.videoWidth,height:video.videoHeight,
        chapters:window.__lfdUx.recorder.state.marks.length};
      URL.revokeObjectURL(video.src);clearInterval(t.timer);
      window.showSaveFilePicker=t.native.picker;navigator.mediaDevices.getDisplayMedia=t.native.share;
      return out;
    })()""")
    assert result["closed"] and result["bytes"] > 200 and result["width"] == 320 and result["chapters"] == 3, result
    print("PASS 浏览器真实编码、分片、暂停、章节、保存后可解码：" + json.dumps(result), flush=True)
    page.eval("document.querySelector('[data-lfr=hide]').click()")


class ScreenMovie:
    def __init__(self, page, path):
        from app import procutil
        self.page, self.frames, self.chapters = page, 0, []
        self.path = Path(path)
        self.log = self.path.with_suffix('.log').open('wb')
        self.proc = subprocess.Popen([procutil.ffmpeg_exe(), '-y', '-loglevel', 'error',
            '-f', 'image2pipe', '-vcodec', 'mjpeg', '-framerate', '8', '-i', 'pipe:0',
            '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
            '-movflags', '+faststart', str(self.path)], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=self.log)

    def capture(self):
        data = self.page.send('Page.captureScreenshot', format='jpeg', quality=86)
        self.proc.stdin.write(base64.b64decode(data['data']))
        self.frames += 1

    def hold(self, seconds):
        for _ in range(round(seconds * 8)):
            at = time.monotonic()
            self.capture()
            time.sleep(max(0, .125 - (time.monotonic() - at)))

    def chapter(self, label):
        self.chapters.append({'seconds': self.frames / 8, 'label': label})
        self.page.eval("(()=>{let t=document.getElementById('tutorialCaption');if(!t){t=document.createElement('div');"
            "t.id='tutorialCaption';t.style.cssText='position:fixed;left:20px;bottom:20px;z-index:120000;"
            "padding:10px 18px;border-radius:10px;background:#152033ee;color:#fff;font:16px system-ui;max-width:600px';"
            "document.body.append(t);}t.textContent=" + json.dumps(label) + ";})()")

    def close(self):
        self.proc.stdin.close()
        code = self.proc.wait(timeout=30)
        self.log.close()
        if code:
            raise RuntimeError(self.path.with_suffix('.log').read_text(errors='replace'))
        self.path.with_name(self.path.stem + '-chapters.json').write_text(
            json.dumps({'video': self.path.name, 'seconds': self.frames / 8, 'chapters': self.chapters}, ensure_ascii=False, indent=2), encoding='utf-8')


def record_demo(page, out):
    from test_longform_simple_browser import check, click, field
    page.eval("window.__lfdSimple.setMode('simple');window.__lfd.openDirector('lf_test',0)")
    check(page, "!!document.querySelector('[data-lfs-seg-prompt]')", "录制用导演台已打开")
    script = '小月：你回来了。\n小月（自白）：原来他还记得我。\n旁白：夜色渐深。'
    field(page, '[data-lfs-seg-prompt]', script)
    page.wait_for("document.querySelectorAll('[data-speech-kind]').length===3")
    movie = ScreenMovie(page, Path(out) / 'director-tutorial.mp4')
    try:
        movie.chapter('01 先分清：角色对白、内心自白、画外旁白')
        movie.hold(4)
        click(page, 'details[data-lfs-details="shot"] summary')
        field(page, '[data-lfs-field="dialogue"]', script)
        movie.chapter('02 声音字段保留角色与类型，生成描述保持同样标注')
        movie.hold(4)
        page.shot(str(Path(out) / 'director-speech.png'))
        click(page, '[data-lfr="open"]')
        movie.chapter('03 制作过程可录屏：先选文件，再授权标签页或窗口')
        movie.hold(5)
        page.shot(str(Path(out) / 'director-recorder.png'))
        click(page, '[data-lfr="hide"]')
        click(page, '[data-lfs="mode"][data-mode="pro"]')
        check(page, "!!document.querySelector('.lfd-wb-topbar [data-lfr]')", "专业版共享录屏入口")
        check(page, "document.querySelectorAll('[data-speech-kind=monologue]').length>0", "专业版显示自白类型")
        movie.chapter('04 切换专业版，声音摘要与录屏入口保持一致')
        movie.hold(4)
        click(page, '[data-lfs="mode"][data-mode="simple"]')
        check(page, "!!document.querySelector('.lfs-frame')", "回到简版")
        click(page, '[data-lfs="sel-shot"][data-idx="1"]')
        movie.chapter('05 点击镜头继续制作，章节标记便于后续剪辑')
        movie.hold(4)
        click(page, '[data-lfr="open"]')
        movie.chapter('06 录屏可暂停、继续和标记章节；结束后保存 WebM')
        movie.hold(5)
        click(page, '[data-lfr="hide"]')
        recorder_browser_check(page)
    finally:
        movie.close()
    print('PASS 实际界面操作素材：' + str(movie.path), flush=True)
