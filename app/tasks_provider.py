# -*- coding: utf-8 -*-
"""「模型接入」模型的执行器：协议 v2 提交 + 轮询，产物落 assets/output。

与 `tasks_external.py` 的关系：两条路径的落脚点一样——共用任务表、状态值、结果结构，
前端不用区分。区别在"请求怎么发"：老路径读 `external_models.json` 的扁平映射，
这条读 `providers.json` 的协议 v2（submit / poll / response 三段声明）。

为什么不复用 `external_api.submit`：那份实现只认它自己的字段名；协议 v2 的
`pathMode` / `bodyMode` / 状态码重试这些语义都要在 `model_protocol` 里才成立。
硬合并会把两边的约束都揉糊，宁可多一个薄执行器。

取消语义：`should_stop` 命中只停止轮询，**不重新提交**——重发可能生成两份、扣两次费
（这条在 `model_protocol.run` 的注释里已经钉过，这里只是把同一个信号接进来）。
"""
from __future__ import annotations

import time
from typing import Optional

from . import config, external_api, model_protocol, provider_store


def _params(request: dict) -> dict:
    return dict(((request or {}).get("params") or {}))


def _model_id(request: dict) -> str:
    return str(_params(request).get("model") or (request or {}).get("workflow_json") or "")


def _resolve_model(model_id: str, provider_id: str = "") -> Optional[dict]:
    """按本地登记 id 取模型行；取不到再按上游名在同一个连接里回找。

    本地 id 是 `<provider>/<上游名>`，那是本项目的键；上游名是 `<上游名>`。
    两套名字在同一条链路上都出现过（老任务存目录 id，新请求体的 `{{params.model}}`
    用上游名），只按 id 精确匹配会把「明明登记过」的模型判成已删除——
    2026-12-09 用户就是这样拿到一句「已不在模型接入里」。
    """
    row = provider_store.model_of(model_id)
    if row:
        return row
    wanted = str(model_id or "").strip()
    if not wanted:
        return None
    for item in provider_store.models(provider_id):
        if str(item.get("name") or "").strip() == wanted:
            return item
    return None


def _upstream_name(request: dict, model: dict, model_id: str) -> str:
    """写进 `{{params.model}}` 的型号名。

    优先级：用户手填（模型名以工作流原值为准）> 目录给的上游名 > 登记行的 name >
    本地 id。本地 id 兜底只是别让字段空着，真发出去多半 400。
    """
    params = _params(request)
    values = params.get("values") if isinstance(params.get("values"), dict) else {}
    given = str(values.get("model") or "").strip()
    if given:
        return given
    return (str(params.get("upstream_model") or "").strip()
            or str(model.get("name") or "").strip()
            or str(model.get("model") or "").strip()
            or model_id)


def run(task_id: str, request: dict, *, update, cancel_requested) -> None:
    """跑一条协议 v2 任务。异常原样抛给 tasks.py 兜底写 failed。"""
    model_id = _model_id(request)
    model = _resolve_model(model_id, str((request or {}).get("provider_id") or ""))
    if not model:
        raise RuntimeError(
            f"模型 {model_id} 没有在「模型接入」登记：插件只提供候选清单，"
            "到那一页勾选它保存后再试（也可能刚被删除或改名）")
    # 回找命中时，后续一律按**登记行**的 id 认路：审计、任务记录、下次重跑都用得住
    model_id = str(model.get("id") or model_id)
    provider = provider_store.provider_of(str(model.get("provider") or ""))
    if not provider:
        raise RuntimeError(f"模型 {model_id} 的连接已不存在，去「模型接入」重新登记")
    key = provider_store.key_of(provider)
    if not key and str((provider.get("auth") or {}).get("mode")) != "none":
        raise RuntimeError(
            f"连接「{provider.get('label') or provider.get('id')}」还没有 Key："
            "先到「模型接入」里设置，或配置它声明的环境变量")

    params = _params(request)
    raw_refs = (request or {}).get("refs")
    raw_refs = raw_refs if isinstance(raw_refs, dict) else {}
    ctx = {
        "prompt": str((request or {}).get("prompt") or ""),
        # 模板里的 `{{params.model}}` 要的是**上游型号名**，不是本地 id：发
        # `ark/doubao-…` 上游回「模型不存在」。执行侧查表用的本地 id 在上面
        # `_model_id()` 就取完了，这两个名字不能共用同一个字段。
        # 用户手填的 model 参数优先（模型名以工作流原值为准）。
        "params": {"model": _upstream_name(request, model, model_id),
                   **dict(params.get("values") or {})},
        # 参考素材两条来源都认：画布把槽位放在顶层的 refs，应用页把图放在
        # params.images。只读一处会让另一条链路永远发不出参考图。
        "refs": {
            "images": list(raw_refs.get("images") or params.get("images") or []),
            "videos": list(raw_refs.get("videos") or params.get("videos") or []),
            "audios": list(raw_refs.get("audios") or params.get("audios") or []),
        },
    }
    started = time.time()
    update(task_id, status="submitting", workflow_name=model_id, started_at=started,
           remote_provider="protocol-v2", remote_endpoint=model_id)

    def on_progress(info: dict) -> None:
        if cancel_requested(task_id):
            return
        update(task_id, progress={"state": info.get("state") or "running",
                                  "text": info.get("text") or "第三方生成中",
                                  "remote": "external",
                                  "elapsed": int(info.get("elapsed") or 0)})

    try:
        out = model_protocol.run(provider, model, ctx, key=key,
                                 on_progress=on_progress,
                                 should_stop=lambda: cancel_requested(task_id))
    except model_protocol.ProtocolError as exc:
        raise RuntimeError(str(exc)) from exc

    audit = {"provider": model_id, "submit_ms": int((time.time() - started) * 1000),
             "request": out.get("audit") or {}}
    update(task_id, audit=audit)

    state = str(out.get("state") or "")
    if state == "canceled":
        update(task_id, status="canceled", error="已取消等待（任务没有重新提交）",
               finished_at=time.time())
        return
    if state == "timeout":
        raise RuntimeError(str(out.get("message") or "第三方生成超时，可凭 task_id 续查"))
    if state == "failed":
        raise RuntimeError(str(out.get("message") or "第三方生成失败"))

    # 文本模型：没有产物文件，直接把文本放进结果，不假装下载
    if out.get("mode") == "text":
        text = str(out.get("text") or "")
        update(task_id, status="succeeded", finished_at=time.time(), error="", result={
            "prompt": ctx["prompt"], "images": [], "videos": [], "audios": [],
            "texts": [text] if text else [], "files": [], "items": [],
            "outputs": [], "workflow_json": "", "type": "external",
            "provider": "external",
            "params": params, "remote_task_id": str(out.get("task_id") or ""),
            "usage": out.get("usage") or {},
            "text": text,
        })
        return

    urls = list(out.get("urls") or [])
    # `files` 是执行器已经落好盘的产物（成片只能从 content 端点取的厂商走这条），
    # 与 urls 二选一或并存：并存时两种都要，不能只认一种丢掉另一半
    saved = [tuple(x) for x in (out.get("files") or []) if isinstance(x, (list, tuple))]
    if not urls and not saved:
        raise RuntimeError("模型返回成功，但响应里没有产物地址（去「模型接入」用本地预览核对字段路径）")
    # 产物一律落到本地资产库：外链可能过期、可能带鉴权串，不能直接交给前端
    items, buckets = [], {"image": [], "video": [], "audio": [], "file": []}
    for name, local_url in saved:
        kind = config.kind_of(str(name))
        items.append({"url": local_url, "kind": kind, "name": name,
                      "node_id": "", "class_type": "external"})
        buckets.setdefault(kind, []).append(local_url)
    for url in urls:
        try:
            name, local_url = external_api.download(url)
        except Exception as exc:  # noqa: BLE001 - 单个产物失败不该毁掉整次任务
            raise RuntimeError(f"产物下载失败：{exc}") from exc
        kind = config.kind_of(name)
        items.append({"url": local_url, "kind": kind, "name": name,
                      "node_id": "", "class_type": "external"})
        buckets.setdefault(kind, []).append(local_url)

    update(task_id, status="succeeded", finished_at=time.time(), error="", result={
        "prompt": ctx["prompt"],
        "images": buckets.get("image", []),
        "videos": buckets.get("video", []),
        "audios": buckets.get("audio", []),
        "texts": [],
        "files": buckets.get("file", []),
        "items": items,
        "outputs": [item["url"] for item in items],
        "workflow_json": "",
        "type": "external",
        "provider": "external",
        "params": params,
        "remote_task_id": str(out.get("task_id") or ""),
        "usage": out.get("usage") or {},
        "protocol_version": 2,
    })
