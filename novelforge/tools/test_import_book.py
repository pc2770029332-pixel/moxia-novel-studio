#!/usr/bin/env python3
"""A8 中途接手（import_book）单测：切章、导入、restore+retry 闭环。"""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_spec = importlib.util.spec_from_file_location("import_book", Path(__file__).parent / "import_book.py")
ib = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ib)

PASS = 0


def ok(cond: bool, name: str) -> None:
    global PASS
    if not cond:
        raise AssertionError(name)
    PASS += 1
    print(f"  ✅ {name}")


def main() -> None:
    from src.creation.engine import NovelWorkflow
    from src.config import DEFAULT_SETTINGS

    print("== A8 中途接手 ==")
    tmp = Path(tempfile.mkdtemp())

    # 1) txt 整本切章
    txt = tmp / "book.txt"
    txt.write_text(
        "第1章 夜路\n他听见身后的脚步声停了。\n\n第2章 井\n井口盖着的木板被人挪开过。\n\n"
        "第10章 回声\n回声比声音先到。\n\n第11章 名单\n名单上第一个名字是空的。\n",
        encoding="utf-8")
    rows = ib.collect_from_txt(txt)
    ok([no for no, _ in rows] == [1, 2, 10, 11], f"txt 按第N章切 4 章（实际 {[no for no,_ in rows]}）")
    ok("木板被人挪开过" in rows[1][1], "第 2 章正文完整")

    # 2) 分章目录：数字序不乱（第10章 必须排在 第2章 之后）
    d = tmp / "chapters"
    d.mkdir()
    (d / "第2章.md").write_text("二", encoding="utf-8")
    (d / "第10章.md").write_text("十", encoding="utf-8")
    (d / "readme.txt").write_text("跳过", encoding="utf-8")
    (d / "无编号.md").write_text("跳过", encoding="utf-8")
    drows = ib.collect_from_dir(d)
    ok([no for no, _ in drows] == [2, 10], f"目录数字序（实际 {[no for no,_ in drows]}）")

    # 3) 目录结构 + state/project 落盘（不调 LLM）
    out_dir = tmp / "作品"
    out_dir.mkdir()
    (out_dir / "chapters").mkdir()
    (out_dir / "memory").mkdir()
    (out_dir / "receipts").mkdir()
    inp = ib.NovelInput.from_dict({"title": "测试书", "genre": "都市", "total_words": 120000,
                                   "words_per_chapter": 2200, "chapters": 2})
    (out_dir / "project.json").write_text(json.dumps(ib.asdict(inp), ensure_ascii=False), encoding="utf-8")
    for no, body in rows:
        (out_dir / "chapters" / f"{no:03d}-polished.md").write_text(body, encoding="utf-8")
    last = max(no for no, _ in rows)
    state = {"id": "测试", "status": "error", "error_message": "x", "current_step": "outline",
             "current_chapter": last, "current_volume": 1, "batch_end": last,
             "created_at": ib._now(), "finished_at": "",
             "input": ib.asdict(inp),
             "steps": {k: {"key": k, "status": "done"} for k in ("background", "writer", "polisher", "continuity")}}
    (out_dir / "state.json").write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")

    wf = NovelWorkflow.restore(out_dir, DEFAULT_SETTINGS)
    ok(wf.status == "error" and wf.current_chapter == 11, f"restore 后 current_chapter=11（实际 {wf.current_chapter}）")
    ok(sum(1 for e in wf._chapter_index.values() if e["polished"]) == 4, "章索引 4 章全部 polished")
    ok(wf.input.chapters == 55, f"目标章数=ceil(120000/2200)=55（实际 {wf.input.chapters}），导入作为开头继续写")

    # 4) retry 闭环：outline 置 pending 后 prepare_retry 合法
    wf.steps["outline"].status = "pending"
    wf.prepare_retry()
    ok(wf.status == "pending" and wf.steps["outline"].status == "pending", "prepare_retry 闭环")

    # 5) 「1.标题」这种编号章节也要能切。
    #    2026-12-06 加：《我加载了恋爱游戏》358 章全是这格式，老正则一个都不认，
    #    整本被当成 6000 字滑窗，章节边界全丢。
    from src.distill.engine import _split_chapters

    numbered = "\n".join(f"{i}.第{i}个标题\n正文内容{i}" for i in range(1, 9))
    got = _split_chapters(numbered)
    ok(len(got) == 8, f"编号章节「1.标题」能切（实际 {len(got)} 章）")
    ok(got[0][0].startswith("1."), "编号章节保留章号标题")

    # 正文里随手写的编号不能被当章节（编号不递增 → 走滑窗）
    noisy = "\n".join(f"{i}.随便一行" for i in (3, 1, 7)) + "\n" + "正文" * 4000
    ok(len(_split_chapters(noisy)) != 3, "编号不递增时不误判成章节")

    print(f"\n结果：{PASS}/{PASS} 项通过")


if __name__ == "__main__":
    main()
