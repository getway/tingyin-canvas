# -*- coding: utf-8 -*-
"""导入导出容错：个别缺失/损坏/冲突不影响整体，部分成功报告，记录可重试。"""
from __future__ import annotations
import io, json, os, sys, tempfile, time, unittest, zipfile
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
TEMP_ROOT = Path(tempfile.mkdtemp(prefix="transfer_resilience_"))
os.environ.update(SIMPLE_HOME="", SIMPLE_DATA_DIR=str(TEMP_ROOT/"data"),
 SIMPLE_CANVAS_DIR=str(TEMP_ROOT/"data"/"canvases"), SIMPLE_ASSET_DIR=str(TEMP_ROOT/"assets"),
 SIMPLE_LOG_DIR=str(TEMP_ROOT/"logs"), SIMPLE_PREVIEW_DIR=str(TEMP_ROOT/"data"/"previews"),
 SIMPLE_LEGACY_ASSET_ROOTS="", SIMPLE_OPEN_BROWSER="0",
 SIMPLE_COMFY_URL="http://127.0.0.1:1", SIMPLE_MODEL_GUARD="0", SIMPLE_NODE_GUARD="0")
from app import canvas_store, config, exports, imports, job_store, transfer  # noqa: E402
config.ensure_dirs()

def canvas(title, urls):
    c = canvas_store.new_canvas(title, kind="h3")
    nodes=[{"id":f"n{i}","type":"output","images":[{"url":u,"kind":"image"}]} for i,u in enumerate(urls)]
    canvas_store.save_nodes(c["id"], {"nodes":nodes,"connections":[]})
    return c

def asset(rel, data=b"x"*100):
    p=config.ASSET_DIR/rel; p.parent.mkdir(parents=True,exist_ok=True); p.write_bytes(data); return p

def wait(job_id, mod):
    for _ in range(500):
        j=mod.get(job_id)
        if j and j["status"] not in job_store.ACTIVE_STATUSES: return j
        time.sleep(0.02)
    raise AssertionError("timeout")

class Resilience(unittest.TestCase):
    def test_export_missing_partial_and_manifest(self):
        asset("output/ok.png")
        c=canvas("缺素材", ["/assets/output/ok.png","/assets/output/gone.png"])
        path, stats = transfer.build_export_zip(canvas_ids=[c["id"]])
        self.assertTrue(stats["partial"]); self.assertEqual(stats["missing"],1)
        with zipfile.ZipFile(path) as z:
            m=json.loads(z.read("manifest.json"))
            self.assertTrue(m["partial"]); self.assertIn("/assets/output/gone.png", m["missing"])
            self.assertIn("assets/output/ok.png", z.namelist())

    def test_import_corrupt_conflict_version_missing(self):
        asset("output/conflict.png", b"old")
        buf=io.BytesIO()
        with zipfile.ZipFile(buf,"w") as z:
            z.writestr("manifest.json", json.dumps({"format":"future-format","version":99}))
            z.writestr("canvases/a.json", json.dumps({"id":"a","title":"好画布","kind":"h3",
                "nodes":[{"id":"n1","type":"output","images":[{"url":"/assets/output/conflict.png"}]},
                         {"id":"n2","type":"output","images":[{"url":"/assets/output/absent.png"}]}],
                "connections":[]}))
            z.writestr("canvases/bad.json", "{not json")
            z.writestr("assets/output/conflict.png", b"new-content-longer")
            z.writestr("assets/output/good.png", b"good")
            z.writestr("../evil.png", b"evil")
            z.writestr("random.txt", b"hi")
        # 篡改 good.png 数据制造 CRC 损坏
        data=bytearray(buf.getvalue()); idx=data.find(b"good"); data[idx]=ord("G")
        pkg=TEMP_ROOT/"pkg.zip"; pkg.write_bytes(bytes(data))
        r=transfer.import_package(pkg)
        self.assertEqual(len(r["canvases"]),1)
        self.assertTrue(r["partial"])
        self.assertEqual(len(r["skipped_canvases"]),1)
        self.assertTrue(any(a["path"]=="output/good.png" for a in r["failed_assets"]))
        self.assertTrue(any(c["path"]=="output/conflict.png" for c in r["conflicts"]))
        self.assertIn("/assets/output/absent.png", r["missing_refs"])
        self.assertTrue(r["warnings"])  # 未知格式/高版本
        self.assertEqual((config.ASSET_DIR/"output/conflict.png").read_bytes(), b"new-content-longer")
        self.assertFalse((config.ASSET_DIR/"output/good.png").exists())  # 损坏隔离不留半截

    def test_history_and_retry(self):
        asset("output/r.png")
        c=canvas("可重试", ["/assets/output/r.png","/assets/output/gone2.png"])
        job=exports.submit(canvas_ids=[c["id"]]); done=wait(job["id"], exports)
        self.assertEqual(done["status"],"partial")
        self.assertTrue(done["package_path"]); self.assertEqual(done["missing"],1)
        self.assertIsNotNone(exports.download(job["id"]))  # partial 也能下载
        again=exports.retry(job["id"]); self.assertEqual(again["retry_of"], job["id"])
        wait(again["id"], exports)
        # 导入记录 + 重试（包保留）
        path,_=transfer.build_export_zip(canvas_ids=[c["id"]])
        ij=imports.submit_package(path,"pkg.zip"); idone=wait(ij["id"], imports)
        self.assertEqual(idone["status"],"partial"); self.assertTrue(idone["missing_refs"])
        iagain=imports.retry(ij["id"]); self.assertIsNotNone(iagain)
        wait(iagain["id"], imports)
        kinds={j["kind"] for j in job_store.list_jobs(limit=100)}
        self.assertTrue({"import","export"} <= kinds)

if __name__=="__main__":
    unittest.main()
