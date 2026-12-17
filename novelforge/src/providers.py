"""已用过的供应商（端点 + Key + 模型）存档。

为什么要有这个：换一家中转站就得重填 base_url / Key / 模型，填错一个字符就是
401 或 404，然后人就对着配置页猜。这里把「用通过的那套配置」按端点存下来，
下次换回来一键填入，不用凭记忆重打。

只落在本机 `.config/providers.json`（0600）。列表接口一律掩码，只有
「填入」那个接口会把 Key 原样回给本页面（本机单用户工具，值这个便利）。
"""

from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path
from typing import Any

from . import config

PATH: Path = config.CONFIG_DIR / "providers.json"
MAX_PROVIDERS = 20
_FIELDS = ("base_url", "api_key", "model", "transport", "temperature", "max_tokens", "auto_tokens", "reasoning_effort")


def _load() -> list[dict[str, Any]]:
    if not PATH.exists():
        return []
    try:
        data = json.loads(PATH.read_text(encoding="utf-8"))
    except Exception:
        return []
    items = data.get("providers") if isinstance(data, dict) else data
    return [i for i in (items or []) if isinstance(i, dict)]


def _save(items: list[dict[str, Any]]) -> None:
    from .storage import write_text
    PATH.parent.mkdir(parents=True, exist_ok=True)
    write_text(PATH, json.dumps({"providers": items}, ensure_ascii=False, indent=2))
    try:
        os.chmod(PATH, 0o600)
    except Exception:
        pass


def _host(base_url: str) -> str:
    raw = str(base_url or "").strip()
    if not raw:
        return ""
    if "://" not in raw:
        raw = "https://" + raw
    try:
        from urllib.parse import urlparse

        return urlparse(raw).hostname or raw
    except Exception:
        return raw


def _identity(cfg: dict[str, Any]) -> str:
    """同一台机器上换 Key 也算同一家供应商：按 host + 路径前缀认，不认 Key。"""
    return str(cfg.get("base_url") or "").strip().rstrip("/").lower()


def upsert(cfg: dict[str, Any], label: str = "") -> dict[str, Any] | None:
    base_url = str(cfg.get("base_url") or "").strip()
    api_key = str(cfg.get("api_key") or "").strip()
    if not base_url or not api_key or "****" in api_key:
        return None
    entry = {k: cfg.get(k) for k in _FIELDS if cfg.get(k) not in (None, "")}
    entry["base_url"], entry["api_key"] = base_url, api_key
    entry["label"] = label or _host(base_url) or base_url
    entry["updated_at"] = int(time.time())
    items = _load()
    ident = _identity(cfg)
    for i, old in enumerate(items):
        if _identity(old) == ident:
            entry["id"] = old.get("id") or uuid.uuid4().hex[:8]
            items[i] = entry
            break
    else:
        entry["id"] = uuid.uuid4().hex[:8]
        items.insert(0, entry)
    # 最近用过的排前面，超出上限丢最旧的
    items.sort(key=lambda x: int(x.get("updated_at") or 0), reverse=True)
    _save(items[:MAX_PROVIDERS])
    return entry


def list_masked() -> list[dict[str, Any]]:
    out = []
    for item in _load():
        key = str(item.get("api_key") or "")
        out.append(
            {
                "id": item.get("id"),
                "label": item.get("label") or _host(item.get("base_url", "")) or "未命名",
                "base_url": item.get("base_url"),
                "model": item.get("model"),
                "transport": item.get("transport"),
                "key_tail": ("…" + key[-4:]) if len(key) > 8 else "…",
                "updated_at": item.get("updated_at"),
            }
        )
    return out


def get(pid: str) -> dict[str, Any] | None:
    for item in _load():
        if item.get("id") == pid:
            return dict(item)
    return None


def delete(pid: str) -> bool:
    items = _load()
    left = [i for i in items if i.get("id") != pid]
    if len(left) == len(items):
        return False
    _save(left)
    return True
