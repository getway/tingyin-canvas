# -*- coding: utf-8 -*-
"""扩展受控配置存储与密钥门面：统一落盘路径与密钥隔离。"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from .. import config, secrets_store

_NAME_RX = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")


class ExtConfigStore:
    """扩展专属配置 JSON 读写器（`<DATA_DIR>/ext/<ext_id>/<name>.json`，原子写盘）。"""

    def __init__(self, ext_id: str, name: str = "config"):
        clean = str(name or "config").strip().lower()
        if not _NAME_RX.match(clean):
            raise ValueError(f"配置名不合法：{name!r}")
        self.ext_id = ext_id
        self.name = clean

    @property
    def path(self) -> Path:
        return Path(config.DATA_DIR) / "ext" / self.ext_id / f"{self.name}.json"

    def read(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            return raw if isinstance(raw, dict) else {}
        except (OSError, ValueError, UnicodeDecodeError):
            return {}

    def write(self, data: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise ValueError("扩展配置顶层必须是 dict")
        target = self.path
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, target)
        return dict(data)

    def get(self, key: str, default: Any = None) -> Any:
        return self.read().get(key, default)

    def set(self, key: str, value: Any) -> dict[str, Any]:
        cur = self.read()
        cur[str(key)] = value
        return self.write(cur)


class ExtSecretStore:
    """扩展专属密钥门面：复用主干 `secrets_store`，前缀强隔离 `ext_<ext_id>_<key>`。"""

    def __init__(self, ext_id: str):
        self.ext_id = ext_id

    def _ref(self, key: str) -> str:
        clean = str(key or "").strip()
        if not clean or "/" in clean or "\\" in clean or ".." in clean:
            raise ValueError(f"密钥名不合法：{key!r}")
        ref = secrets_store.safe_ref(f"ext_{self.ext_id}_{clean}")
        if not ref:
            raise ValueError(f"密钥名不合法：{key!r}")
        return ref

    def save(self, key: str, value: str) -> str:
        return secrets_store.save(self._ref(key), value)

    def read(self, key: str, env_var: str = "") -> str:
        if env_var:
            val = (os.getenv(str(env_var).strip()) or "").strip()
            if val:
                return val
        return secrets_store.read(self._ref(key))

    def remove(self, key: str) -> None:
        secrets_store.remove(self._ref(key))

    def has(self, key: str, env_var: str = "") -> bool:
        return bool(self.read(key, env_var=env_var))

    def hint(self, key: str, env_var: str = "") -> str:
        val = self.read(key, env_var=env_var)
        return f"••••{val[-4:]}" if len(val) > 4 else ("••••" if val else "")
