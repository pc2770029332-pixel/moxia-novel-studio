"""写作 skill 路由层：按环节挂纪律，并对成稿做客观质检。

为什么不是「把 skill 全塞进 system」
------------------------------------
把 60 个 skill 拼成一段超长提示词，是国内模型最容易踩的坑：规则互相稀释、
真正该管这一章的三条被埋在两千字里、模型只记住最后一段。所以这里做两件事：

1. **按环节路由**：背景设定只要「规则体系自洽」，主笔要「反 AI 腔 + 对话 + 风格卡」，
   润色再加「章末钩子」。每个环节只挂它当步真正用得上的 2-3 个文件。
2. **预算截断**：每步有字数上限，超了按行边界切，宁可少一条也不让提示词糊掉。

skill 文件是纯 Markdown（正文即规则 + 正反例 + 自检清单）。上游那些仓库的 Claude
Skill frontmatter（name / description）国内模型不认，真正起作用的就是这些条文和例子，
所以这里不解析 frontmatter，整篇当正文用。

热改：文件按 mtime 缓存，改完下一章即生效，不用重启；不想用就把
``NOVELFORGE_SKILLS=0``，无需改代码。

风格卡是**每本书不同**的：引擎会读作品目录下的 ``style-card.md`` 一起注入，
没有就跳过（模板见 ``skills/style/style_card.md``，生成见 ``tools/style_card.py``）。
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

# skills/ 在代码根下；换目录用环境变量，和 config.py 的路径策略保持一致
SKILL_ROOT = Path(
    os.environ.get("NOVELFORGE_SKILLS_DIR")
    or (Path(__file__).resolve().parent.parent / "skills")
)

# 环节 → (挂载的 skill 文件, 该步预算字符数)
# 只列「有额外纪律要交代」的环节；没列的（连续性记忆、归档）不加，加了纯属浪费上下文。
ROUTES: dict[str, dict[str, Any]] = {
    "background": {"files": ("world/rule_system.md",), "budget": 1400},
    "outline": {"files": ("structure/volume_beats.md",), "budget": 1600},
    "chapter_outline": {
        "files": ("structure/scene_beats.md", "structure/chapter_ending.md"),
        "budget": 2400,
    },
    "writer": {
        "files": ("prose/anti_ai_voice.md", "prose/dialogue.md"),
        "budget": 4200,
    },
    "polisher": {
        "files": ("prose/anti_ai_voice.md", "prose/dialogue.md", "structure/chapter_ending.md"),
        "budget": 4200,
    },
}

# 带风格卡的环节：卡管笔法，只对真正落笔的两步生效
STYLE_STEPS = ("writer", "polisher")
STYLE_BUDGET = 900

# 质检阈值。定成这样是按中文网文的常态取的：平均句长 34 字已经偏书面，
# 短句占比低于 10% 读起来会喘不上气，对话占比低于 8% 基本是叙述体。
BANNED_PER_1K_MAX = 2.0
AVG_LEN_MAX = 34.0
AVG_LEN_MIN = 10.0
SHORT_RATIO_MIN = 0.10
DIALOGUE_RATIO_MIN = 0.08
# 对话上限：实测一本「对白好写」的稿子会冲到 44%，读起来像笔录、像剧本，
# 信息全靠人物互相解说。35% 以下是小说，40% 以上是访谈记录。
DIALOGUE_RATIO_MAX = 0.38
# 连续「问答链」上限：上一段以问号收尾、下一段开口说话，才算一轮问答。
# 这条是用户投诉的原话——"都是一问一答这样的格式"。
QA_RUN_MAX = 3
# 连续纯对话段的硬上限。短句交错本来是好事（第 12 章那五句工地对话就是这样），
# 只有铺成半页脚本才拦。断不掉的问答链由 QA_RUN_MAX 管。
EXCHANGE_RUN_MAX = 6
TAIL_MAX_CHARS = 30

# 「AI 腔」的机器可识别特征：不是全部，但都是高频且人工容易漏的
_BANNED: tuple[tuple[str, str], ...] = (
    (r"不是[^。！？\n]{1,24}而是", "不是…而是…句式"),
    (r"不只是[^。！？\n]{1,24}更是", "不只是…更是…句式"),
    (r"这一刻[，,]", "这一刻…总结句"),
    (r"[他她]终于明白", "终于明白式顿悟"),
    (r"原来[，,]", "原来…揭底总结"),
    (r"命运的齿轮", "命运齿轮旁白"),
    (r"才刚刚开始", "才刚刚开始旁白"),
    (r"欲知后事", "说书腔"),
    (r"涌上心头|攫住|不由自主|深深地|缓缓地|轻轻地", "抽象情绪/副词堆叠"),
    (r"仿佛|宛如|好似", "比喻标记词（可能超标）"),
)
_BANNED_RE = tuple((re.compile(p), label) for p, label in _BANNED)

_SENT_SPLIT = re.compile(r"[^。！？…\n]+[。！？…]*")
_DIALOGUE = re.compile(r"[“\"]([^”\"]{1,400})[”\"]")
_FOUR_CHAR = re.compile(r"(?<![\u4e00-\u9fa5])[\u4e00-\u9fa5]{4}(?![\u4e00-\u9fa5])")
# 台词里带问号的段落 = 一轮问答的「问」。问号不一定在段尾
# （「你上哪儿去了？我找了你一上午。」也是问），所以整段搜。
_QUESTION_TAIL = re.compile(r"[？?]")
_TAIL_SUMMARY = re.compile(
    r"(明白了|懂了|知道了|注定|宿命|新的一天|才刚刚|一切(都)?(结束|开始)|再也回不去|"
    r"改变(了)?(他|她|这一切)|成长了(许多|很多))"
)
# 章末「钩子形状」判定。钩子的定义是：让读者想翻页的那个具体的东西——
# 一句台词、一个动作、一件具体物、一个没答完的问题。退化成总结、顿悟、
# 心理独白、旁白解释，就是「软钩」：读者觉得故事讲完了，自然就不翻了。
# 模型自己察觉不了软钩（它以为自己留了悬念），所以必须机器判定，不能靠提示词自觉。
_TAIL_PSYCH = re.compile(
    r"(他|她|它|们)?(心里|心中|心想|知道|明白|意识到|清楚)|心里(一|不是|发|满)|内心深处|这一刻|那一刻"
)
_TAIL_TELL = re.compile(
    r"(涌上|浮起|升起|涌起|感到|觉得|只觉|带着)[^。！？\n]{0,10}"
    r"(愤怒|悲伤|恐惧|震惊|绝望|欣喜|欣慰|感动|后悔|愧疚|不安|委屈|复杂|寒意)"
)
_TAIL_NARR = re.compile(
    r"(命运|宿命|注定|从此|永别|再也?(不|无法|没)|一切都?|新的(一天|篇章|开始|旅程)|"
    r"故事(才|还)?(刚刚)?(开始|结束|继续)|拉开(了)?(序幕|帷幕)|尘埃落定|落幕|开始(了)?新的)"
)
# 软钩原因里「最后一句拖沓」的判长口径（与 TAIL_MAX_CHARS 同源，留独立常量便于单独调）
HOOK_TAIL_MAX_CHARS = 30

_cache: dict[str, tuple[float, str]] = {}


# ---------------------------------------------------------------- 开关与读取

def enabled() -> bool:
    """总开关。0 / off / false 关掉全部注入，用于 A/B 对照。"""
    return os.environ.get("NOVELFORGE_SKILLS", "1").strip().lower() not in ("0", "off", "false", "no")


def _read(rel: str) -> str:
    """按 mtime 缓存读取单个 skill 文件；文件不在就当没有，绝不抛。"""
    p = SKILL_ROOT / rel
    try:
        mtime = p.stat().st_mtime
    except OSError:
        return ""
    hit = _cache.get(rel)
    if hit and hit[0] == mtime:
        return hit[1]
    try:
        text = p.read_text(encoding="utf-8").strip()
    except Exception:
        return ""
    _cache[rel] = (mtime, text)
    return text


def _cut(text: str, budget: int) -> str:
    """按行边界截断到预算内：宁可少一条规则，也不要在句中断开让模型读残句。"""
    if len(text) <= budget:
        return text
    out: list[str] = []
    used = 0
    for line in text.splitlines():
        if used + len(line) + 1 > budget:
            break
        out.append(line)
        used += len(line) + 1
    return "\n".join(out).rstrip()


# ---------------------------------------------------------------- 注入

def suffix(step: str, style_card: str = "") -> str:
    """返回要追加到该环节 system 提示词后面的纪律块；无内容返回空串。

    追加在 system **末尾**是有意的：模型对末尾指令的服从度高于中段，
    而纪律必须是「最后说的话」——前面全是业务背景和偏好。
    """
    if not enabled():
        return ""
    route = ROUTES.get(step)
    if not route and not (step in STYLE_STEPS and style_card.strip()):
        return ""

    parts: list[str] = []
    if style_card.strip() and step in STYLE_STEPS:
        parts.append("【本书风格卡·笔法硬约束】\n" + _cut(style_card.strip(), STYLE_BUDGET))

    body_parts: list[str] = []
    budget = int(route.get("budget", 2000)) if route else 0
    used = 0
    for rel in (route.get("files", ()) if route else ()):
        text = _read(rel)
        if not text:
            continue
        left = budget - used
        if left <= 200:      # 剩这点篇幅挂上去也只是噪音
            break
        piece = _cut(text, left)
        body_parts.append(piece)
        used += len(piece)
    if body_parts:
        parts.append("【写作纪律·本环节强制执行】\n" + "\n\n".join(body_parts))

    if not parts:
        return ""
    return (
        "\n\n" + "\n\n".join(parts)
        + "\n\n以上纪律与前面的偏好、参考作品冲突时，一律以纪律为准；"
          "纪律没覆盖的地方按题材常规处理，不必额外解释你在遵守纪律。"
    )


def manifest(step: str, style_card: str = "") -> dict[str, Any]:
    """这一章到底挂了哪些 skill、各占多少字——写进回执，用来事后对账。"""
    route = ROUTES.get(step) or {}
    files = []
    for rel in route.get("files", ()):
        text = _read(rel)
        if text:
            files.append({"file": rel, "chars": len(text)})
    out: dict[str, Any] = {
        "enabled": enabled(),
        "step": step,
        "files": files,
        "style_card": len(style_card.strip()) if (style_card.strip() and step in STYLE_STEPS) else 0,
        "chars": len(suffix(step, style_card)),
    }
    return out


# ---------------------------------------------------------------- 质检

def _sentences(text: str) -> list[str]:
    out = []
    for m in _SENT_SPLIT.finditer(text):
        s = m.group(0).strip()
        if s:
            out.append(s)
    return out


def _chars(text: str) -> int:
    """字数口径与引擎一致：只数汉字（标点、空白不算）。"""
    return len(re.findall(r"[\u4e00-\u9fa5]", text))


def _tail_paragraph(text: str) -> str:
    """取最后一个非空段（这些稿子的段落就是行）。"""
    paras = [p.strip() for p in (text or "").splitlines() if p.strip()]
    return paras[-1] if paras else ""


def classify_tail(text: str) -> dict[str, Any]:
    """判章末钩子形状：kind=soft（软钩，要改）/ hard（合格），并给具体形状标签。

    形状标签（hard 时）：台词收尾 / 问句悬念 / 具体物·动作 / 未定形。
    只看最后一个自然段：钩子是章末的事，倒数几千字里的总结句不该连坐。
    """
    tail = _tail_paragraph((text or "").strip())
    if not tail:
        return {"kind": "hard", "shape": "空", "reasons": [], "tail": ""}
    sents = _sentences(tail)
    last = sents[-1] if sents else tail
    reasons: list[str] = []
    if _TAIL_SUMMARY.search(tail):
        reasons.append("总结/顿悟句")
    if _TAIL_PSYCH.search(tail):
        reasons.append("心理独白收尾")
    if _TAIL_TELL.search(tail):
        reasons.append("情绪直报收尾")
    if _TAIL_NARR.search(tail):
        reasons.append("旁白/感慨收尾")
    if _chars(last) > HOOK_TAIL_MAX_CHARS + 10:
        reasons.append(f"最后一句 {_chars(last)} 字，拖沓")
    if reasons:
        return {"kind": "soft", "shape": "软钩", "reasons": reasons, "tail": tail[:120]}
    if tail.rstrip().endswith(("”", "」", "』")):
        shape = "台词收尾"
    elif tail.rstrip().endswith(("？", "?")):
        shape = "问句悬念"
    elif _chars(last) <= HOOK_TAIL_MAX_CHARS:
        shape = "具体物·动作"
    else:
        shape = "未定形"
    return {"kind": "hard", "shape": shape, "reasons": [], "tail": tail[:120]}


def lint(text: str) -> dict[str, Any]:
    """客观指标。只做能算准的三件事：句法、对话、AI 腔特征。

    不算「文笔好不好」——那没法用正则判断，硬算出来的分数只会误导人。
    """
    plain = (text or "").strip()
    n = _chars(plain)
    sents = _sentences(plain)
    lens = [_chars(s) for s in sents]
    lens = [x for x in lens if x > 0]

    hits: dict[str, int] = {}
    for rx, label in _BANNED_RE:
        c = len(rx.findall(plain))
        if c:
            hits[label] = c
    banned_total = sum(hits.values())

    dlg = sum(_chars(m.group(1)) for m in _DIALOGUE.finditer(plain))
    # 连续纯对话段 + 其中的「问」数：一问一答连排的痕迹，
    # 比总占比更能说明「像笔录」。问题数≈问答轮数。
    run = longest = ask = ask_longest = 0
    for para in [x.strip() for x in plain.split("\n")]:
        if not para:
            continue
        if para[0] in "“\"":
            run += 1
            longest = max(longest, run)
            if _QUESTION_TAIL.search(para):
                ask += 1
                ask_longest = max(ask_longest, ask)
        else:
            run = ask = 0

    tail = sents[-1][:200] if sents else ""
    hook = classify_tail(plain)
    m: dict[str, Any] = {
        "chars": n,
        "sentences": len(sents),
        "avg_sentence_len": round(sum(lens) / len(lens), 1) if lens else 0.0,
        "short_sentence_ratio": round(sum(1 for x in lens if x <= 8) / len(lens), 3) if lens else 0.0,
        "long_sentence_ratio": round(sum(1 for x in lens if x >= 40) / len(lens), 3) if lens else 0.0,
        "dialogue_ratio": round(dlg / n, 3) if n else 0.0,
        "dialogue_run": longest,
        "dialogue_qa_run": ask_longest,
        "banned_hits": hits,
        "banned_per_1k": round(banned_total / n * 1000, 2) if n else 0.0,
        "four_char_per_1k": round(len(_FOUR_CHAR.findall(plain)) / n * 1000, 2) if n else 0.0,
        "ellipsis_per_1k": round(plain.count("…") / n * 1000, 2) if n else 0.0,
        "tail": tail,
        "tail_chars": _chars(tail),
        "tail_is_summary": bool(_TAIL_SUMMARY.search(tail)),
        "hook_kind": hook["kind"],
        "hook_shape": hook["shape"],
        "hook_reasons": hook["reasons"],
    }
    return m


def gate(m: dict[str, Any]) -> list[str]:
    """把指标翻译成人话问题清单。空列表 = 过检。"""
    issues: list[str] = []
    n = int(m.get("chars") or 0)
    if n < 600:            # 太短的样本指标不稳定，只报 AI 腔与软钩
        if float(m.get("banned_per_1k") or 0) > BANNED_PER_1K_MAX:
            issues.append(f"AI 腔特征 {m['banned_per_1k']}/千字（上限 {BANNED_PER_1K_MAX}）")
        if m.get("hook_kind") == "soft":
            issues.append("章末是软钩（" + "、".join(m.get("hook_reasons") or ["总结式收尾"])
                          + "），钩子必须落在具体物、台词或动作上")
        return issues

    if float(m.get("banned_per_1k") or 0) > BANNED_PER_1K_MAX:
        top = sorted((m.get("banned_hits") or {}).items(), key=lambda kv: -kv[1])[:3]
        detail = "、".join(f"{k}×{v}" for k, v in top)
        issues.append(f"AI 腔特征 {m['banned_per_1k']}/千字（上限 {BANNED_PER_1K_MAX}；{detail}）")
    if float(m.get("avg_sentence_len") or 0) > AVG_LEN_MAX:
        issues.append(f"平均句长 {m['avg_sentence_len']} 字（上限 {AVG_LEN_MAX}），句子太长")
    if float(m.get("avg_sentence_len") or 0) < AVG_LEN_MIN:
        issues.append(f"平均句长 {m['avg_sentence_len']} 字（低于 {AVG_LEN_MIN}），碎得像提纲")
    if float(m.get("short_sentence_ratio") or 0) < SHORT_RATIO_MIN:
        issues.append(f"短句（≤8 字）占比 {m['short_sentence_ratio']}（下限 {SHORT_RATIO_MIN}），缺节奏")
    if float(m.get("dialogue_ratio") or 0) < DIALOGUE_RATIO_MIN:
        issues.append(f"对话占比 {m['dialogue_ratio']}（下限 {DIALOGUE_RATIO_MIN}），通篇叙述")
    if float(m.get("dialogue_ratio") or 0) > DIALOGUE_RATIO_MAX:
        issues.append(f"对话占比 {m['dialogue_ratio']}（上限 {DIALOGUE_RATIO_MAX}），像笔录："
                      f"把一问一答压回动作、物件和沉默")
    if int(m.get("dialogue_qa_run") or 0) > QA_RUN_MAX:
        issues.append(f"连续 {m['dialogue_qa_run']} 轮问答（上限 {QA_RUN_MAX}），"
                      f"问一句答一句：让其中一轮用动作/沉默回答，或并成一段叙述")
    if int(m.get("dialogue_run") or 0) > EXCHANGE_RUN_MAX:
        issues.append(f"连续 {m['dialogue_run']} 段纯对话（上限 {EXCHANGE_RUN_MAX}），排成了剧本")
    if m.get("tail_is_summary"):
        issues.append("章末最后一句是总结/顿悟，钩子失效")
    elif int(m.get("tail_chars") or 0) > TAIL_MAX_CHARS:
        issues.append(f"最后一句 {m['tail_chars']} 字（上限 {TAIL_MAX_CHARS}），钩子不脆")
    if m.get("hook_kind") == "soft":
        issues.append("章末是软钩（" + "、".join(m.get("hook_reasons") or ["总结式收尾"])
                      + "）——钩子要落在具体物、台词或动作上，让读者想翻页")
    return issues


def rewrite_prompt(m: dict[str, Any], tail: str = "") -> str:
    """给命中的问题生成一段「局部重写」提示词，供人工/单独一次调用修文。

    只改句子不改情节：整章重写会把已经写对的段落一起冲掉，代价远高于收益。
    """
    issues = gate(m)
    if not issues:
        return ""
    lines = [
        "你是中文小说编辑。只做句子级修订，不改情节、不增删段落、不改人物关系。",
        "",
        "本文体检问题：",
        *[f"- {x}" for x in issues],
        "",
        "修订要求：",
        "1. 把总结/顿悟式句尾改成动作、物件或一句台词。",
        "2. 把情绪直报（愤怒/悲伤/恐惧/震惊）改成身体反应。",
        "3. 把连续同长的句子拆出一句 8 字以内的短句。",
        "4. 比喻只保留场景里真实出现过的东西，多的一律删。",
        "5. 连续问答超过三轮的地方，合并成一段叙述，或让其中一轮用动作/沉默回答。",
        "6. 由人物嘴里解说出来的背景信息，改由物件、记录、单据、动作给出。",
        "7. 输出完整修订后的正文，不要输出说明。",
    ]
    if tail:
        lines += ["", "章末最后一段（重点处理）：", tail]
    return "\n".join(lines)