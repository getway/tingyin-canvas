"""本地验收数据契约；自动化支持证据与人工验收结论分开存放。"""
from __future__ import annotations

import ast
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "tests" / "fixtures" / "local_acceptance.json"


def load_manifest(path: Path = MANIFEST) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def inside(root: Path, relative: str) -> Path:
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError(f"路径超出验收根：{relative}")
    return path


def validate(data: dict, root: Path = ROOT) -> list[str]:
    errors = []
    cases, jobs = data.get("cases", []), data.get("jobs", [])
    if data.get("schema") != "local-acceptance/v1" or not cases or not jobs:
        errors.append("验收格式不支持或清单为空")
    for key, rows in (("cases", cases), ("jobs", jobs)):
        ids = [row.get("id") for row in rows]
        if len(ids) != len(set(ids)):
            errors.append(f"{key} ID重复")
    job_ids = {row.get("id") for row in jobs}
    for case in cases:
        errors.extend(check_case(case, data.get("environments", {}), job_ids))
    for job in jobs:
        errors.extend(check_job(job, root))
    declared = {row.get("path") for row in jobs if row.get("path", "").startswith("tests/test_")}
    present = {path.relative_to(root).as_posix() for path in (root / "tests").glob("test_*.py")}
    if declared != present:
        errors.append("测试文件清单有漏项或失效项：" + str(sorted(declared ^ present)))
    doc = root / "tests" / "0.3.0本地发布验收方案.md"
    if doc.is_file():
        text = doc.read_text(encoding="utf-8")
        section = text.split("## 4. 全功能清单", 1)[-1].split("## 5.", 1)[0]
        groups = re.findall(r"^\| ([A-Z]+-\d{2}) \|", section, re.M)
        if {"LOCAL-" + group for group in groups} != {row.get("id") for row in cases}:
            errors.append("验收场景与方案双向覆盖不一致")
    return errors


def check_case(case: dict, environments: dict, job_ids: set) -> list[str]:
    errors, cid = [], case.get("id", "")
    required = ("title", "input", "steps", "expect", "setup", "evidence", "priority")
    if not re.fullmatch(r"LOCAL-[A-Z]+-\d{2}", cid):
        errors.append(f"非法用例ID：{cid}")
    for key in required:
        if not case.get(key):
            errors.append(f"{cid} 缺 {key}")
    if not isinstance(case.get("steps"), list) or len(case.get("steps", [])) < 2:
        errors.append(f"{cid} 步骤必须可逐步执行")
    if case.get("setup") not in environments:
        errors.append(f"{cid} 环境未声明")
    if not set(case.get("supporting_jobs", [])).issubset(job_ids):
        errors.append(f"{cid} 引用了不存在的自动任务")
    if case.get("result") is not None:
        errors.append(f"{cid} 静态清单不许预填通过结果")
    return errors


def check_job(job: dict, root: Path) -> list[str]:
    errors = []
    try:
        path = inside(root, job.get("path", ""))
        if not path.is_file() or path.suffix != ".py":
            return [f"{job.get('id')} 测试入口不存在"]
    except ValueError as exc:
        return [str(exc)]
    if job.get("kind") not in {"unittest", "command"}:
        errors.append(f"{job.get('id')} 未声明执行种类")
    if job.get("batch") not in {"offline", "static", "browser", "gpu", "package"}:
        errors.append(f"{job.get('id')} 未声明批次")
    if not isinstance(job.get("timeout"), int) or job["timeout"] <= 0:
        errors.append(f"{job.get('id')} 超时必须为正整数")
    if job.get("kind") == "unittest":
        tree = ast.parse(path.read_text(encoding="utf-8-sig"))
        tests = [n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)
                 and n.name.startswith("test_")]
        if not tests:
            errors.append(f"{job.get('id')} 没有测试方法")
    return errors


def pending_records(data: dict) -> dict:
    records = {row["id"]: {"verdict": "TODO", "observed": "", "evidence": []}
               for row in data["cases"]}
    return {"schema": "acceptance-results/v1", "version": data["version"],
            "note": "支持测试通过不自动改变用例结论；实操并留证后逐项填写。",
            "cases": records}


def release_verdict(records: dict) -> dict:
    """缺记录、跳过、无证据、额外ID、空清单都不能放行。"""
    cases = records.get("cases", {})
    blocked, failed = [], []
    if not cases:
        return {"decision": "INCOMPLETE", "failed": [], "blocked": ["没有验收记录"]}
    for cid, row in cases.items():
        verdict = row.get("verdict")
        if verdict == "FAIL":
            failed.append(cid)
        elif verdict != "PASS" or not row.get("observed") or not row.get("evidence"):
            blocked.append(cid)
    return {"decision": "FAIL" if failed else ("INCOMPLETE" if blocked else "PASS"),
            "failed": failed, "blocked": blocked}


def review_records(data: dict, records: dict, evidence_root: Path) -> dict:
    expected, actual = {row["id"] for row in data["cases"]}, set(records.get("cases", {}))
    result = release_verdict(records)
    if expected != actual or records.get("version") != data["version"]:
        result["blocked"].append("记录版本或用例ID集合与候选清单不一致")
        result["decision"] = "INCOMPLETE" if not result["failed"] else "FAIL"
    for cid, row in records.get("cases", {}).items():
        for relative in row.get("evidence", []):
            try:
                path = inside(evidence_root, relative)
                if not path.is_file() or not path.stat().st_size:
                    raise ValueError("证据缺失或为空")
            except (ValueError, TypeError) as exc:
                result["blocked"].append(f"{cid}: {exc}")
                result["decision"] = "INCOMPLETE" if not result["failed"] else "FAIL"
    return result
