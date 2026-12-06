#!/usr/bin/env python3
"""黄金三章专项体检（A2）。

网文平台的留存逻辑都压在前三章：第 1 章立人设与冲突、第 2 章出金手指/
核心异常、第 3 章末必须出第一个小高潮或爽点。本脚本用确定性指标量化
这三章（story-long-analyze 的 Stage1 口径，落到 NovelForge 的文件结构上）：

检查项（全部只依赖文本统计，不调模型、零成本）：
  1. 章长：每章字数是否达到平台/作品口径的下限（默认 2000）；
  2. 开局留存窗口：第 1 章前 500 字内是否出现冲突信号（冲突词表），
     以及是否堆「梦境/回忆开场」这类劝退开场；
  3. 章末钩子：每章末 120 字是否有钩子信号（复用 skill_router 的软钩判定）；
  4. 主角出场：第 1 章是否点名主角（cards.json 第一张 character 卡的名字）；
  5. 信息密度：每章对话占比、平均句长是否在健康区间；
  6. 升格检查：第 2/3 章相比第 1 章是否有新事件（时间线去重后的新条目）。

用法：
  python tools/golden3.py --project data/小说创作/某书
  python tools/golden3.py --project ... --json   # 机器可读
  python tools/golden3.py --file ch1.md ch2.md ch3.md
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.skill_router import classify_tail, lint  # noqa: E402

# 冲突/悬念信号词：出现在第 1 章前 500 字 = 开局有戏。
CONFLICT_WORDS = (
    "死", "杀", "血", "危机", "危险", "突然", "竟然", "居然", "不可能",
    "出事", "失踪", "消失", "尸体", "警", "追", "逃", "吵", "砸", "撞",
    "质问", "对峙", "抵赖", "威胁", "逼", "怀疑", "秘密", "真相", "异样",
    "异常", "不对劲", "变化", "醒来", "穿越", "重生", "退婚", "背叛",
)
# 劝退开场：前 200 字全是这类内容 = 起手就掉留存。
BAD_OPENINGS = ("梦", "梦境", "回忆起", "回想起", "小时候", "多年以后", "话说天下大势")
# 升格判定：第 2/3 章里出现这些「进展」词 = 剧情在推进而不是原地转圈。
PROGRESS_WORDS = (
    "第一次", "终于", "发现", "揭开", "获得", "觉醒", "金手指", "系统",
    "升级", "突破", "掌握", "学会", "决定", "发誓", "立誓", "踏上", "开始",
)
HOOK_WINDOW = 120          # 章末钩子检查窗（字）
COLD_OPEN_WINDOW = 500     # 第 1 章留存窗口（字）
MIN_WORDS_DEFAULT = 2000   # 每章下限（可被 --min-words 覆盖）

HEADING_RE = re.compile(r"^#{1,3}\s*第\s*(\d+)\s*章", re.M)


def _chars(s: str) -> int:
    """只数汉字与英数，剔除空白和标点（与 skill_router 的口径一致）。"""
    return len(re.sub(r"[^\w\u4e00-\u9fff]", "", s or ""))


def _read_project(project: Path) -> dict[int, str]:
    """读作品前三章：polished 优先，缺了退 draft。"""
    out: dict[int, str] = {}
    for no in (1, 2, 3):
        for suffix in ("-polished.md", "-draft.md"):
            p = project / "chapters" / f"{no:03d}{suffix}"
            if p.is_file():
                out[no] = p.read_text(encoding="utf-8")
                break
    return out


def _read_files(paths: list[str]) -> dict[int, str]:
    out: dict[int, str] = {}
    for i, p in enumerate(paths, 1):
        out[i] = Path(p).read_text(encoding="utf-8")
    return out


def _main_character(project: Path) -> str:
    """从 cards.json 取第一张人物卡的名字当主角；没有就空。"""
    cards = project / "bible" / "cards.json"
    if cards.is_file():
        try:
            data = json.loads(cards.read_text(encoding="utf-8"))
            items = data.get("cards") if isinstance(data, dict) else data
            for c in items or []:
                if isinstance(c, dict) and c.get("kind") == "character":
                    return str(c.get("title") or "")
        except Exception:
            pass
    return ""


def check_chapter(no: int, text: str, min_words: int) -> dict:
    """单章体检。所有判定都给「证据」——截出原文片段，让人能核对。"""
    body = text
    n = _chars(body)
    m = lint(body)
    hooks = classify_tail(body)
    issues: list[str] = []
    evidence: list[str] = []

    # 1) 章长
    if n < min_words:
        issues.append(f"字数不足：{n} 字 < 下限 {min_words}")

    # 2) 开局留存（只对第 1 章生效）
    head = body[:COLD_OPEN_WINDOW]
    if no == 1:
        has_conflict = [w for w in CONFLICT_WORDS if w in head]
        if not has_conflict:
            issues.append(f"前 {COLD_OPEN_WINDOW} 字没有冲突信号——开局留存窗口是空的")
        else:
            evidence.append(f"开局冲突信号：{', '.join(has_conflict[:5])}")
        early = body[:200]
        bad = [w for w in BAD_OPENINGS if w in early]
        if bad:
            issues.append(f"开头 200 字落在劝退开场（{', '.join(bad[:3])}）——梦/回忆开场先砍")

    # 3) 章末钩子
    if hooks["kind"] == "soft":
        issues.append("章末是软钩：" + "；".join(hooks["reasons"][:2]))
    elif hooks["shape"] in ("未定形",):
        issues.append("章末形状未定形：结尾既不是台词、问句，也不是短促的动作/物件")
    else:
        evidence.append(f"章末钩子：{hooks['shape']}「{hooks['tail'][:40]}」")

    # 4) 信息密度
    if m["avg_sentence_len"] > 34:
        issues.append(f"平均句长 {m['avg_sentence_len']:.0f} 字——前三章句子应该更短促")
    if m["dialogue_ratio"] < 0.08:
        issues.append(f"对话占比 {m['dialogue_ratio']:.0%}——开局全是叙述，人物是哑的")

    return {
        "chapter": no,
        "chars": n,
        "hook_kind": hooks["kind"],
        "hook_shape": hooks["shape"],
        "tail": hooks["tail"][:60],
        "issues": issues,
        "evidence": evidence,
        "metrics": {k: round(v, 3) if isinstance(v, float) else v
                    for k, v in m.items() if isinstance(v, (int, float)) and k != "chars"},
    }


def check_progress(chapters: dict[int, str]) -> list[str]:
    """升格检查：第 2/3 章必须有剧情推进信号，第 3 章末要有小高潮迹象。"""
    notes: list[str] = []
    for no in (2, 3):
        t = chapters.get(no)
        if not t:
            continue
        hits = [w for w in PROGRESS_WORDS if w in t]
        if not hits:
            notes.append(f"第 {no} 章没有推进信号（第一次/终于/发现/获得/突破……）——疑似在原地补设定")
    t3 = chapters.get(3)
    if t3:
        tail = t3[-HOOK_WINDOW:]
        climax = [w for w in ("爆发", "动手", "摊牌", "揭穿", "面对面", "正主", "血", "死") if w in tail]
        if not climax and classify_tail(t3)["kind"] == "hard":
            notes.append("第 3 章末没有明确小高潮词（爆发/动手/摊牌/揭穿……）——前三章最后一个留存点偏弱")
    return notes


def run_golden3(project: Path | None, files: list[str], min_words: int,
                main_character_hint: str = "") -> dict:
    chapters = _read_project(project) if project else _read_files(files)
    if not chapters:
        return {"ok": False, "error": "没找到前三章（chapters/001–003 或 --file 指定的文件）"}
    rows = [check_chapter(no, t, min_words) for no, t in sorted(chapters.items())]
    progress = check_progress(chapters)
    protagonist = main_character_hint or (_main_character(project) if project else "")
    if protagonist and chapters.get(1) and protagonist not in chapters[1][:2000]:
        for r in rows:
            if r["chapter"] == 1:
                r["issues"].append(f"第 1 章前 2000 字没有点名主角「{protagonist}」（卡片第一张人物卡）")
    all_issues = [i for r in rows for i in r["issues"]] + progress
    return {
        "ok": True,
        "project": str(project) if project else "",
        "protagonist": protagonist,
        "min_words": min_words,
        "chapters": rows,
        "progress_notes": progress,
        "verdict": "过关" if not all_issues else f"{len(all_issues)} 项待改",
        "issues_total": len(all_issues),
    }


def _report(d: dict) -> str:
    if not d.get("ok"):
        return f"❌ {d.get('error')}"
    lines = ["== 黄金三章体检 ==", f"主角识别：{d['protagonist'] or '（未识别，cards.json 没有人物卡）'}",
             f"字数下限：每章 {d['min_words']} 字", ""]
    for r in d["chapters"]:
        lines.append(f"—— 第 {r['chapter']} 章（{r['chars']} 字 · 章末 {r['hook_shape']}）——")
        for e in r["evidence"]:
            lines.append(f"  ✓ {e}")
        for i in r["issues"]:
            lines.append(f"  ⚠ {i}")
    if d["progress_notes"]:
        lines.append("")
        lines.append("—— 推进检查 ——")
        for n in d["progress_notes"]:
            lines.append(f"  ⚠ {n}")
    lines += ["", f"结论：{d['verdict']}"]
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser(description="黄金三章专项体检")
    ap.add_argument("--project", help="作品目录（data/小说创作/<名>）")
    ap.add_argument("--file", nargs="+", help="直接指定三个章节文件（按顺序当作第 1/2/3 章）")
    ap.add_argument("--min-words", type=int, default=MIN_WORDS_DEFAULT)
    ap.add_argument("--json", action="store_true", help="输出机器可读 JSON")
    ap.add_argument("--main-character", default="", help="主角名（不给就从 cards.json 识别）")
    args = ap.parse_args()
    if not args.project and not args.file:
        ap.error("需要 --project 或 --file")
    d = run_golden3(Path(args.project) if args.project else None,
                    args.file or [], args.min_words, args.main_character)
    if args.json:
        print(json.dumps(d, ensure_ascii=False, indent=1))
    else:
        print(_report(d))
    sys.exit(0 if d.get("ok") and d.get("issues_total", 0) == 0 else 1)


if __name__ == "__main__":
    main()
