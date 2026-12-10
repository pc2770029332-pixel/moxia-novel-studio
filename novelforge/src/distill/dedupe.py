"""实体去重：只让模型「判断」，不让它「誊写」。

★ 为什么重写（2026-12-10，踩过，代价是整本书的人物卡没合并过）
    旧实现 `engine._llm_merge` 把「当前累计的全部状态」塞进提示词，要求模型
    输出「合并后的**完整**状态 JSON」。跑到 200 章时：
        输入 ≈ 60 万字（能塞，1M 上下文的模型扛得住）
        输出 ≈ 60 万字（不可能，任何模型单次输出上限只有 8k~32k token）
    于是每次合并都失败——要么中转站等不到结果回 502，要么输出被截断、
    过不了 0.8 完整度检查。结果状态退化成「纯追加」：
    同一个人出现好几种写法，世界观条目从不合并，越跑越大，越大概率失败。

★ 现在的做法（照 getzep/graphiti 的 `dedupe_nodes` 改）
    1. 脚本先按相似度从**已有条目**里挑候选（每条最多 5 个）；
    2. 模型只回「第几条新增 → 命中第几个候选」；
    3. 脚本执行真正的合并。
    输出规模只跟「本批新增几条」有关，跟历史攒了多少**完全无关**。
    这也是 Graphiti / mem0 / LightRAG 的共同做法：输出是常量级的，
    输入才允许随规模增长。

★ 宁可漏判，不可误判
    把两个人的事迹揉进一张卡，事后无法拆开（原文里没有边界信息了）。
    所以候选给得宽（floor 低），但判定交给模型，并且提示词里明确
    「相关但不是同一个，一律不算」。
"""
from __future__ import annotations

import re
from dataclasses import dataclass

# 中文标点 + 空白 + 常见符号：比对前一律抹掉，否则「李云，」和「李云」算两个人
_PUNCT_RE = re.compile(
    r"[\s\u3000，。、；：！？…—－·「」『』（）()\[\]【】《》<>\"'’‘“”,.:;!?/\\|~`@#$%^&*+=_-]+"
)


def normalize(text: str) -> str:
    return _PUNCT_RE.sub("", (text or "").strip()).lower()


def _bigrams(s: str) -> set[str]:
    """字符二元组。中文没有空格，按字切比按词切稳（分词器各有各的分法）。"""
    if len(s) < 2:
        return {s} if s else set()
    return {s[i:i + 2] for i in range(len(s) - 1)}


def similarity(a: str, b: str) -> float:
    """0~1 的相似度。只用来**挑候选**，不用来下结论。

    三档：
      1.0          —— 规范化后完全相同
      0.75~1.0     —— 一个是另一个的子串（「李云」⊂「李云飞」），越接近越长越高
      Jaccard      —— 二元组交集/并集，适合「1183号地下城位于地表500米」这类长句
    """
    na, nb = normalize(a), normalize(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    short, long = (na, nb) if len(na) <= len(nb) else (nb, na)
    if len(short) >= 2 and short in long:
        return 0.75 + 0.25 * (len(short) / len(long))
    sa, sb = _bigrams(na), _bigrams(nb)
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / len(sa | sb)


@dataclass
class Candidate:
    text: str     # 候选原文（合并时按它去 state 里找）
    score: float


class CandidateIndex:
    """已有条目的相似度索引。

    为什么做成类：同一批里每条新增都要跟**全部**已有条目比一遍，
    900 条世界观 × 100 条新增 = 9 万次比较。把规范化结果和二元组
    预先算好，这 9 万次就只剩集合交集，几十毫秒。
    """

    def __init__(self, pool: list[str]) -> None:
        self.pool: list[str] = []
        self._norm: list[str] = []
        self._bg: list[set[str]] = []
        for text in pool:
            self.add(text)

    def add(self, text: str) -> None:
        self.pool.append(text)
        normalized = normalize(text)
        self._norm.append(normalized)
        self._bg.append(_bigrams(normalized))

    def pick(self, item: str, *, k: int = 5, floor: float = 0.45,
             near_names: bool = False) -> list[Candidate]:
        na = normalize(item)
        if not na:
            return []
        sa = _bigrams(na)
        scored: list[Candidate] = []
        near: list[Candidate] = []
        for text, nb, sb in zip(self.pool, self._norm, self._bg):
            if not nb:
                continue
            if na == nb:
                scored.append(Candidate(text, 1.0))
                continue
            short, long = (na, nb) if len(na) <= len(nb) else (nb, na)
            if len(short) >= 2 and short in long:
                scored.append(Candidate(text, 0.75 + 0.25 * (len(short) / len(long))))
                continue
            if not sa or not sb:
                continue
            j = len(sa & sb) / len(sa | sb)
            if j >= floor:
                scored.append(Candidate(text, j))
            elif near_names and 2 <= min(len(na), len(nb)) and max(len(na), len(nb)) <= 12 and _one_edit(na, nb):
                near.append(Candidate(text, j))
        scored.sort(key=lambda c: c.score, reverse=True)
        near.sort(key=lambda c: c.score, reverse=True)
        # A typo is only a candidate. The model still has to confirm identity.
        return scored[:k] + near[:2]


def _one_edit(a: str, b: str) -> bool:
    if abs(len(a) - len(b)) > 1:
        return False
    if len(a) == len(b):
        return sum(x != y for x, y in zip(a, b)) == 1
    short, long = (a, b) if len(a) < len(b) else (b, a)
    for i, (x, y) in enumerate(zip(short, long)):
        if x != y:
            return short[i:] == long[i + 1:]
    return True


def _union(base: list, extra: list) -> list:
    """保序去重拼接（跟 engine._dedupe_str 同语义，这里独立一份避免循环 import）。"""
    seen, out = set(), []
    for it in list(base) + list(extra):
        key = it.strip() if isinstance(it, str) else it
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(it)
    return out


def merge_character(characters: dict[str, dict], keep: str, drop: str) -> bool:
    """把 drop 这条人物的信息并进 keep，然后删掉 drop。返回是否真的合并了。

    合并规则（保守）：
      - role：keep 没有才用 drop 的
      - traits / events / arc / relationships：并集去重
      - 其它字段：keep 有就不动
    """
    if keep == drop or keep not in characters or drop not in characters:
        return False
    a, b = characters[keep], characters[drop]
    if not (a.get("role") or "").strip() and b.get("role"):
        a["role"] = b["role"]
    for field_name in ("traits", "events", "arc", "relationships"):
        merged = _union(a.get(field_name) or [], b.get(field_name) or [])
        if merged:
            a[field_name] = merged
    del characters[drop]
    return True


def merge_text_list(items: list[str], keep: str, drop: str) -> list[str]:
    """world / themes 这类纯字符串清单的合并。

    两条说的是同一件事时，留**信息更全**的那条（长的），把另一条去掉。
    不两条都留——那就等于没去重，正是旧实现跑出来的样子（916 条世界观）。
    """
    if keep == drop or keep not in items or drop not in items:
        return items
    better = keep if len(normalize(keep)) >= len(normalize(drop)) else drop
    worse = drop if better == keep else keep
    out = [x for x in items if x != worse]
    return out
