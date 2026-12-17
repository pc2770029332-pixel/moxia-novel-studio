"""本地 API 连接诊断历史（与 NovelFlow 兼容的 record/load/clear 接口）。"""
from __future__ import annotations

import json
from pathlib import Path

from .config import CONFIG_DIR, API_LOG_FILE


def _ensure() -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)


async def record(entry: dict) -> None:
    try:
        _ensure()
        line = json.dumps(entry, ensure_ascii=False)
        with API_LOG_FILE.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except Exception:
        pass


async def load(limit: int = 50) -> list[dict]:
    try:
        if not API_LOG_FILE.exists():
            return []
        lines = API_LOG_FILE.read_text(encoding="utf-8").splitlines()
        out: list[dict] = []
        for ln in reversed(lines[-limit * 2:]):
            ln = ln.strip()
            if not ln:
                continue
            try:
                out.append(json.loads(ln))
            except Exception:
                continue
            if len(out) >= limit:
                break
        return out
    except Exception:
        return []


async def clear() -> None:
    try:
        if API_LOG_FILE.exists():
            from .storage import write_text
            write_text(API_LOG_FILE, "")
    except Exception:
        pass
