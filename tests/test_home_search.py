"""首页全局搜索，隔离数据目录与浏览器，覆盖来源、分页、输入法与过期结果。"""
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_home_search():
    home = Path(tempfile.mkdtemp(prefix="home-search-")).resolve()
    try:
        env = dict(os.environ, SIMPLE_HOME=str(home), SIMPLE_PORT="0", PYTHONDONTWRITEBYTECODE="1")
        subprocess.run([sys.executable, "-B", "-X", "utf8", __file__, "--isolated"],
                       cwd=ROOT, env=env, check=True, timeout=100)
    finally:
        if home.is_relative_to(Path(tempfile.gettempdir()).resolve()) and home.name.startswith("home-search-"):
            shutil.rmtree(home, ignore_errors=True)


def check_search(page, base, cid):
    page.goto(base + "/")
    page.wait_for("!!document.querySelector('#recentRow .rv-card')")
    page.eval(FIXTURE)
    page.eval("heroQ.focus()")
    assert page.eval("!homeSearchPanel.hidden && heroQ.getAttribute('aria-expanded') === 'true'")
    page.eval("heroQ.dispatchEvent(new CompositionEvent('compositionstart')); query('拼音')")
    page.eval("new Promise(resolve => setTimeout(resolve, 300))")
    assert page.eval("calls.length === 0")
    page.eval("heroQ.dispatchEvent(new CompositionEvent('compositionend')); query('场景')")
    page.wait_for("homeMatches.getAttribute('aria-busy') === 'false'")
    assert page.eval("homeMatches.querySelectorAll('.hm-heading').length") == 4
    assert page.eval("homeMatches.querySelector('a').pathname") == "/h3/" + cid
    assert page.eval("!!homeMatches.querySelector('a[href$=\"#asset=a%26b\"]')")
    assert page.eval("!!homeMatches.querySelector('a[href$=\"item=i%231\"]')")
    assert page.eval("!!homeMatches.querySelector('a[href$=\"id=app%2F1\"]')")
    assert not page.eval("!!homeMatches.querySelector('script')")
    assert page.eval("homeMatches.innerText.includes('<script>')")
    page.eval("key('ArrowDown')")
    assert page.eval("heroQ.getAttribute('aria-activedescendant')") == "hm-result-0"
    page.eval("scope('insp')")
    page.wait_for("!document.querySelector('.hm-pager').hidden")
    page.eval("document.querySelector('.hm-pager button:last-child').click()")
    page.wait_for("homeMatches.innerText.includes('末页')")
    assert page.eval("calls.some(p=>p.get('offset')==='15' && p.get('source')==='all')")
    page.eval("query('过期')")
    page.wait_for("typeof window.resolveOld === 'function'")
    page.eval("query('新词'); resolveOld()")
    page.wait_for("homeMatches.innerText.includes('新词')")
    assert not page.eval("homeMatches.innerText.includes('过期')")
    page.eval("key('Escape')")
    assert page.eval("homeSearchPanel.hidden && !heroQ.hasAttribute('aria-activedescendant')")
    page.eval("heroQ.focus();query('外观')")
    page.wait_for("homeMatches.getAttribute('aria-busy') === 'false'")
    page.eval("heroSearch.requestSubmit()")
    page.wait_for("!smRoot.hidden && !document.querySelector('[data-tab=appearance]').hidden")


FIXTURE = r"""
window.calls = [];
window.scope = id => document.querySelector('[data-scope='+id+']').click();
window.key = key => heroQ.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));
window.query = q => { heroQ.value=q; heroQ.dispatchEvent(new Event('input',{bubbles:true})); };
const prior = TingyinAPI.strict;
TingyinAPI.strict = async (path, options) => {
  const u = new URL(path, location.href), p = u.searchParams, q = p.get('q');
  if (u.pathname === '/api/apps') return {groups:[{name:'图片',apps:[{id:'app/1',label:'场景设计'}]}]};
  if (q === null) return prior(path, options);
  calls.push(p);
  if (u.pathname === '/api/assets') return {total:1, assets:[{id:'a&b',name:'场景<script>'}]};
  if (u.pathname === '/api/inspirations') {
    if (q === '过期') await new Promise(resolve => { window.resolveOld = resolve; });
    return {total:16,items:[{id:'i#1',title:p.get('offset')==='15'?'末页':'灵感', prompt:q}]};
  }
  return prior(path,options);
};
"""


def run_isolated():
    sys.path.insert(0, str(ROOT))
    from scripts.cdp_full_flow import api, cdp, free_port, start_server

    port = free_port()
    server = start_server(port)
    base = f"http://{cdp.LOOPBACK}:{port}"
    try:
        cid = api(base, "/api/canvases", {"title": "场景"})["canvas"]["id"]
        with cdp.Browser.launch(headless=True) as browser:
            check_search(browser.new_page((1280, 720)), base, cid)
            assert not browser.exceptions, browser.exceptions
    finally:
        server.should_exit = True


if __name__ == "__main__":
    if "--isolated" in sys.argv:
        assert Path(os.environ["SIMPLE_HOME"]).resolve().is_relative_to(Path(tempfile.gettempdir()).resolve())
        run_isolated()
    else:
        test_home_search()
        print("首页全局搜索通过")
