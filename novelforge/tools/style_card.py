"""从作者原文蒸馏一张「风格卡」（style-card.md），给主笔当笔法硬约束。

为什么用统计而不是让模型"总结文风"
----------------------------------
模型总结出来的多半是"文笔细腻、节奏紧凑"这类形容词——它没法约束任何一句具体的话。
这里只算能算准的东西：句长分布、对话占比、标点习惯、四字块密度、高频词。
数字是硬的，模型照着写的时候有靶子；形容词没有靶子。

用法：
    python tools/style_card.py --samples 样本1.txt 样本2.txt --out style-card.md
    python tools/style_card.py --samples samples/ --name 某某

输出：可直接放进作品目录根的 ``style-card.md``（引擎会自动读它注入主笔 / 润色）。
"""
from __future__ import annotations

import argparse
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src import skill_router as skills  # noqa: E402

_CJK = re.compile(r"[\u4e00-\u9fa5]")
_SENT = re.compile(r"[^。！？…\n]+[。！？…]*")
_DLG = re.compile(r"[“\"]([^”\"]{1,400})[”\"]")
_PUNCT = ("，", "。", "！", "？", "…", "—", "：", "；")

# 只用来过滤没信息量的二元组，不追求完整分词。
# 虚字表按单字过滤，比维护二元组黑名单更省事：「了一」「的是」这类噪音自动消失。
_STOP = set("""
他她它的了着是在不我你你们我们他们她们这那哪啥个一什么怎么这样那样因为所以但是可是而且并且
就都也还很更最又再才已经可以没有不是一样时候自己知道觉得看着说道问道起来出来过来把被给让对从到与
""".split())
_FUNC = set("的了着是在和也就都很把被给让对从到与及而并但却还又再只更我你他她它不没这那哪啥")


def _read_samples(paths: list[str]) -> tuple[str, list[str]]:
    names: list[str] = []
    chunks: list[str] = []
    for raw in paths:
        p = Path(raw)
        files = sorted(p.glob("*.txt")) + sorted(p.glob("*.md")) if p.is_dir() else [p]
        for f in files:
            try:
                t = f.read_text(encoding="utf-8")
            except Exception:
                continue
            if t.strip():
                chunks.append(t)
                names.append(f.name)
    return "\n\n".join(chunks), names


def _stats(text: str) -> dict[str, Any]:
    sents = [s.strip() for s in _SENT.findall(text) if _CJK.search(s)]
    lens = [len(_CJK.findall(s)) for s in sents]
    n = sum(lens)
    dlg = sum(len(_CJK.findall(m.group(1))) for m in _DLG.finditer(text))
    punct = {ch: text.count(ch) for ch in _PUNCT}

    bigrams: dict[str, int] = {}
    for run in re.findall(r"[\u4e00-\u9fa5]{2,}", text):
        for i in range(len(run) - 1):
            bg = run[i:i + 2]
            # 含虚字的二元组一律丢：「了一」「作人」这类不是词，列出来只会误导
            if bg in _STOP or bg[0] in _FUNC or bg[1] in _FUNC:
                continue
            bigrams[bg] = bigrams.get(bg, 0) + 1
    top = sorted(bigrams.items(), key=lambda kv: -kv[1])[:18]

    paras = [p for p in re.split(r"\n\s*\n", text) if p.strip()]
    return {
        "chars": n,
        "sentences": len(sents),
        "avg_len": round(n / len(sents), 1) if sents else 0,
        "short_ratio": round(sum(1 for x in lens if x <= 8) / len(lens), 3) if lens else 0,
        "long_ratio": round(sum(1 for x in lens if x >= 40) / len(lens), 3) if lens else 0,
        "dialogue_ratio": round(dlg / n, 3) if n else 0,
        "four_char_per_1k": round(len(re.findall(r"(?<![\u4e00-\u9fa5])[\u4e00-\u9fa5]{4}(?![\u4e00-\u9fa5])", text)) / n * 1000, 2) if n else 0,
        "punct_per_1k": {k: round(v / n * 1000, 1) if n else 0 for k, v in punct.items()},
        "paras": len(paras),
        "avg_para_len": round(n / len(paras), 1) if paras else 0,
        "top_bigrams": top,
        "lens": lens,
        "sents": sents,
    }


def _exemplars(st: dict[str, Any]) -> list[str]:
    """三类示例句：最短、最长、一句典型对话。给模型看句式，比给规则管用。"""
    lens, sents = st["lens"], st["sents"]
    out: list[str] = []
    def usable(s: str, x: int, lo: int, hi: int) -> bool:
        """示例句要能独立读：不能是半个引号里的残句，也不能是纯标点。"""
        t = s.strip()
        if not (lo <= x <= hi) or len(t) < 6:
            return False
        if t.count("“") != t.count("”") or t.count("\"") % 2:
            return False
        return bool(_CJK.search(t))

    if sents:
        short = min(((x, s) for x, s in zip(lens, sents) if usable(s, x, 4, 12)), default=None, key=lambda t: t[0])
        long_ = max(((x, s) for x, s in zip(lens, sents) if usable(s, x, 20, 60)), default=None, key=lambda t: t[0])
        if short:
            out.append(f"- 短句示例：{short[1].strip()}")
        if long_:
            out.append(f"- 长句示例：{long_[1].strip()}")
    return out


def build_card(name: str, st: dict[str, Any], files: list[str]) -> str:
    total = st["chars"]
    lines = [
        f"# 风格卡 · {name}",
        "",
        f"> 由 `tools/style_card.py` 生成于 {datetime.now():%Y-%m-%d %H:%M}；"
        f"样本 {len(files)} 篇 / {total} 字。数字为实测值，改书必须重新生成。",
        "",
        "【本书风格卡】",
        f"1. 句法：平均句长 {st['avg_len']} 字；短句（≤8 字）占 {round(st['short_ratio'] * 100)}%，"
        f"长句（≥40 字）占 {round(st['long_ratio'] * 100)}%；每 200 字至少 1 句 ≤8 字。",
        f"2. 对话：占正文 {round(st['dialogue_ratio'] * 100)}%；说话人标签只用「说/道/问」，情绪用动作写。",
        f"3. 段落：平均段长 {st['avg_para_len']} 字（样本 {st['paras']} 段）；不写超过 200 字的整块叙述。",
        # 阈值跟着样本走：不同作者的四字密度差三倍，写死一个绝对值只会误伤
        f"4. 四字块密度 {st['four_char_per_1k']}/千字——超过 "
        f"{round(st['four_char_per_1k'] * 1.5, 1)} 个/千字就压成语（与样本同量级即可）。",
        f"5. 词汇禁区：待作者填（从样本里挑 10 个作者从不使用、而 AI 爱用的词）。",
        f"6. 标点习惯："
        + "，".join(f"{k} {v}/千字" for k, v in st["punct_per_1k"].items() if v),
        "7. 收尾习惯：以动作或台词收尾，不用感慨收尾。",
        "",
        "## 高频二元组（可当作者的口头词，也可当禁用词的对照）",
        "、".join(f"{w}×{c}" for w, c in st["top_bigrams"]) or "（样本太短，未统计）",
        "",
        "## 示例句（模型照这个句式写）",
        *(_exemplars(st) or ["（样本太短，抽不出示例）"]),
        "",
        "## 用法",
        "把本文件放到作品目录根（与 project.json 同级），引擎在写正文与润色时会自动注入。",
    ]
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="从作者原文蒸馏风格卡")
    ap.add_argument("--samples", nargs="+", required=True, help="样本文件或目录（目录取 *.txt / *.md）")
    ap.add_argument("--out", default="style-card.md", help="输出路径，默认当前目录 style-card.md")
    ap.add_argument("--name", default="本书", help="书名 / 作者名，写进卡头")
    args = ap.parse_args()

    text, files = _read_samples(args.samples)
    st = _stats(text)
    if st["chars"] < 800:
        print(f"样本只有 {st['chars']} 字，指标不稳（建议 ≥3000 字）")
    card = build_card(args.name, st, files)
    Path(args.out).write_text(card, encoding="utf-8")
    print(f"已生成 {args.out}（{st['chars']} 字样本，平均句长 {st['avg_len']}）")
    print("\n体检口径自检：")
    m = skills.lint(text)
    print(f"  平均句长 {m['avg_sentence_len']}；短句 {m['short_sentence_ratio']}；"
          f"对话 {m['dialogue_ratio']}；AI 腔 {m['banned_per_1k']}/千字")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())