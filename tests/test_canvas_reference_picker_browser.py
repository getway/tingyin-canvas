"""参考素材选择器真浏览器回归：画布复用、连线、上传与刷新持久化；无生成请求。"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'scripts')]


class CanvasReferencePickerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from cdp import Browser, find_browser
        try:
            find_browser()
        except FileNotFoundError as exc:
            raise unittest.SkipTest(str(exc)) from exc
        cls.home = Path(tempfile.mkdtemp(prefix='canvas-reference-browser-'))
        os.environ.update(SIMPLE_HOME=str(cls.home), SIMPLE_EXT_DISABLE='1', SIMPLE_OPEN_BROWSER='0')
        from cdp_full_flow import free_port, start_server
        cls.base = f'http://127.0.0.1:{free_port()}'
        cls.server = start_server(int(cls.base.rsplit(':', 1)[1]))
        cls.browser = Browser.launch()
        cls.page = cls.browser.new_page(viewport=(1280, 720))
        from app import config
        from PIL import Image
        cls.upload = cls.home / 'upload.png'
        Image.new('RGB', (160, 90), '#6c85d7').save(cls.upload)
        for name in ('a', 'b', 'c'):
            Image.new('RGB', (160, 90), '#8b704e').save(config.INPUT_DIR / f'picker-{name}.png')

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.server.should_exit = True

    def setUp(self):
        from app import canvas_store
        canvas = canvas_store.new_canvas('参考素材回归')
        self.cid = canvas['id']
        nodes = [self.asset('a', '场景图'), self.asset('b', '人物图'), self.asset('c', '替换图')]
        nodes += [dict(self.asset('a', '重复素材'), id='duplicate'),
                  dict(self.asset('c', '下游素材'), id='cycle'),
                  {'id': 'empty', 'type': 'image', 'nodeKind': 'gen', 'x': 0, 'y': 600}]
        nodes += [{'id': nid, 'type': 'minimax', 'nodeKind': 'gen', 'x': 550, 'y': 10,
                   'w': 430, 'h': 266, 'name': nid, 'selectedSegmentId': 'seg1',
                   'segments': [{'id': 'seg1', 'prompt': '保留原提示词 <Picture 1>'}]}
                  for nid in ('host', 'other')]
        canvas_store.save_nodes(self.cid, {'nodes': nodes, 'connections': [
            {'id': 'cycle-edge', 'from': 'host', 'to': 'cycle'}]})
        self.page.goto(f'{self.base}/h3/{self.cid}')
        self.page.wait_for("!!(window.__nd && window.__ab && window.__h3.state.canvas)")
        self.select('host')

    @staticmethod
    def asset(nid, name):
        return {'id': nid, 'type': 'image', 'nodeKind': 'asset', 'name': name,
                'x': 10, 'y': 10, 'w': 200, 'h': 130,
                'images': [{'url': f'/assets/input/picker-{nid}.png', 'kind': 'image'}]}

    def select(self, nid):
        self.page.eval(f"window.__h3.state.selId={json.dumps(nid)};window.__h3.render();window.__nd.syncHost()")
        self.page.wait_for(f"window.__nd.host()==={json.dumps(nid)} && !window.__nd.dock.hidden")

    def click(self, selector):
        box = self.page.eval("(()=>{const e=document.querySelector(" + json.dumps(selector) + ");"
                             "if(!e)return null;const r=e.getBoundingClientRect();"
                             "return r.width&&r.height?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()")
        self.assertIsNotNone(box, selector)
        self.page.send('Input.dispatchMouseEvent', type='mousePressed', button='left', clickCount=1, **box)
        self.page.send('Input.dispatchMouseEvent', type='mouseReleased', button='left', clickCount=1, **box)

    def open_picker(self):
        self.click('[data-nd="pickref"]')
        self.page.wait_for("!!document.querySelector('.nd-refrep:not([hidden]) .nd-rr-list')")

    def snapshot(self):
        return self.page.eval("({count:__h3.state.nodes.length,connections:__h3.state.connections,"
                              "refs:__nd.refListOf('host'),prompt:__h3.nodeById('host').segments[0].prompt})")

    def upload_pending(self):
        result = self.page.send('Runtime.evaluate', expression='window.__nd.fileInput', returnByValue=False)
        self.page.send('DOM.setFileInputFiles', objectId=result['result']['objectId'], files=[str(self.upload)])

    def test_reuse_multiple_sources_search_and_guard_duplicates(self):
        before = self.snapshot()
        self.open_picker()
        self.assertFalse(self.page.eval("!!document.querySelector('[data-rr-pick=cycle],[data-rr-pick=empty],[data-rr-pick=host]')"))
        self.click('[data-rr-pick="a"]')
        self.page.wait_for("__nd.refListOf('host').length===1")
        self.assertFalse(self.page.eval("__nd.addDockRef('host','a')"))
        self.assertFalse(self.page.eval("__nd.addDockRef('host','duplicate')"))
        self.assertFalse(self.page.eval("__nd.addDockRef('host','cycle')"))
        self.page.eval("(()=>{const q=document.querySelector('.nd-rr-q');q.value='人物';q.dispatchEvent(new Event('input',{bubbles:true}))})()")
        self.assertIsNone(self.page.eval("document.querySelector('[data-rr-pick=c]')"))
        self.click('[data-rr-pick="b"]')
        after = self.snapshot()
        self.assertEqual(after['count'], before['count'])
        self.assertEqual(after['prompt'], before['prompt'])
        self.assertEqual([r['code'] for r in after['refs']], ['P1', 'P2'])
        self.assertEqual([r['srcId'] for r in after['refs']], ['a', 'b'])

    def test_existing_reference_replacement_keeps_position(self):
        self.assertTrue(self.page.eval("__nd.addDockRef('host','a')"))
        self.assertTrue(self.page.eval("__nd.addDockRef('host','b')"))
        self.page.eval("__nd.openRefReplace(document.querySelector('[data-nd=pickref]'),__h3.nodeById('host'),__nd.refListOf('host')[0])")
        self.click('[data-rr-pick="c"]')
        self.assertEqual([r['srcId'] for r in self.snapshot()['refs']], ['c', 'b'])
        self.assertIn('<Picture 1>', self.snapshot()['prompt'])
        self.assertTrue(self.page.eval("!!__h3.nodeById('a')"))

    def test_local_upload_keeps_original_host_after_selection_changes(self):
        self.open_picker()
        self.page.send('Page.setInterceptFileChooserDialog', enabled=True)
        self.click('[data-rr-upload]')
        self.select('other')
        self.upload_pending()
        self.page.wait_for("__nd.refListOf('host').length===1", timeout=15)
        self.assertEqual(self.page.eval("__nd.refListOf('other').length"), 0)
        self.assertEqual(self.page.eval("__nd.host()"), 'other')

    def test_escape_and_popup_geometry(self):
        self.open_picker()
        box = self.page.eval("(()=>{const r=document.querySelector('.nd-refrep').getBoundingClientRect();return {x:r.x,y:r.y,right:r.right,bottom:r.bottom}})()")
        self.assertGreaterEqual(box['x'], 0)
        self.assertGreaterEqual(box['y'], 0)
        self.assertLessEqual(box['right'], 1280)
        self.assertLessEqual(box['bottom'], 720)
        self.assertNotIn('undefined', self.page.eval("document.querySelector('.nd-refrep').innerText"))
        self.page.shot(str(self.home / 'reference-picker.png'))
        self.page.send('Input.dispatchKeyEvent', type='keyDown', key='Escape', code='Escape', windowsVirtualKeyCode=27)
        self.page.wait_for("document.querySelector('.nd-refrep').hidden")

    def test_connection_survives_save_and_reload(self):
        self.open_picker()
        self.click('[data-rr-pick="a"]')
        self.page.eval("__nd.closeRefReplace();__h3.scheduleSave()")
        self.page.wait_for("!__h3.state.dirty")
        self.page.goto(f'{self.base}/h3/{self.cid}')
        self.page.wait_for("!!(window.__nd && window.__h3.state.canvas && __h3.nodeById('host'))")
        self.assertEqual([r['srcId'] for r in self.snapshot()['refs']], ['a'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
