"""文风量化统计：把「文风」从形容词变成可核对的数字。

为什么要有这一层
----------------
纯 LLM 分析文风有个致命问题：它凭印象说话。你说「这个作者爱用短句」，
模型只能回你「确实爱用短句」，你没法验证，也没法拿去约束生成。

所以先跑一遍纯 Python 统计（0 token、0 等待），把句长分布、对白占比、
标点画像、高频片段全部算出来，再把这些数字连同代表性采样一起交给模型。
模型看到「句长中位数 18」就不会说「长短句结合、张弛有度」这种废话。

本文件的统计口径移植自 ghoustghoust/style-still.skill（MIT）的
``scripts/extract_excerpt.py``，做了三处改动：
    1. 输入改成内存里的字符串（蒸馏任务本来就把整本书读进来了，不必再过一遍磁盘）；
    2. 增加「章节数 / 平均章字数」；
    3. 增加 :func:`build_style_brief`——把数字翻译成给主笔的硬约束。
       原脚本只出统计，不出约束；没有约束，数字就只是给人看的报表。

口径说明（别小看，改了要同步改提示词）
--------------------------------------
- 句子：按 ``。！？；…`` 切，短于 2 字的碎片丢弃（防止「……」「——」单独成句）。
- 段落：按换行切，短于 5 字的丢弃（目录行、空行残留）。
- 对白：``「」『』""`` 成对包裹的内容长度 ÷ 总字数。**这个口径偏保守**：
  没有引号的自由间接引语不算进去，所以「对白占比 27%」不等于「27% 的篇幅是对话」。
- 高频片段：中文 n-gram，不做分词（零依赖）。四字片段通常命中成语/固定搭配，
  双字片段会混进「他的」「一个」这类虚词，所以带一个精简停用表过滤。
"""
from __future__ import annotations

import re
from collections import Counter

# 纯语法虚词：只滤这些，不滤「突然 / 仿佛 / 似乎 / 忽然」——
# 那几个恰恰是 AI 腔的高发词，必须留在统计里让人看见。
_STOP2 = frozenset("""
的 了 是 在 我 你 他 她 它 们 这 那 就 也 都 很 不 和 与 着 过 把 被 给 让
从 到 上 下 里 外 中 个 之 其 为 以 于 而 且 或 但 又 再 才 只 还 已 将 会 能
要 可 没 有 一 二 三 你 我 他 她 它 谁 哪 什 么 怎 样 些 位 张 只 条 件 次 遍
""".split())

_SENT_END = "。．！？；…!?;"

# 引号配对表。注意「」『』“” 在正文里经常不成对（漏一个、或者被下载器替换成 &l/&r），
# 用非贪婪正则去抓会一路吃到几十万字后面，算出「对白占比 109%」这种数还照样返回。
# 所以对白一律走 :func:`dialogue_chars` 的逐字符配对，并且只在段落内配对。
_OPEN = "「『“\""
_CLOSE = "」』”\""
_MATCH = {"「": "」", "『": "』", "“": "”", '"': '"'}
# 单段对白的长度上限：中文网文一个对话段落极少超过 600 字，
# 超过就说明引号配错位了，宁可丢掉这一段也不要把整本书算成对白。
_MAX_SPAN = 600


# ---------------------------------------------------------------- 基础切分

def clean_text(text: str) -> str:
    """统一换行、压掉连续空白。统计前必须过一遍，否则段长会被空行带偏。"""
    text = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[ \t\u3000]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def split_sentences(text: str) -> list[str]:
    """按中文句末标点切句，丢弃 2 字以下的碎片。"""
    parts = re.split(rf"(?<=[{_SENT_END}])", text or "")
    return [p.strip() for p in parts if len(p.strip()) >= 2]


def split_paragraphs(text: str, min_len: int = 5) -> list[str]:
    paras = re.split(r"\n\s*\n|\n", text or "")
    return [p.strip() for p in paras if len(p.strip()) >= min_len]


def _percentile(sorted_vals: list[int], p: float) -> float:
    """线性插值分位数。传进来的必须已经排好序（调用处统一 sort，避免重复排）。"""
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * p
    lo = int(k)
    if lo + 1 >= len(sorted_vals):
        return float(sorted_vals[lo])
    return sorted_vals[lo] + (sorted_vals[lo + 1] - sorted_vals[lo]) * (k - lo)


# ---------------------------------------------------------------- 统计

def dialogue_chars(text: str) -> int:
    """对白字数：只统计**最外层**引号包住的内容，且只在段落内配对。

    为什么不用 ``re.findall(r"「(.*?)」")``：
    实测一本 168 万字的书里有一个落单的 ``「``，非贪婪正则就把它和 118 万字之后
    的那个 ``」`` 配成一对，直接算出「对白占比 109.8%」。不报错、只出错数，
    比崩掉更危险。逐字符配对 + 段落内配对 + 单段长度上限，三个约束一起堵住。
    """
    total = 0
    for para in split_paragraphs(text, min_len=1):
        stack: list[int] = []          # 只存开引号的位置
        for i, ch in enumerate(para):
            if ch in _OPEN:
                stack.append(i)
            elif ch in _CLOSE and stack:
                start = stack.pop()
                opener = para[start]
                if _MATCH.get(opener) != ch:
                    stack.clear()      # 引号错配，这一段不参与统计
                    continue
                if not stack:          # 弹出后栈空 = 这一对是最外层，才计数
                    span = i - start - 1
                    if 0 < span <= _MAX_SPAN:
                        total += span
    return total


def compute_stats(text: str, chapters: list[tuple[str, str]] | None = None) -> dict:
    """算全套量化指标。chapters 传蒸馏引擎切好的 [(marker, body)]，用于章节维度。"""
    text = clean_text(text)
    paras = split_paragraphs(text)
    sents = split_sentences(text)
    sent_lens = sorted(len(s) for s in sents)
    para_lens = sorted(len(p) for p in paras)

    dlg = dialogue_chars(text)

    puncts = Counter(c for c in text if c in "。．，、！？；：…—「」『』“”‘’!?;:,.")

    n = len(text)
    stats: dict = {
        "总字数": n,
        "段落数": len(paras),
        "句子数": len(sents),
        "句长_均值": round(sum(sent_lens) / max(len(sent_lens), 1), 1),
        "句长_中位数": round(_percentile(sent_lens, 0.5), 1),
        "句长_P90": round(_percentile(sent_lens, 0.9), 1),
        "句长_P10": round(_percentile(sent_lens, 0.1), 1),
        "段长_均值": round(sum(para_lens) / max(len(para_lens), 1), 1),
        "段长_中位数": round(_percentile(para_lens, 0.5), 1),
        "对白占比%": round(100 * dlg / max(n, 1), 1),
        "短句占比%(<=10字)": round(100 * sum(1 for s in sent_lens if s <= 10) / max(len(sent_lens), 1), 1),
        "长句占比%(>=50字)": round(100 * sum(1 for s in sent_lens if s >= 50) / max(len(sent_lens), 1), 1),
        "每千字标点": {k: round(1000 * v / max(n, 1), 1) for k, v in puncts.most_common()},
    }
    if chapters:
        lens = [len(b) for _, b in chapters]
        stats["章节数"] = len(chapters)
        stats["平均章字数"] = round(sum(lens) / max(len(lens), 1))
        stats["最短章字数"] = min(lens) if lens else 0
        stats["最长章字数"] = max(lens) if lens else 0
    return stats


def top_phrases(text: str, size: int, limit: int, min_count: int) -> list[tuple[str, int]]:
    """中文 n-gram 频次（不做分词，零依赖）。

    四字片段（size=4）通常命中成语与固定搭配，噪声低，用来抓「作者的口头禅」。
    双字片段（size=2）噪声大，靠停用表过滤虚词。
    """
    runs = re.findall(r"[\u4e00-\u9fff]+", text or "")
    counter: Counter[str] = Counter()
    for run in runs:
        for i in range(len(run) - size + 1):
            gram = run[i:i + size]
            if size == 2 and (gram in _STOP2 or gram[0] in _STOP2 or gram[1] in _STOP2):
                continue
            counter[gram] += 1
    return [(g, c) for g, c in counter.most_common(limit * 4) if c >= min_count][:limit]


# ---------------------------------------------------------------- 采样

def sample_passages(text: str, n_samples: int = 8, chars: int = 1500) -> list[tuple[str, str]]:
    """开头 / 结尾 / 中部均匀采样，切在段落边界上。"""
    text = clean_text(text)
    total = len(text)
    if total <= chars * (n_samples + 1):
        return [("全文（较短）", text)]

    # 跳过目录/版权页这类前置垃圾：从第一个 ≥200 字的段落起算「开头」
    start = 0
    for m in re.finditer(r"\n\s*\n", text):
        if len(text[start:m.start()].strip()) >= 200:
            break
        start = m.end()
    else:
        start = 0

    picks: list[tuple[str, int]] = [("开头", start), ("结尾", max(0, total - chars))]
    mid_slots = max(n_samples - 2, 1)
    for i in range(mid_slots):
        pos = int(total * (i + 1) / (mid_slots + 1))
        picks.append((f"中部采样{i + 1}（约{100 * pos // total}%处）", pos))

    out: list[tuple[str, str]] = []
    for label, pos in picks:
        seg = text[pos:pos + chars]
        # 切点落在段落中间会看到半句话，往前对齐到下一个换行
        first_nl = seg.find("\n")
        if 0 < first_nl < 100:
            seg = seg[first_nl + 1:]
        out.append((label, seg.strip()))
    return out


def find_signature_passages(text: str, limit: int = 3) -> list[tuple[str, str]]:
    """挑「特征最强」的段落：对白密、感叹反问多、短句扎堆。

    这类段落最能体现作者的语感，比随机采样更有信息量。

    ★ 两个细节都是踩出来的：
      1. 段落下限用 6 字而不是 50 字。中文网文里大量对白段就十来个字
         （「你来了。」他笑。= 9 字），用 50 字下限会把最像人说话的部分整段筛掉，
         最后只剩下长叙述段——正好抓反。
      2. 打分按**密度**而不是绝对条数。绝对条数永远偏袒长段落，
         一段 800 字的平淡叙述能靠「句子多」压过一段 20 字的精彩对白。
    """
    paras = [p.strip() for p in re.split(r"\n\s*\n", clean_text(text)) if 6 <= len(p.strip()) <= 800]
    if not paras:
        return []

    def score(p: str) -> float:
        # 对白权重给到 5：语感几乎全在对话里，叙述段写得再花也只是「叙事」。
        # 分母用 max(len, 60)：短段落的密度不该被 10 个字除出一个天文数字，
        # 60 字以内统一按 60 字算，等价于「短段不因短而占便宜」。
        s = 5 * len(re.findall(r"[「『“]", p))
        s += 2 * len(re.findall(r"[！？!?]", p))
        s += len([x for x in split_sentences(p) if len(x) <= 12])
        return s / (max(len(p), 60) / 100.0)

    top = sorted(paras, key=score, reverse=True)[:limit]
    return [(f"高特征段落{i + 1}", p) for i, p in enumerate(top)]


# ---------------------------------------------------------------- 渲染

def render_stats_md(title: str, stats: dict, phrases4: list, phrases2: list) -> str:
    lines = [f"# 《{title}》· 量化统计", "", "| 指标 | 数值 |", "|---|---|"]
    for k, v in stats.items():
        if k == "每千字标点":
            continue
        lines.append(f"| {k} | {v} |")

    lines += ["", "## 标点画像（每千字出现次数）", ""]
    for k, v in (stats.get("每千字标点") or {}).items():
        lines.append(f"- `{k}`：{v}")

    if phrases4:
        lines += ["", "## 高频四字片段（通常=成语/固定搭配）", "",
                  "| 片段 | 次数 |", "|---|---|"]
        lines += [f"| {g} | {c} |" for g, c in phrases4]
    if phrases2:
        lines += ["", "## 高频双字词（已滤纯虚词，仅供参考）", "",
                  "｜".join(f"{g}({c})" for g, c in phrases2)]
    return "\n".join(lines) + "\n"


# 硬约束的容差带：(统计键, 中文名, 方向, 下界倍率, 上界倍率)。
# ★ 这是**唯一来源**：build_style_brief 用它写提示词，
#   creation/material.style_check 用它给初稿打分。
#   曾经两边各写一份，结果提示词要求「对白 ≥16.6%」而体检按 ≥14.2% 判合格，
#   润色环节自以为达标、实际没达标。改这里就够了，别在别处再抄一份。
STYLE_BANDS: tuple[tuple[str, str, str, float, float], ...] = (
    ("句长_中位数", "句长中位数", "range", 0.6, 1.4),
    # 长句是上界：AI 普遍 15%~25%，人写的网文通常 3%~8%，这是 AI 味最直接的指标
    ("长句占比%(>=50字)", "长句占比", "max", 0.5, 1.8),
    ("短句占比%(<=10字)", "短句占比", "range", 0.6, 1.4),
    # 对白是下界：AI 普遍 5%~10%，网文 20%~35%，对白太少会变成流水账
    ("对白占比%", "对白占比", "min", 0.7, 1.5),
    ("段长_中位数", "段长中位数", "range", 0.6, 1.4),
)


def style_bands(stats: dict) -> list[dict]:
    """把统计数字算成一条条可验收的区间。缺指标的项直接跳过，不瞎补。"""
    out: list[dict] = []
    for key, label, kind, lo_r, hi_r in STYLE_BANDS:
        v = stats.get(key)
        if not isinstance(v, (int, float)) or v <= 0:
            continue
        out.append({
            "key": key, "label": label, "kind": kind, "target": v,
            "lo": round(v * lo_r, 1), "hi": round(v * hi_r, 1),
        })
    return out


def build_style_brief(stats: dict) -> list[str]:
    """把统计数字翻译成「生成时能验收的硬约束」。

    数字全部来自 style_bands（见那里的容差说明），这里只负责说人话。
    """
    bands = {b["key"]: b for b in style_bands(stats)}
    out: list[str] = []

    if (b := bands.get("句长_中位数")):
        out.append(f"句子长度中位数落在 {b['lo']}–{b['hi']} 字之间（原文 {b['target']} 字）")
    if (b := bands.get("长句占比%(>=50字)")):
        out.append(f"长句（≥50 字）占比不得超过 {b['hi']}%（原文只有 {b['target']}%）"
                   f"——这是 AI 腔最明显的破绽")
    if (b := bands.get("短句占比%(<=10字)")):
        out.append(f"短句（≤10 字）占比保持在 {b['lo']}%–{b['hi']}%（原文 {b['target']}%）")
    if (b := bands.get("对白占比%")):
        out.append(f"对白占比不低于 {b['lo']}%（原文 {b['target']}%）——对白太少会变成流水账")
    if (b := bands.get("段长_中位数")):
        out.append(f"段落长度中位数 {b['lo']}–{b['hi']} 字，不要写成大段密排")

    avg = stats.get("平均章字数")
    if isinstance(avg, (int, float)) and avg > 0 and stats.get("章节数"):
        out.append(f"单章字数控制在 {int(avg * 0.85)}–{int(avg * 1.2)} 字（原文平均 {avg} 字）")
    return out
