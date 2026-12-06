"""成稿文风体检：把 skill_router 的指标跑成一张表，并支持两组对账。

为什么要有这个工具
------------------
引擎在每章润色后会把指标写进 ``receipts/NNN-lint.json``，但那是散文件；判断
「加了纪律层以后到底好没好」需要把全书横着看，还得有两组对照。这个脚本就是那张表。

用法：
    # 单本：逐章
    python tools/skill_lint.py --project data/小说创作/某书
    # 只统计全部章节的均值 + 问题汇总
    python tools/skill_lint.py --project data/小说创作/某书 --brief
    # 两组对照（A = 没挂 skill 的旧稿，B = 挂了的）
    python tools/skill_lint.py --compare data/小说创作/旧稿 data/小说创作/新稿
    # 体检任意文本
    python tools/skill_lint.py --file draft.md

只读不写：报告默认打到 stdout，加 ``--out`` 才落盘，避免翻旧稿时手滑改文件。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src import skill_router as skills  # noqa: E402


def _chapters(project: Path) -> list[tuple[int, Path]]:
    """按章号取正文：润色稿优先，没有就退回草稿。"""
    got: dict[int, Path] = {}
    for sub, tag in (("chapters", "polished"), ("chapters", "draft")):
        folder = project / sub
        if not folder.is_dir():
            continue
        for f in sorted(folder.glob(f"*-{tag}.md")):
            try:
                no = int(f.name.split("-")[0])
            except ValueError:
                continue
            got.setdefault(no, f)     # 先到先得：glob 先扫 polished
    return sorted(got.items())


def _rows(pairs: list[tuple[int, Path]]) -> list[dict[str, Any]]:
    rows = []
    for no, f in pairs:
        text = f.read_text(encoding="utf-8")
        m = skills.lint(text)
        m["chapter"] = no
        m["issues"] = skills.gate(m)
        rows.append(m)
    return rows


def _agg(rows: list[dict[str, Any]]) -> dict[str, float]:
    """章节均值（按章平均，不按字数加权：长短章同等重要，否则一部长章能盖掉全书）。"""
    keys = ("avg_sentence_len", "short_sentence_ratio", "dialogue_ratio",
            "banned_per_1k", "four_char_per_1k", "ellipsis_per_1k")
    if not rows:
        return {k: 0.0 for k in keys}
    out = {k: round(sum(float(r.get(k) or 0) for r in rows) / len(rows), 2) for k in keys}
    out["chapters"] = len(rows)
    out["chars"] = sum(int(r.get("chars") or 0) for r in rows)
    out["issues"] = sum(1 for r in rows if r.get("issues"))
    out["tail_summary"] = sum(1 for r in rows if r.get("tail_is_summary"))
    # 软钩章数：软钩率是「读者会不会想翻下一章」最直接的一个数，必须进均值区
    out["soft_hook"] = sum(1 for r in rows if r.get("hook_kind") == "soft")
    return out


def _hook_shapes(rows: list[dict[str, Any]]) -> list[tuple[str, int]]:
    """全书章末形状分布（按出现次数降序）。"""
    total: dict[str, int] = {}
    for r in rows:
        k = r.get("hook_shape") or "?"
        total[k] = total.get(k, 0) + 1
    return sorted(total.items(), key=lambda kv: -kv[1])


def _hook_runs(rows: list[dict[str, Any]], limit: int = 2) -> list[tuple[str, int, int, int]]:
    """找「同一种章末形状连续 N 章」的段落，返回 (shape, 起章, 止章, 长度)。

    单看每章都合格，连着三章都用台词收尾，读者照样会腻——这一条只能横着看才看得见。
    软钩不参与：软钩已经逐章判过了，混进来会把轮换报告变成噪声。
    """
    runs: list[tuple[str, int, int, int]] = []
    i = 0
    while i < len(rows):
        shape = rows[i].get("hook_shape") or "?"
        if rows[i].get("hook_kind") == "soft":
            i += 1
            continue
        j = i
        while (j + 1 < len(rows) and rows[j + 1].get("hook_kind") != "soft"
               and (rows[j + 1].get("hook_shape") or "?") == shape):
            j += 1
        if j - i + 1 >= limit:
            runs.append((shape, rows[i]["chapter"], rows[j]["chapter"], j - i + 1))
        i = j + 1
    return runs


def _fmt(v: Any) -> str:
    if isinstance(v, float):
        return f"{v:.2f}".rstrip("0").rstrip(".")
    return str(v)


def _table(rows: list[dict[str, Any]]) -> str:
    head = "| 章 | 字数 | 平均句长 | 短句% | 对话% | AI腔/千字 | 四字/千字 | 章末钩子 | 问题 |"
    sep = "|---:|---:|---:|---:|---:|---:|---:|---|---|"
    lines = [head, sep]
    for r in rows:
        hook = "软钩" if r.get("hook_kind") == "soft" else (r.get("hook_shape") or "?")
        lines.append(
            f"| {r['chapter']} | {r['chars']} | {_fmt(r['avg_sentence_len'])} | "
            f"{round(float(r['short_sentence_ratio']) * 100)}% | "
            f"{round(float(r['dialogue_ratio']) * 100)}% | "
            f"{_fmt(r['banned_per_1k'])} | {_fmt(r['four_char_per_1k'])} | "
            f"{hook} | {len(r['issues'])} |"
        )
    return "\n".join(lines)


def _top_banned(rows: list[dict[str, Any]]) -> list[tuple[str, int]]:
    total: dict[str, int] = {}
    for r in rows:
        for k, v in (r.get("banned_hits") or {}).items():
            total[k] = total.get(k, 0) + int(v)
    return sorted(total.items(), key=lambda kv: -kv[1])[:6]


def report(pairs: list[tuple[int, Path]], brief: bool = False) -> str:
    rows = _rows(pairs)
    agg = _agg(rows)
    out = ["# 文风体检报告", ""]
    out.append(f"章节 {agg['chapters']} 章 / 共 {agg['chars']} 字；过检 {agg['chapters'] - agg['issues']} 章，"
               f"有提示 {agg['issues']} 章。")
    out.append("")
    if not brief:
        out.append(_table(rows))
        out.append("")
    out.append("## 均值")
    out.append(f"- 平均句长 {_fmt(agg['avg_sentence_len'])} 字（上限 {skills.AVG_LEN_MAX}）")
    out.append(f"- 短句占比 {round(agg['short_sentence_ratio'] * 100)}%（下限 {round(skills.SHORT_RATIO_MIN * 100)}%）")
    out.append(f"- 对话占比 {round(agg['dialogue_ratio'] * 100)}%（下限 {round(skills.DIALOGUE_RATIO_MIN * 100)}%）")
    out.append(f"- AI 腔密度 {_fmt(agg['banned_per_1k'])}/千字（上限 {skills.BANNED_PER_1K_MAX}）")
    out.append(f"- 章末总结句 {agg['tail_summary']} 章（应为 0）")
    out.append(f"- 章末软钩 {agg['soft_hook']} 章（应为 0；软钩＝总结/顿悟/心理独白/旁白感慨收尾）")
    top = _top_banned(rows)
    if top:
        out.append("- 高频 AI 腔：" + "、".join(f"{k}×{v}" for k, v in top))
    shapes = _hook_shapes(rows)
    if shapes:
        out.append("- 章末形状分布：" + "、".join(f"{k}×{v}" for k, v in shapes))
    runs = _hook_runs(rows, limit=2)
    if runs:
        out.append("")
        out.append("## 钩子形状轮换（同一种收尾连用）")
        for shape, a, b, n in runs:
            tail = "" if n < 3 else "　← 连用过长，至少换一类"
            span = f"第 {a} 章" if a == b else f"第 {a}–{b} 章"
            out.append(f"- {span} 连续 {n} 章都是「{shape}」{tail}")
    # 软钩单独列全：软钩是硬伤，不该被「问题清单前 12 章」截断掉
    soft = [r for r in rows if r.get("hook_kind") == "soft"]
    if soft:
        out.append("")
        out.append(f"## 软钩清单（共 {len(soft)} 章）")
        for r in soft[:30]:
            reasons = "、".join(r.get("hook_reasons") or [])
            out.append(f"- 第 {r['chapter']} 章：{reasons}　原文结尾「{str(r.get('tail') or '')[:40]}」")
        if len(soft) > 30:
            out.append(f"- …另有 {len(soft) - 30} 章")
    bad = [r for r in rows if r.get("issues")]
    if bad:
        out.append("")
        out.append("## 问题清单（前 12 章）")
        for r in bad[:12]:
            out.append(f"- 第 {r['chapter']} 章：" + "；".join(r["issues"]))
    return "\n".join(out)


def compare(a_dir: Path, b_dir: Path) -> str:
    a, b = _agg(_rows(_chapters(a_dir))), _agg(_rows(_chapters(b_dir)))
    lo = {"avg_sentence_len": "越低越好", "short_sentence_ratio": "越高越好",
          "dialogue_ratio": "越高越好", "banned_per_1k": "越低越好",
          "four_char_per_1k": "越低越好", "ellipsis_per_1k": "越低越好"}
    lines = ["# 两组对照", "", "| 指标 | A | B | 差值 | 方向 | 判定 |", "|---|---:|---:|---:|---|---|"]
    for k, hint in lo.items():
        av, bv = float(a.get(k) or 0), float(b.get(k) or 0)
        d = round(bv - av, 2)
        better = (d < 0) if "越低" in hint else (d > 0)
        verdict = "持平" if abs(d) < 1e-9 else ("B 更好" if better else "B 更差")
        lines.append(f"| {k} | {_fmt(av)} | {_fmt(bv)} | {d:+} | {hint} | {verdict} |")
    for k in ("chapters", "chars", "issues", "tail_summary", "soft_hook"):
        lines.append(f"| {k} | {a.get(k, 0)} | {b.get(k, 0)} | {b.get(k, 0) - a.get(k, 0):+} | — | — |")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="成稿文风体检 / 两组对照")
    ap.add_argument("--project", help="作品目录（含 chapters/）")
    ap.add_argument("--compare", nargs=2, metavar=("A_DIR", "B_DIR"), help="两组作品目录对照")
    ap.add_argument("--file", help="只体检一个文本文件")
    ap.add_argument("--brief", action="store_true", help="不列逐章表，只给均值与问题")
    ap.add_argument("--out", help="把报告写到指定文件")
    ap.add_argument("--json", action="store_true", help="输出原始指标 JSON")
    args = ap.parse_args()

    if args.compare:
        text = compare(Path(args.compare[0]), Path(args.compare[1]))
    elif args.file:
        m = skills.lint(Path(args.file).read_text(encoding="utf-8"))
        m["issues"] = skills.gate(m)
        text = json.dumps(m, ensure_ascii=False, indent=2) if args.json else (
            f"字数 {m['chars']}；平均句长 {m['avg_sentence_len']}；短句 {m['short_sentence_ratio']}；"
            f"对话 {m['dialogue_ratio']}；AI 腔 {m['banned_per_1k']}/千字；"
            f"章末钩子 {m['hook_kind']}/{m['hook_shape']}；问题："
            + ("；".join(m["issues"]) or "无"))
    elif args.project:
        pairs = _chapters(Path(args.project))
        if not pairs:
            print(f"{args.project} 下没有 chapters/*-polished.md 或 *-draft.md")
            return 2
        if args.json:
            text = json.dumps(_rows(pairs), ensure_ascii=False, indent=2)
        else:
            text = report(pairs, brief=args.brief)
    else:
        ap.print_help()
        return 2

    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
        print(f"已写入 {args.out}")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())