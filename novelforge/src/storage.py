"""Write complete files before replacing their previous versions."""
from __future__ import annotations

import os
import tempfile
from pathlib import Path


def write_text(path: Path, text: str, *, mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    permission = mode if mode is not None else (path.stat().st_mode & 0o777 if path.exists() else 0o600)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fchmod(handle.fileno(), permission)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)
