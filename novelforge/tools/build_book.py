"""把已生成章节拼成一本可读的 Markdown（给作者自己通读、发给别人看）。

用法：
    python tools/build_book.py --project data/小说创作/拾骨人-demo
    python tools/build_book.py --project DIR --from 1 --to 10 --out 前十章.md

正文优先取 *-polished.md，缺失则退回 *-draft.md。章节按文件名数字排序，
标题行沿用正文自带的第一行（若无则以「第 N 章」占位）。
"""
from __future__ import annotations

import argparse
import re
from pathlib import Path

HEAD = re.compile(r"^\s*(第[〇零一二三四五六七八九十百千0-9]+章[^\n]*)$")


def _chapter_files(project: Path) -> dict[int, Path]:
    ch_dir = project / "chapters"
    found: dict[int, Path] = {}
    if not ch_dir.is_dir():
        return found
    for p in ch_dir.glob("*.md"):
        m = re.match(r"^(\d{3})-(polished|draft)$", p.stem)
        if not m:
            continue
        no = int(m.group(1))
        if m.group(2) == "draft" and no in found:
            continue
        found[no] = p
    return dict(sorted(found.items()))


def _read_title(path: Path, no: int) -> tuple[str, str]:
    text = path.read_text(encoding="utf-8").strip()
    lines = text.splitlines()
    if lines and HEAD.match(lines[0]):
        return lines[0].strip(), "\n".join(lines[1:]).strip()
    return f"第 {no} 章", text


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    ap.add_argument("--from", dest="start", type=int, default=1)
    ap.add_argument("--to", dest="end", type=int, default=10 ** 6)
    ap.add_argument("--out", help="输出文件（默认 <项目>/全书-已生成.md）")
    a = ap.parse_args()

    project = Path(a.project).expanduser()
    files = _chapter_files(project)
    picked = {no: p for no, p in files.items() if a.start >= 0 and a.start <= no <= a.end}
    if not picked:
        print("没有可拼的章节")
        return 1

    parts = [f"# {project.name}\n"]
    total = 0
    for no, path in picked.items():
        title, body = _read_title(path, no)
        total += len(re.findall(r"[\u4e00-\u9fff]", body))
        parts.append(f"## {title}\n\n{body}\n")
    text = "\n\n---\n\n".join([parts[0]] + parts[1:])
    out = Path(a.out) if a.out else project / "全书-已生成.md"
    out.write_text(text, encoding="utf-8")
    print(f"{len(picked)} 章（{picked and min(picked)}–{max(picked)}），{total} 字 → {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())