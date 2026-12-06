#!/usr/bin/env python3
"""导出「提示词清单.md」：从 src/prompt_store.py 的 DEFAULTS 逐字导出。

用法： python tools/export_prompts.py [--out 提示词清单.md]
"""

from __future__ import annotations

import argparse
import datetime
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.prompt_store import DEFAULTS, GROUPS, LABELS, VARS  # noqa: E402

GROUP_TITLE = {"creation": "小说创作", "distill": "知识蒸馏"}


def build() -> str:
    today = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    total = sum(len(DEFAULTS[g]) for g in GROUPS)
    lines = [
        f"# NovelForge 提示词清单（第 4 版 · {today}）",
        "",
        "本文件由 `tools/export_prompts.py` 从 `src/prompt_store.py` 的 `DEFAULTS` 直接导出，"
        "与页面 `/prompts.html` 看到的完全一致。",
        "改动提示词请走页面，不要改这个文件（它只是导出副本）。",
        "",
        f"共 {total} 个环节：创作 {len(DEFAULTS['creation'])} 个、蒸馏 {len(DEFAULTS['distill'])} 个。",
        "",
    ]
    for g in GROUPS:
        lines += [f"# {GROUP_TITLE.get(g, g)}（{g}）", ""]
        for step, parts in DEFAULTS[g].items():
            label = (LABELS.get(g) or {}).get(step) or step
            lines.append(f"## {label} · `{step}`")
            lines.append("")
            vary = (VARS.get(g) or {}).get(step) or []
            lines.append(f"- 提供变量：{', '.join(vary) if vary else '（无）'}")
            lines.append("")
            for part in ("system", "user"):
                body = parts.get(part) or ""
                if not body:
                    continue
                lines += [f"### {part}", "", "```text", body.rstrip(), "```", ""]
    return "\n".join(lines).rstrip() + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description="导出提示词清单")
    ap.add_argument("--out", default=str(ROOT / "提示词清单.md"))
    args = ap.parse_args()
    text = build()
    Path(args.out).write_text(text, encoding="utf-8")
    n = sum(len(DEFAULTS[g]) for g in GROUPS)   # 正文里含 markdown 模板的 "## " 行，不能按行数算
    print(f"已导出 {args.out}（{len(text)} 字，{n} 个环节）")


if __name__ == "__main__":
    main()
