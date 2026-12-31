"""单个unittest文件的结构化执行器；失败、跳过和零用例分别记账。"""
from __future__ import annotations

import importlib.util
import json
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def run_file(path: Path) -> dict:
    sys.path[:0] = [str(ROOT), str(ROOT / "tests"), str(ROOT / "scripts")]
    started = time.monotonic()
    spec = importlib.util.spec_from_file_location("tests." + path.stem, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    suite = unittest.defaultTestLoader.loadTestsFromModule(module)
    result = unittest.TextTestRunner(verbosity=1).run(suite)
    detail = {"tests": result.testsRun, "failures": len(result.failures),
              "errors": len(result.errors), "skipped": len(result.skipped),
              "expected_failures": len(result.expectedFailures),
              "unexpected_successes": len(result.unexpectedSuccesses),
              "seconds": round(time.monotonic() - started, 3)}
    if not result.wasSuccessful() or not result.testsRun:
        detail["verdict"] = "FAIL"
    elif result.skipped or result.expectedFailures:
        detail["verdict"] = "INCOMPLETE"
    else:
        detail["verdict"] = "PASS"
    detail["skip_reasons"] = [{"test": str(test), "reason": reason}
                              for test, reason in result.skipped]
    return detail


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    path, output = Path(args[0]).resolve(), Path(args[1])
    if not path.is_relative_to(ROOT / "tests") or path.suffix != ".py":
        raise ValueError("只能执行仓库tests中的Python文件")
    try:
        detail = run_file(path)
    except Exception as exc:  # noqa: BLE001 - 导入失败必须写入报告
        import traceback
        traceback.print_exc()
        detail = {"verdict": "FAIL", "tests": 0, "reason": type(exc).__name__}
    output.write_text(json.dumps(detail, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if detail["verdict"] == "PASS" else (2 if detail["verdict"] == "INCOMPLETE" else 1)


if __name__ == "__main__":
    raise SystemExit(main())
