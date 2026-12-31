"""本地验收入口：校验清单、初始化实操记录、独立进程跑门禁、汇总证据。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from scripts import acceptance_manifest as manifest  # noqa: E402
from scripts import live_case_catalog as live_catalog  # noqa: E402
from scripts.acceptance_dependency import unavailable_executor  # noqa: E402


def isolated_env(home: Path, inherited: dict | None = None) -> dict:
    original = os.environ if inherited is None else inherited
    env = {k: v for k, v in original.items()
           if not k.startswith(("SIMPLE_", "COMFY_LIVE_", "OPENAI_", "ANTHROPIC_"))}
    # 只读变量名，不读取/输出凭据值；真实env键阻止config再次加载本机.env的值。
    dotenv = ROOT / ".env"
    if dotenv.is_file():
        keys = re.findall(r"^\s*(SIMPLE_\w+)\s*=", dotenv.read_text(encoding="utf-8-sig"), re.M)
        env.update({key: "" for key in keys})
    paths = {"HOME": home, "DATA_DIR": home / "data", "CANVAS_DIR": home / "data/canvases",
             "ASSET_DIR": home / "assets", "LOG_DIR": home / "logs",
             "PREVIEW_DIR": home / "data/previews", "DB_PATH": home / "data/library.db",
             "COMFY_INPUT_DIR": home / "comfy/input", "COMFY_OUTPUT_DIR": home / "comfy/output",
             "COMFY_ROOT": home / "comfy"}
    env.update({"SIMPLE_" + key: str(value) for key, value in paths.items()})
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))  # hardcode-ok: 隔离探针只用回环随机端口
        env["SIMPLE_COMFY_URL"] = f"http://127.0.0.1:{probe.getsockname()[1]}"  # hardcode-ok: 避免接用户执行端
    env.update({"PYTHONDONTWRITEBYTECODE": "1", "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8",
                "SIMPLE_EXT_AUTODISCOVER": "0", "SIMPLE_EXT_DIRS": "",
                "SIMPLE_FFMPEG_AUTOINSTALL": "0", "SIMPLE_UPDATE_CHECK": "off",
                "SIMPLE_OPEN_BROWSER": "0", "SIMPLE_SETUP_WIZARD": "0",
                "SIMPLE_AUTH_REQUIRED": "0", "SIMPLE_AUTH_DISABLED": "0",
                "SIMPLE_ALLOW_REMOTE": "0", "SIMPLE_EDITION": "",
                "SIMPLE_COMFY_TIMEOUT": "1",
                "SIMPLE_HOST": "127.0.0.1", "SIMPLE_PORT": "0"})  # hardcode-ok: 隔离服务仅回环
    return env


def fingerprint() -> dict:
    commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True)
    diff = subprocess.run(["git", "diff", "HEAD", "--", "app", "static", "scripts", "tests",
                           "workflows", "bundled-extensions"], cwd=ROOT, capture_output=True)
    inputs = ["scripts/acceptance_manifest.py", "scripts/acceptance_worker.py",
              "scripts/local_acceptance.py", "scripts/acceptance_dependency.py",
              "scripts/live_all_check.py", "scripts/live_case_catalog.py",
              "tests/fixtures/live_workflows.json", "tests/fixtures/local_acceptance.json"]
    hashes = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in inputs}
    return {"commit": commit.stdout.strip(), "tracked_diff_sha256": hashlib.sha256(diff.stdout).hexdigest(),
            "python": sys.version, "input_sha256": hashes,
            "manifest_sha256": hashlib.sha256(manifest.MANIFEST.read_bytes()).hexdigest()}


def run_job(job: dict, out: Path) -> dict:
    home = Path(tempfile.mkdtemp(prefix="tingyin-acceptance-job-"))
    env = isolated_env(home)
    entry, result_path = manifest.inside(ROOT, job["path"]), out / (job["id"] + ".json")
    if job["kind"] == "unittest":
        cmd = [sys.executable, "-B", str(ROOT / "scripts/acceptance_worker.py"),
               str(entry), str(result_path)]
    else:
        arguments = [value.replace("{evidence}", str(out)) for value in job.get("args", [])]
        cmd = [sys.executable, "-B", str(entry), *arguments]
    started = time.monotonic()
    with unavailable_executor() as base, \
            (out / (job["id"] + ".log")).open("w", encoding="utf-8") as log:
        env["SIMPLE_COMFY_URL"] = base
        try:
            proc = subprocess.run(cmd, cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT,
                                  timeout=job["timeout"])
            detail = {"verdict": "PASS" if proc.returncode == 0 else "FAIL",
                      "exit_code": proc.returncode}
            if job["kind"] == "unittest" and result_path.is_file():
                detail.update(json.loads(result_path.read_text(encoding="utf-8")))
            if proc.returncode and detail["verdict"] == "PASS":
                detail["verdict"] = "FAIL"
        except subprocess.TimeoutExpired:
            detail = {"verdict": "FAIL", "reason": "timeout"}
    detail.update({"id": job["id"], "path": job["path"], "batch": job["batch"],
                   "seconds": round(time.monotonic() - started, 2), "isolated_home": str(home),
                   "log": job["id"] + ".log"})
    result_path.write_text(json.dumps(detail, ensure_ascii=False, indent=2), encoding="utf-8")
    return detail


def write_summary(out: Path, data: dict, rows: list[dict]) -> dict:
    summary = {key: sum(row["verdict"] == key for row in rows)
               for key in ("PASS", "FAIL", "INCOMPLETE")}
    candidate = json.loads((out / "candidate.json").read_text(encoding="utf-8"))
    report = {"schema": "acceptance-run/v1", "candidate": candidate, "summary": summary,
              "source_changed_during_run": fingerprint() != candidate,
              "jobs": rows, "manual": manifest.pending_records(data),
              "release_decision": "FAIL" if summary["FAIL"] else "INCOMPLETE"}
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    lines = ["# 本地自动化支持测试结果", "", "自动任务结果不自动放行手工、真机与安装包验收。", "",
             "| 任务 | 结论 | 测试数 | 跳过 | 日志 |", "| --- | --- | --- | --- | --- |"]
    lines += [f"| {r['id']} | {r['verdict']} | {r.get('tests', '命令')} | "
              f"{r.get('skipped', 0)} | [{r['log']}]({r['log']}) |" for r in rows]
    (out / "report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return summary


def write_checklist(out: Path, data: dict) -> None:
    lines = ["# 0.3.0 本地验收实操表", "", "所有条目初始TODO；逐变体实操后填写记录，不能以支持测试代填PASS。", ""]
    for row in data["cases"]:
        lines += ["## " + row["id"] + " · " + row["title"], "",
                  f"环境：{row['setup']}；优先级：{row['priority']}；证据目录：{row['evidence']}", "",
                  "输入：", "```json", json.dumps(row["input"], ensure_ascii=False, indent=2), "```", ""]
        lines += [f"{i}. {step}" for i, step in enumerate(row["steps"], 1)]
        lines += ["", "预期：", ""] + ["- " + value for value in row["expect"]]
        lines += ["", "实测值：待填；结论：TODO；缺陷ID：待填。", ""]
    (out / "checklist.md").write_text("\n".join(lines), encoding="utf-8")


def initialize(out: Path, data: dict) -> None:
    if out.resolve().is_relative_to(ROOT):
        raise ValueError("验收运行数据必须放到仓库外的临时目录")
    out.mkdir(parents=True, exist_ok=True)
    path = out / "manual-results.json"
    if path.exists():
        raise ValueError("该目录已有实操记录，请使用新的run目录，不能覆盖")
    path.write_text(json.dumps(manifest.pending_records(data), ensure_ascii=False, indent=2), encoding="utf-8")
    (out / "candidate.json").write_text(json.dumps(fingerprint(), indent=2), encoding="utf-8")
    (out / "cases.json").write_text(json.dumps(data["cases"], ensure_ascii=False, indent=2), encoding="utf-8")
    write_checklist(out, data)


def review_manual(path: Path, data: dict) -> int:
    records = json.loads(path.read_text(encoding="utf-8"))
    result = manifest.review_records(data, records, path.parent)
    print(json.dumps({"manual_records": result, "release_decision": "NOT_EVALUATED"},
                     ensure_ascii=False, indent=2))
    return 0 if result["decision"] == "PASS" else (1 if result["decision"] == "FAIL" else 2)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--check", action="store_true")
    action.add_argument("--init", action="store_true")
    action.add_argument("--run", choices=["static", "offline", "browser"])
    action.add_argument("--review-manual", default="", help="只核验人工记录和证据，不代替发布门禁")
    parser.add_argument("--job", action="append", default=[])
    parser.add_argument("--out", default="")
    args = parser.parse_args(argv)
    data = manifest.load_manifest()
    errors = manifest.validate(data)
    live = live_catalog.load_catalog()
    errors += live_catalog.coverage_errors(live["cases"], live_catalog.shipped_apps())
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    if args.check:
        print(f"清单有效：{len(data['cases'])} 场景，{len(data['jobs'])} 自动入口；"
              f"随包真跑清单 {len(live['cases'])} 项（尚未执行）")
        return 0
    if args.review_manual:
        return review_manual(Path(args.review_manual), data)
    jobs = [row for row in data["jobs"] if row["batch"] == args.run]
    if args.job:
        unknown = set(args.job) - {row["id"] for row in jobs}
        if unknown:
            parser.error("所选批次不存在任务：" + ", ".join(sorted(unknown)))
        jobs = [row for row in jobs if row["id"] in args.job]
    if args.run and not jobs:
        parser.error("零任务不能成功退出")
    out = Path(args.out) if args.out else Path(tempfile.mkdtemp(prefix="tingyin-acceptance-run-"))
    try:
        initialize(out, data)
    except ValueError as exc:
        parser.error(str(exc))
    print(f"验收目录：{out}", flush=True)
    if args.init:
        return 0
    rows = []
    for index, job in enumerate(jobs, 1):
        print(f"[{index}/{len(jobs)}] {job['id']} ...", flush=True)
        rows.append(run_job(job, out))
        print(rows[-1]["verdict"], flush=True)
        write_summary(out, data, rows)
    summary = write_summary(out, data, rows)
    return 1 if summary["FAIL"] else (2 if summary["INCOMPLETE"] else 0)


if __name__ == "__main__":
    raise SystemExit(main())
