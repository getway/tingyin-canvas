# -*- coding: utf-8 -*-
"""打包前门禁：内置工作流逐条**真跑**一遍（用户 2026-12-01 拍板）。

为什么要有这个脚本
------------------
`wf_matrix_test.py` 只组装不提交——它保证「请求发得对」；
`live_comfy_check.py` 默认档只对 /object_info 核对节点与权重——它保证「这台机器装得齐」。
但「配置能组装」和「真能出产物」之间还有一层：模板本身的图能不能在这台机器上
跑通、保存节点有没有吐文件、产物是不是目标类型。历史上四个「悄悄跑错」的事故
都发生在这一层，而打包前的检查只有前两层。

用户口径：「以后打包前需要把内置的工作流的功能都测试一遍。」

做什么
------
按 `workflows/_spec/builtin_apps.json` 逐条真跑（约 10-25 分钟，占 GPU）：

  · 图片 5 条（t2i/moss/edit/inpaint/remove/outpaint）→ 产物是 PNG
  · 超分 2 条（ESRGAN / VOSR2+SeedVR2）→ 产物是 PNG
  · 视频 5 条（lossless / full-single / lipsync / anchor / lipsync-anchor）→ 产物是 MP4
  · 音频 1 条（Qwen3 音色克隆）→ 产物是音频

素材自造（渐变 PNG / 正弦 WAV），视频模板的驱动音频与接续源视频由第一条跑出的
成片回灌——这正是用户真实用法（拿上一段输出当下一段输入）。

用法
----
    python scripts/live_all_check.py                # 全量 14 条（占 GPU，十几分钟）
    python scripts/live_all_check.py --quick        # 只跑 4 条代表（图/编/超分/视频，~5 分钟）
    python scripts/live_all_check.py --app builtin/qwen21-turbo-edit
    python scripts/live_all_check.py --json         # 机器可读
    python scripts/live_all_check.py --timeout 600

产物与报告留档在 `data/tmp/live-all-<ts>/`。退出码：0 全过 / 1 有失败 / 2 连不上 ComfyUI。
"""
from __future__ import annotations

import argparse
import io
import json
import math
import shutil
import struct
import sys
import time
import wave
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# 每条模板的输入与断言：不按「能组装」判过，按「status=success 且有目标类型产物」判过。
# values/refs 是这套脚本自己声明的事实（测试素材名），不是产品配置 ——
# hardcode-ok: 真跑清单本身就是被测对象，素材名是本脚本造出来的临时文件。
CASES: list[dict] = [
    {"id": "builtin/qwen21-turbo-t2i", "kind": "image", "expect": "image",
     "values": {"prompt": "雨后街巷，暖黄路灯", "width": 1024, "height": 576,
                "seed": 20261201, "batch_size": 1}},
    {"id": "builtin/moss-t2i", "kind": "image", "expect": "image",
     "values": {"prompt": "一只橘猫", "width": 1024, "height": 576,
                "seed": 20261201, "batch_size": 1}},
    {"id": "builtin/qwen21-turbo-edit", "kind": "image", "expect": "image",
     "values": {"source": "@IMG", "prompt": "把杯子换成红色"}},
    {"id": "builtin/qwen21-turbo-inpaint", "kind": "image", "expect": "image",
     "values": {"source": "@IMG", "prompt": "在杯子旁边加一朵云"}},
    {"id": "builtin/qwen21-turbo-remove", "kind": "image", "expect": "image",
     "values": {"source": "@IMG", "prompt": "去掉杯子的把手"}},
    {"id": "builtin/qwen21-turbo-outpaint", "kind": "image", "expect": "image",
     "values": {"source": "@IMG", "prompt": "把画面向四周扩展"}},
    {"id": "builtin/upscale-esrgan", "kind": "upscale", "expect": "image",
     "values": {"source": "@IMG"}},
    {"id": "builtin/upscale-vosr2-seedvr2", "kind": "upscale", "expect": "image",
     "values": {"source": "@IMG"}},
    {"id": "builtin/audio-voiceclone-qwen3", "kind": "audio", "expect": "audio",
     "values": {"source": "@WAV", "prompt": "这是一条用于测试的台词。", "seed": 20261201}},
    {"id": "builtin/h3-lossless", "kind": "video-h3", "expect": "video",
     "values": {"prompt": "一只猫在草地上走路", "seed": 20261201,
                "aspect_ratio": "16:9 (Widescreen)", "megapixels": 0.3, "duration": 2},
     "refs": {"images": ["@IMG"]}},
    {"id": "builtin/h3-full-single", "kind": "video-h3", "expect": "video",
     "values": {"prompt": "一只猫在草地上走路", "seed": 20261201,
                "aspect_ratio": "16:9 (Widescreen)", "megapixels": 0.3, "duration": 2},
     "refs": {"images": ["@IMG"]}},
    {"id": "builtin/h3-lipsync", "kind": "video-h3", "expect": "video",
     "values": {"prompt": "测试口型", "seed": 20261201,
                "aspect_ratio": "16:9 (Widescreen)", "megapixels": 0.3, "duration": 2},
     "refs": {"images": ["@IMG"], "audios": ["@DRV"]}, "needs": ["video_with_audio"]},
    {"id": "builtin/h3-anchor", "kind": "video-h3", "expect": "video",
     "values": {"prompt": "测试接续", "seed": 20261201,
                "aspect_ratio": "16:9 (Widescreen)", "megapixels": 0.3, "duration": 2},
     "refs": {"images": ["@IMG"], "context": ["@CTX"]}, "needs": ["video_any"]},
    {"id": "builtin/h3-lipsync-anchor", "kind": "video-h3", "expect": "video",
     "values": {"prompt": "测试口播锚点", "seed": 20261201,
                "aspect_ratio": "16:9 (Widescreen)", "megapixels": 0.3, "duration": 2},
     "refs": {"images": ["@IMG"], "audios": ["@DRV"], "context": ["@CTX"]},
     "needs": ["video_with_audio", "video_any"]},
    # 全员到齐才补齐第 15 条：continuum 的必填是「驱动音频 + 1 张参考图」，
    # 两样都不是模板自带的（模板里是空槽），所以只能排在出过成片之后跑。
    {"id": "builtin/h3-continuum", "kind": "video-h3", "expect": "video",
     "values": {"prompt": "一只猫在草地上继续走", "seed": 20261201,
                "aspect_ratio": "16:9 (Widescreen)", "megapixels": 0.3, "duration": 2},
     "refs": {"images": ["@IMG"], "audios": ["@DRV"]}, "needs": ["video_with_audio"]},
]
# 代表集：--quick 用。挑「最容易坏的方向」各一条 —— 纯文生图 / 带底图编辑 /
# 超分（纯工具模板，不接提示词）/ 视频图生视频。它们挂了基本能代表同一类全挂。
QUICK_IDS = ("builtin/qwen21-turbo-t2i", "builtin/qwen21-turbo-edit",
             "builtin/upscale-vosr2-seedvr2", "builtin/h3-lossless")

IMG_NAME = "livetest_upscale_in.png"
WAV_NAME = "livetest_voice_ref.wav"
DRV_NAME = "livetest_drive.mp4"
CTX_NAME = "livetest_context.mp4"
VIDEO_SUBDIR = "H3X"


# ------------------------------------------------------------------ 素材制造

def _png_bytes(width: int, height: int, seed: int) -> bytes:
    rows = []
    for y in range(height):
        row = bytearray([0])
        for x in range(width):
            row += bytes(((seed * 53 + x * 200 // width) % 256,
                          (seed * 31 + y * 160 // height) % 256,
                          (seed * 17 + (x + y) * 90 // (width + height)) % 256))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def _wav_bytes(seconds: float = 9.0) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(22050)
        frames = bytearray()
        rate = 22050
        for i in range(int(rate * seconds)):
            value = int(12000 * math.sin(2 * math.pi * 220 * i / rate)
                        * (0.6 + 0.4 * math.sin(2 * math.pi * 0.7 * i / rate)))
            frames += struct.pack("<h", value)
        handle.writeframes(bytes(frames))
    return buffer.getvalue()


def input_dir():
    from app import config  # noqa: PLC0415

    dirs = config.comfy_media_dirs("input")
    if not dirs:
        raise RuntimeError("找不到 ComfyUI input 目录，没法放测试素材")
    dirs[0].mkdir(parents=True, exist_ok=True)
    return dirs[0]


def output_dir() -> Path:
    from app import config  # noqa: PLC0415

    # ComfyUI Desktop 常同时给出 Shared/output（真产物落点）与安装目录里的
    # output（历史副本）。原先 len>1 时取 dirs[1]，报告与素材回灌就指到副本，
    # 真跑产物找不到。按「哪个目录里有 H3X 子目录 / 最近的 mp4」选，不靠位置猜。
    dirs = [Path(d) for d in config.comfy_media_dirs("output")]
    if len(dirs) == 1:
        dirs[0].mkdir(parents=True, exist_ok=True)
        return dirs[0]
    scored = []
    for d in dirs:
        newest = 0.0
        if d.is_dir():
            for f in d.rglob("*.mp4"):
                try:
                    newest = max(newest, f.stat().st_mtime)
                except OSError:
                    continue
        scored.append((newest, d))
    scored.sort(key=lambda x: x[0], reverse=True)
    best = scored[0][1]
    best.mkdir(parents=True, exist_ok=True)
    return best


def seed_materials() -> dict[str, str]:
    """造测试素材，返回占位符 → 真实文件名。"""
    names: dict[str, str] = {}
    inp = input_dir()
    img = inp / IMG_NAME
    if not img.exists():
        img.write_bytes(_png_bytes(512, 320, 3))
    names["@IMG"] = IMG_NAME
    wav = inp / WAV_NAME
    if not wav.exists():
        wav.write_bytes(_wav_bytes())
    names["@WAV"] = WAV_NAME
    return names


# ------------------------------------------------------------------ 执行

def _substitute(value, names: dict[str, str]):
    if isinstance(value, str):
        return names.get(value, value)
    if isinstance(value, list):
        return [_substitute(item, names) for item in value]
    if isinstance(value, dict):
        return {key: _substitute(item, names) for key, item in value.items()}
    return value


def _first_output(items: list[dict], kind: str) -> dict | None:
    return next((item for item in items if item.get("kind") == kind), None)


def _video_asset(kind: str, which: str = "first") -> str | None:
    """从 ComfyUI output 里找最近一次跑出的视频，给 lipsync/anchor 当素材。

    这一步同时模拟了用户的真实用法：拿上一段的成片当下一段的驱动音频 / 接续源。
    """
    base = output_dir() / VIDEO_SUBDIR
    if not base.is_dir():
        return None
    pattern = "*-audio.mp4" if kind == "video_with_audio" else "*.mp4"
    rows = sorted(base.glob(pattern), key=lambda p: p.stat().st_mtime)
    return rows[-1].name if rows else None


def run_case(case: dict, names: dict[str, str], timeout: float) -> dict:
    from app import comfy, resource_spec, workflows  # noqa: PLC0415

    values = _substitute(case.get("values") or {}, names)
    refs = _substitute(case.get("refs") or {}, names)
    for need in case.get("needs") or []:
        slot = {"video_with_audio": "@DRV", "video_any": "@CTX"}.get(need)
        if slot and slot not in names:
            return {"ok": False, "app": case["id"], "kind": case.get("expect"),
                    "detail": f"缺前置素材 {need}（没有可用的上一段成片）", "app_kind": case["kind"]}
    wf = str(case.get("workflow") or "")
    if not wf:
        row = resource_spec.lookup_tool(case["id"])[0]
        if row is None:
            return {"ok": False, "app": case["id"], "kind": case.get("expect"),
                    "detail": "目录里找不到这条内置应用", "app_kind": case["kind"]}
        wf = str(row.get("workflow") or "")
    started = time.time()
    try:
        composed = resource_spec.build_request(case["kind"], wf, values,
                                               refs=refs or None)
        graph, _meta = workflows.build_workflow(composed["body"])
        prompt_id = comfy.submit(graph)
    except Exception as exc:  # noqa: BLE001 - 组装/提交失败本身就是结论
        return {"ok": False, "app": case["id"], "kind": case.get("expect"),
                "app_kind": case["kind"], "detail": f"{type(exc).__name__}: {exc}"}
    entry: dict | None = None
    deadline = time.time() + max(30.0, timeout)
    while time.time() < deadline:
        entry = comfy.history(prompt_id)
        if entry:
            break
        time.sleep(3)
    if not entry:
        return {"ok": False, "app": case["id"], "kind": case.get("expect"),
                "app_kind": case["kind"], "prompt_id": prompt_id,
                "detail": f"{int(timeout)} 秒内没有结果", "seconds": round(time.time() - started)}
    status = (entry.get("status") or {}).get("status_str") or ""
    items = comfy.outputs_of(graph, entry)
    want = case.get("expect") or "image"
    hit = _first_output(items, want)
    if status == "error":
        messages = (entry.get("status") or {}).get("messages") or []
        return {"ok": False, "app": case["id"], "kind": want, "app_kind": case["kind"],
                "prompt_id": prompt_id, "seconds": round(time.time() - started),
                "detail": f"ComfyUI 报错：{json.dumps(messages, ensure_ascii=False)[:300]}"}
    if not hit:
        kinds = sorted({str(item.get('kind')) for item in items}) or ["（无产物）"]
        return {"ok": False, "app": case["id"], "kind": want, "app_kind": case["kind"],
                "prompt_id": prompt_id, "seconds": round(time.time() - started),
                "detail": f"跑完了但没有 {want} 产物（实际 {kinds}）"}
    item = hit.get("item") or {}
    return {"ok": True, "app": case["id"], "kind": want, "app_kind": case["kind"],
            "prompt_id": prompt_id, "seconds": round(time.time() - started),
            "file": item.get("filename"), "subfolder": item.get("subfolder") or ""}


def harvest_videos(results: list[dict], names: dict[str, str]) -> None:
    """把本次跑出的成片回灌成后续模板的驱动音频/接续源。

    LoadAudio/LoadVideo 只认 input 目录，所以要复制过去；文件名带 -audio 的
    才有音轨（无损融合带 VFS mancha 的产物才混音）。
    """
    inp = input_dir()
    out = output_dir() / VIDEO_SUBDIR
    if not out.is_dir():
        return
    with_audio = sorted(out.glob("*-audio.mp4"), key=lambda p: p.stat().st_mtime)
    any_video = sorted(out.glob("*.mp4"), key=lambda p: p.stat().st_mtime)
    if with_audio and "@DRV" not in names:
        shutil.copy(with_audio[-1], inp / DRV_NAME)
        names["@DRV"] = DRV_NAME
    if any_video and "@CTX" not in names:
        shutil.copy(any_video[-1], inp / CTX_NAME)
        names["@CTX"] = CTX_NAME


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="打包前内置工作流全量真跑")
    parser.add_argument("--quick", action="store_true", help="只跑 4 条代表（约 5 分钟）")
    parser.add_argument("--app", action="append", default=[], help="只跑指定 id（可重复）")
    parser.add_argument("--timeout", type=float, default=480.0, help="单条等待秒数")
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_args(argv)

    from app import comfy  # noqa: PLC0415  延迟导入，--help 不拉起 app

    try:
        comfy.object_info()
    except Exception as exc:  # noqa: BLE001
        print(f"连不上 ComfyUI：{exc}")
        print("先启动 ComfyUI 再跑；打包门禁（release_check）会把这一项记为 fail。")
        return 2

    cases = CASES
    if args.app:
        cases = [c for c in cases if c["id"] in args.app]
    elif args.quick:
        cases = [c for c in cases if c["id"] in QUICK_IDS]

    outdir = ROOT / "data" / "tmp" / ("live-all-" + time.strftime("%Y%m%d-%H%M%S"))
    outdir.mkdir(parents=True, exist_ok=True)
    names = seed_materials()
    print(f"证据目录：{outdir}")
    print(f"真跑 {len(cases)} 条内置工作流（占 GPU）……", flush=True)

    results: list[dict] = []
    failed = 0
    for index, case in enumerate(cases, 1):
        result = run_case(case, names, args.timeout)
        results.append(result)
        if result.get("ok"):
            print(f"  [{index}/{len(cases)}] OK   {case['id']} → {result.get('file')}"
                  f"（{result.get('seconds')}s）", flush=True)
        else:
            failed += 1
            print(f"  [{index}/{len(cases)}] FAIL {case['id']}：{result.get('detail')}",
                  flush=True)
        # lipsync/anchor 要上一段的成片当素材：跑完视频条目立刻回灌
        if result.get("kind") == "video" and result.get("ok"):
            harvest_videos(results, names)

    report = {"started": time.strftime("%Y-%m-%d %H:%M:%S"),
              "total": len(cases), "failed": failed, "results": results}
    (outdir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2),
                                        encoding="utf-8")
    if args.as_json:
        print(json.dumps(report, ensure_ascii=False))
    else:
        print(f"\n{len(cases) - failed}/{len(cases)} 条真跑通过；报告 {outdir / 'report.json'}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
