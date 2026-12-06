#!/usr/bin/env python3
"""中途接手（A8）：把既有书稿导入为 NovelForge 作品目录。

用法：
  # 单文件整本（自动按 第N章 切；切不出按 6000 字滑窗）
  python tools/import_book.py --title 我的旧书 --source 舊稿.txt --genre 都市

  # 已分章目录（按文件名里的章号排序；每文件 = 一章）
  python tools/import_book.py --title 我的旧书 --source 稿件目录/ --words-per-chapter 2200

  # 顺带补记忆（逐章调 continuity 提示词，产生 memory/state.json）
  python tools/import_book.py --title 我的旧书 --source 舊稿.txt --memory

  # 指定已有背景设定
  python tools/import_book.py --title 我的旧书 --source 稿件目录/ --bible bible.md

产物（data/小说创作/{slug}-{id}/）：
  chapters/NNN-polished.md  正文
  project.json + state.json 可被 NovelWorkflow.restore 读取——
  status=error（"已导入"），在 /create 页面上对这部作品点「重试」即可从下一章继续。
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
import datetime
from dataclasses import asdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.config import DEFAULT_SETTINGS, CREATION_DIR, slugify  # noqa: E402
from src.creation.engine import NovelInput  # noqa: E402
from src.distill.engine import _split_chapters  # noqa: E402

_SLUG_ID = "".join(re.findall(r"[a-z0-9]", datetime.datetime.now().isoformat(timespec="seconds"))[-5:])
CHAPTER_FILE = re.compile(r"(\d{1,4})")
POLISHED_RE = re.compile(r"(\d{3})-polished\.md$")


def _now() -> str:
    return datetime.datetime.now().isoformat(timespec="seconds")


def collect_from_dir(src: Path) -> list[tuple[int, str]]:
    """目录导入：按文件名前导数字排序（第3章.md / 003.md / 003-polished.md 都认）。"""
    rows: list[tuple[int, str, Path]] = []
    for p in sorted(src.iterdir()):
        if not p.is_file() or p.suffix.lower() not in (".md", ".txt"):
            continue
        m = CHAPTER_FILE.search(p.stem)
        if not m:
            continue
        rows.append((int(m.group(1)), p.read_text(encoding="utf-8", errors="ignore"), p))
    rows.sort(key=lambda r: r[0])
    return [(no, text) for no, text, _ in rows]


_CH_NO = re.compile(r"第\s*(\d+)\s*章")


def collect_from_txt(src: Path) -> list[tuple[int, str]]:
    text = src.read_text(encoding="utf-8", errors="ignore")
    chunks = _split_chapters(text)
    rows: list[tuple[int, str]] = []
    for i, (marker, body) in enumerate(chunks, 1):
        # marker 里有真实章号（第10章）就保留原章号，续写时 current_chapter 才对得上
        m = _CH_NO.search(marker or "")
        rows.append((int(m.group(1)) if m else i, body))
    return rows


async def backfill_memory(out_dir: Path, inp: NovelInput, settings, body_by_no: dict[int, str],
                          concurrency: int = 3) -> None:
    """逐章跑 continuity 提示词补记忆（最贵的一步，--memory 才开）。

    逐章串合并发 3：记忆是累积的（previous_memory 依赖上一章结果），
    所以这里必须串行等待，不能用 gather。
    """
    from src.llm_client import LLMClient
    from src.creation import prompts as cpr
    from src.creation.engine import parse_continuity_json, render_continuity_md, _merge_continuity

    llm = LLMClient()
    state: dict = {}
    md_path = out_dir / "memory" / "continuity.md"
    st_path = out_dir / "memory" / "state.json"
    cfg = settings.get("continuity") or settings.get("default")
    for no in sorted(body_by_no):
        previous = json.dumps(state, ensure_ascii=False) if state else "暂无"
        messages = [
            {"role": "system", "content": cpr.system("continuity")},
            {"role": "user", "content": cpr.user("continuity", chapter_no=no,
                                                 previous_memory=previous, chapter=body_by_no[no])},
        ]
        try:
            raw = await llm.chat(cfg, messages, role="continuity", json_mode=True)
            parsed = parse_continuity_json(raw)
            if not parsed:
                print(f"  ⚠ 第 {no} 章记忆解析失败，跳过（正文已导入）")
                continue
            state = _merge_continuity(parsed, no)
            st_path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
            md_path.write_text(render_continuity_md(state), encoding="utf-8")
            print(f"  ✅ 第 {no} 章记忆已补（人物 {len(state.get('characters') or {})}，伏笔 {len(state.get('open_threads') or [])}）")
        except Exception as exc:
            print(f"  ⚠ 第 {no} 章记忆失败：{exc}（继续后面的章）")
    _ = concurrency  # 串行是有意为之（见 docstring），参数保留兼容旧调用


def main() -> None:
    ap = argparse.ArgumentParser(description="把既有书稿导入 NovelForge（中途接手）")
    ap.add_argument("--title", required=True)
    ap_argument = ap.add_argument("--source", required=True, help="整本 txt 或分章目录")
    ap.add_argument("--genre", default="都市")
    ap.add_argument("--total-words", type=int, default=600000)
    ap.add_argument("--words-per-chapter", type=int, default=2200)
    ap.add_argument("--platform", default="", help="fanqie/qimao/qidian/jjwxc/ciweimao")
    ap.add_argument("--bible", help="已有背景设定 md/txt（写入 bible.md）")
    ap.add_argument("--memory", action="store_true", help="逐章调 LLM 补连续性记忆（贵、慢）")
    ap.add_argument("--slug", default="", help="目录名前缀（默认自动从书名 slug）")
    args = ap.parse_args()

    src = Path(args.source)
    if not src.exists():
        print(f"源不存在：{src}")
        sys.exit(1)
    chapters = collect_from_dir(src) if src.is_dir() else collect_from_txt(src)
    if not chapters:
        print("没有解析出任何章节（txt 需要 第N章 标题；目录需要文件名带数字）。")
        sys.exit(1)

    slug = args.slug or slugify(args.title, fallback="imported")
    out_dir = CREATION_DIR / f"{slug}-{_SLUG_ID}"
    (out_dir / "chapters").mkdir(parents=True, exist_ok=True)
    (out_dir / "memory").mkdir(exist_ok=True)
    (out_dir / "receipts").mkdir(exist_ok=True)

    inp = NovelInput.from_dict({
        "title": args.title, "genre": args.genre,
        "total_words": args.total_words,
        "chapters": max(len(chapters), 1),
        "words_per_chapter": args.words_per_chapter,
        "platform": args.platform,
        "skip_volume_review": True, "skip_outline_review": True, "skip_body_review": True,
        "machine_review": False,
    })
    (out_dir / "project.json").write_text(
        json.dumps(asdict(inp), ensure_ascii=False, indent=2), encoding="utf-8")

    body_by_no: dict[int, str] = {}
    for no, body in chapters:
        body = body.strip()
        if not body:
            continue
        (out_dir / "chapters" / f"{no:03d}-polished.md").write_text(body, encoding="utf-8")
        body_by_no[no] = body
    last = max(body_by_no)

    if args.bible:
        bp = Path(args.bible)
        (out_dir / "bible.md").write_text(bp.read_text(encoding="utf-8", errors="ignore"), encoding="utf-8")
    else:
        (out_dir / "bible.md").write_text(
            "（中途接手：未提供背景设定。续写前请编辑本文件，或重新跑背景环节。）", encoding="utf-8")

    settings = DEFAULT_SETTINGS
    if args.memory:
        print(f"开始补记忆（{len(body_by_no)} 章，串行调用 continuity）…")
        asyncio.run(backfill_memory(out_dir, inp, settings, body_by_no))

    steps = {}
    for key in ("background", "writer", "polisher", "continuity"):
        steps[key] = {"key": key, "status": "done", "output": "", "error": "",
                      "started_at": _now(), "finished_at": _now()}
    steps["outline"] = {"key": "outline", "status": "pending", "output": "", "error": "",
                        "started_at": _now(), "finished_at": ""}
    state = {
        "id": out_dir.name, "status": "error",
        "error_message": "中途接手导入完成：正文已就位。点「重试」会先生成本卷规划，再继续往下写。",
        "current_step": "outline", "current_chapter": last, "current_volume": 1,
        "batch_end": last, "created_at": _now(), "finished_at": "",
        "input": asdict(inp), "steps": steps,
    }
    (out_dir / "state.json").write_text(
        json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"已导入 {len(body_by_no)} 章到 {out_dir}")
    print(f"恢复方式：重启服务后，本作品会出现在 /create 列表，点「重试」从第 {last + 1} 章继续。")
    if not args.memory:
        print("注意：未补记忆（--memory 未开）。续写前建议先补，否则下一章没有前情。")


if __name__ == "__main__":
    main()
