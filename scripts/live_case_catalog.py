"""真实工作流测试清单：验证随包覆盖、选择范围和依赖，零用例不能成功。"""
from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "tests" / "fixtures" / "live_workflows.json"


def load_catalog(path: Path = FIXTURE) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("schema") != "live-workflows/v1" or not data.get("cases"):
        raise ValueError("真跑清单为空或格式不支持")
    return data


def coverage_errors(cases: list[dict], apps: list[dict]) -> list[str]:
    ids = [row.get("id") for row in cases]
    shipped = {row["id"]: row for row in apps if row.get("ship")}
    errors = []
    if not ids or len(ids) != len(set(ids)):
        errors.append("真跑用例为空或ID重复")
    if set(ids) != set(shipped):
        errors.append(f"随包覆盖不一致：缺 {sorted(set(shipped) - set(ids))}；"
                      f"多 {sorted(set(ids) - set(shipped))}")
    for case in cases:
        if case.get("expect") not in {"image", "audio", "video"}:
            errors.append(f"{case.get('id')} 缺合法产物断言")
        if case.get("kind") != shipped.get(case.get("id"), {}).get("kind"):
            errors.append(f"{case.get('id')} kind与目录不一致")
    return errors


def select_cases(cases: list[dict], ids: list[str]) -> list[dict]:
    if not cases:
        raise ValueError("没有可执行的真跑用例")
    if not ids:
        return list(cases)
    unknown = set(ids) - {row["id"] for row in cases}
    if unknown:
        raise ValueError("未找到真跑用例：" + ", ".join(sorted(unknown)))
    return [row for row in cases if row["id"] in ids]


def shipped_apps() -> list[dict]:
    path = ROOT / "workflows" / "_spec" / "builtin_apps.json"
    return json.loads(path.read_text(encoding="utf-8"))["apps"]
