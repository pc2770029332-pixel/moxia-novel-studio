"""把一次蒸馏的产物拆成「可以分别喂给不同环节」的几块素材。

## 为什么要有这一层

蒸馏目录里躺着六七份 md，但创作流水线的每个环节需要的**不是同一批东西**：

- 基本信息（background）要的是「这书讲什么、世界什么规则、有哪些人」；
- 大纲（outline）要的是「主线怎么走、核心冲突是什么、情绪怎么给」；
- 细纲（chapter_outline）要的是「每一章干什么」；
- 主笔 / 润色要的是「怎么写的」——文风，一个字都不关心剧情；
- 改编（adapt）要的是「哪些能换、哪些不能动」。

如果整包丢进去，一来上下文塞爆，二来模型会被无关内容带偏
（让它写第 3 章细纲，它却在想世界观势力版图）。

所以这里做三件事：
1. 按「谁吃」把产物切成若干块（BLOCKS 是唯一定义处）；
2. 每块带来源清单，缺料时降级（总纲没有就用卡片顶上）并留下 notes，不静默少东西；
3. 提供压缩版（细纲骨架表 / 文风精简指令），供上下文紧张时使用。

## 口径

块的内容是**纯文本 Markdown**，落盘到项目素材箱后就是普通文件，
用户可以直接打开改。改完重新挂靠即可，不需要重跑蒸馏。
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path

# ---------------------------------------------------------------- 块定义
# key 一旦发布就不能改：项目素材箱的 index.json 和前端复选框都按它存。
# order 决定界面上的排列顺序，也决定喂给模型时的拼接顺序。
BLOCKS: tuple[dict, ...] = (
    {
        "key": "setting", "name": "设定块", "order": 10,
        "desc": "故事内核 + 世界观（时代地点、规则体系、势力版图）",
        "eaten_by": ["background", "outline"],
    },
    {
        "key": "cast", "name": "人物块", "order": 20,
        "desc": "主要人物的欲望 / 弱点 / 弧光 / 说话方式",
        "eaten_by": ["background", "chapter_outline"],
    },
    {
        "key": "structure", "name": "结构块", "order": 30,
        "desc": "主线六段结构 + 核心冲突 + 情绪供给清单",
        "eaten_by": ["outline"],
    },
    {
        "key": "skin", "name": "换皮指南", "order": 40,
        "desc": "哪些表层可以换、哪条内核不能动、换完要连带改什么",
        "eaten_by": ["adapt"],
    },
    {
        "key": "outline", "name": "细纲块", "order": 50,
        "desc": "逐章的软骨架（冲突/起承转合/情绪/钩子）与表层（时间地点/人名/换皮项）",
        "eaten_by": ["chapter_outline"],
    },
    {
        "key": "style", "name": "文风块", "order": 60,
        "desc": "量化统计 + 12 维文风档案 + AI 味禁区 + 给主笔的写作指令",
        "eaten_by": ["writer", "polisher"],
    },
)

BLOCK_KEYS: tuple[str, ...] = tuple(b["key"] for b in BLOCKS)
BLOCK_BY_KEY: dict[str, dict] = {b["key"]: b for b in BLOCKS}


# ---------------------------------------------------------------- 数据结构
@dataclass
class Part:
    key: str
    name: str
    content: str
    sources: list[str] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)

    @property
    def chars(self) -> int:
        return len(self.content)

    @property
    def ok(self) -> bool:
        return bool(self.content.strip())

    def to_dict(self) -> dict:
        meta = BLOCK_BY_KEY.get(self.key, {})
        return {
            "key": self.key,
            "name": self.name,
            "desc": meta.get("desc", ""),
            "eaten_by": meta.get("eaten_by", []),
            "chars": self.chars,
            "ok": self.ok,
            "sources": self.sources,
            "notes": self.notes,
        }


# ---------------------------------------------------------------- md 解析
_HEAD_RE = re.compile(r"^##\s+(.+?)\s*$", re.MULTILINE)


def split_sections(md: str) -> list[tuple[str, str]]:
    """按二级标题（`## `）切分，返回 [(标题, 正文)]，顺序即原文顺序。

    只认二级：三级标题（`### 时代与地点`）属于上一节的细目，跟着上一节走。
    没有二级标题时整篇算一节，标题取空串 —— 宁可多给，不要给空。
    """
    if not md or not md.strip():
        return []
    hits = list(_HEAD_RE.finditer(md))
    if not hits:
        return [("", md.strip())]
    out: list[tuple[str, str]] = []
    for i, m in enumerate(hits):
        end = hits[i + 1].start() if i + 1 < len(hits) else len(md)
        out.append((m.group(1).strip(), md[m.end():end].strip()))
    return out


def pick_sections(md: str, wanted: tuple[str, ...]) -> tuple[str, list[str]]:
    """按小节名（子串匹配）摘出想要的几节，拼回 Markdown。

    返回 (摘出来的正文, 缺的节名)。
    用子串而不是全等：模型会把 `## 三、世界观` 写成 `## 三. 世界观`、
    `## 3、世界观`，甚至漏掉序号。卡全等会误报「缺节」，白跑一次补请求。
    """
    secs = split_sections(md)
    got: list[str] = []
    missing: list[str] = []
    for name in wanted:
        hit = next(((h, b) for h, b in secs if name in h), None)
        if hit:
            head, body = hit
            got.append(f"## {head}\n\n{body}".strip())
        else:
            missing.append(name)
    return "\n\n".join(got), missing


def _read(p: Path) -> str:
    try:
        return p.read_text(encoding="utf-8")
    except Exception:
        return ""


# ---------------------------------------------------------------- 细纲压缩
def outline_skeleton(rows: list[dict], max_chars: int = 40000) -> str:
    """把结构化细纲压成「一章一行」的骨架表。

    为什么需要：一本 300 章的书，完整细纲有 90 万字，喂给大纲环节直接爆上下文。
    而大纲环节真正需要的只是「每一章在干什么、怎么收尾」，
    冲突和钩子各留一句就够，起承转合的四段细节可以省。

    行数绝不删——删了就出现「第 100 章之后空白」，大纲会编。
    所以压缩靠缩字段，不靠丢章。
    """
    rows = [r for r in rows if isinstance(r, dict) and r.get("no")]
    if not rows:
        return ""
    rows = sorted(rows, key=lambda r: int(r.get("no") or 0))

    # 每行能分到多少字：留 24 字给章号/标题/功能/分隔符。
    # 上限 200：只有 6 章时不该每行写 2000 字，那不是骨架表是完整细纲。
    per = min(200, max(60, (max_chars // len(rows)) - 24))
    c_budget = int(per * 0.62)
    h_budget = per - c_budget

    def clip(s: object, n: int) -> str:
        t = re.sub(r"\s+", " ", str(s or "")).strip()
        return t if len(t) <= n else t[: max(1, n - 1)] + "…"

    lines = []
    for r in rows:
        no = r.get("no")
        title = clip(r.get("title") or f"第{no}章", 24)
        func = clip(r.get("function") or "未标注", 6)
        conflict = clip(r.get("conflict"), c_budget) or "—"
        hook = clip(r.get("hook"), h_budget) or "—"
        flag = " ⚠️缺" if r.get("error") else ""
        lines.append(f"- 第{no}章 {title}｜{func}｜{conflict}｜钩子：{hook}{flag}")
    return "\n".join(lines)


def load_outline_rows(distill_dir: Path) -> list[dict]:
    """从 distillation.json 取结构化细纲。

    优先用结构化数据而不是回解析 `章节细纲.md`：md 是人看的，
    格式随提示词一改就解析不出来，json 是账本，稳定。
    """
    f = Path(distill_dir) / "distillation.json"
    if not f.exists():
        return []
    try:
        raw = json.loads(f.read_text(encoding="utf-8"))
    except Exception:
        return []
    rows = raw.get("chapter_outlines")
    return rows if isinstance(rows, list) else []


# ---------------------------------------------------------------- 文风压缩
# 只要这三节：硬约束（可数）+ 负面清单 + 祈使句指令。
# 其余九维是「让人看懂作者风格」的说明文，主笔照着写反而会被绕晕。
_STYLE_KEEP = ("硬约束", "AI 味禁区", "给主笔的写作指令")


def style_prompt(content: str, max_chars: int = 6000) -> str:
    """从文风块里抽出「写正文时真正要照着做」的那几节。

    12 维分析是给人看懂的，主笔要的是能照着做的。这三样加起来 2~6 千字，
    每章都塞得起。抽不到就退回全文（宁可多给，不要给空）。
    """
    if not content.strip():
        return ""
    out, miss = pick_sections(content, _STYLE_KEEP)
    if len(miss) == len(_STYLE_KEEP) or not out.strip():
        out = content
    if len(out) > max_chars:
        out = out[:max_chars] + "\n\n……（文风档案过长，已截断）"
    return out


# ---------------------------------------------------------------- 主入口
def build_parts(distill_dir: str | Path) -> list[Part]:
    """扫一个蒸馏目录，产出全部块（顺序按 BLOCKS.order）。

    缺料降级规则（每一处都要留 notes，绝不静默少东西）：
      总纲缺 §三 世界观   → 用「世界观设定.md」顶
      总纲缺 §二 主要人物 → 用「人物卡.md」顶
      总纲缺 §四/五/六    → 用「情节脉络.md」顶
      总纲缺 §七 换皮指南 → 无替代，明确标注「改编时需人工判断」
    """
    d = Path(distill_dir)
    digest = _read(d / "全书总纲.md")
    world_card = _read(d / "世界观设定.md")
    cast_card = _read(d / "人物卡.md")
    plot_card = _read(d / "情节脉络.md")
    outline_md = _read(d / "章节细纲.md")
    style_md = _read(d / "文风档案.md")
    stats_md = _read(d / "量化统计.md")

    parts: dict[str, Part] = {}

    # --- 设定块
    sec, miss = pick_sections(digest, ("故事内核", "世界观"))
    src = ["全书总纲.md"] if sec else []
    notes = []
    if "世界观" in miss and world_card:
        sec = (sec + "\n\n## 世界观（来自设定卡片）\n\n" + world_card).strip()
        src.append("世界观设定.md")
        notes.append("总纲里没有「世界观」一节，已用设定卡片顶替。")
    parts["setting"] = Part("setting", "设定块", sec, src, notes)

    # --- 人物块
    sec, miss = pick_sections(digest, ("主要人物",))
    src = ["全书总纲.md"] if sec else []
    notes = []
    if "主要人物" in miss and cast_card:
        sec = (sec + "\n\n## 主要人物（来自人物卡）\n\n" + cast_card).strip()
        src.append("人物卡.md")
        notes.append("总纲里没有「主要人物」一节，已用人物卡顶替（信息更碎，需要模型自己归纳）。")
    parts["cast"] = Part("cast", "人物块", sec, src, notes)

    # --- 结构块
    wanted = ("主线结构", "核心冲突", "情绪供给清单")
    sec, miss = pick_sections(digest, wanted)
    src = ["全书总纲.md"] if sec else []
    notes = []
    if miss and plot_card:
        sec = (sec + "\n\n## 情节脉络（来自卡片，用于补结构）\n\n" + plot_card).strip()
        src.append("情节脉络.md")
        notes.append(f"总纲缺 {'、'.join(miss)}，已用情节脉络卡片补。")
    parts["structure"] = Part("structure", "结构块", sec, src, notes)

    # --- 换皮指南（没有替代品，缺了要明说）
    sec, miss = pick_sections(digest, ("换皮指南",))
    notes = []
    if miss:
        notes.append("本书没有「换皮指南」（总纲缺失或被截断）。"
                     "改编环节将失去「哪些能换、哪些不能动」的依据，需要人工补充。")
    parts["skin"] = Part("skin", "换皮指南", sec, ["全书总纲.md"] if sec else [], notes)

    # --- 细纲块
    rows = load_outline_rows(d)
    notes = []
    if rows:
        bad = [r for r in rows if r.get("error")]
        if bad:
            notes.append(f"{len(bad)} 章细纲生成失败（章号："
                         + "、".join(str(r.get("no")) for r in bad[:10])
                         + ("…" if len(bad) > 10 else "") + "），这些章需要重跑。")
        if not outline_md:
            outline_md = "\n".join(f"- 第{r.get('no')}章 {r.get('title','')}" for r in rows)
    parts["outline"] = Part("outline", "细纲块", outline_md,
                            ["章节细纲.md", "distillation.json"] if rows else ["章节细纲.md"],
                            notes)

    # --- 文风块
    sec = "\n\n".join(x for x in (stats_md, style_md) if x.strip())
    notes = []
    if not style_md:
        notes.append("没有文风档案，主笔将只能靠模型默认文风写 —— 这是 AI 味最重的情况。")
    parts["style"] = Part("style", "文风块", sec,
                          [n for n, v in (("量化统计.md", stats_md), ("文风档案.md", style_md)) if v],
                          notes)

    return sorted(parts.values(), key=lambda p: BLOCK_BY_KEY[p.key]["order"])


def parts_for_step(parts: list[Part], step: str) -> list[Part]:
    """挑出某个环节该吃的块（按 BLOCKS.eaten_by）。"""
    return [p for p in parts if step in BLOCK_BY_KEY.get(p.key, {}).get("eaten_by", [])]
