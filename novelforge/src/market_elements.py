"""元素风向标：从书名和简介里抽「现在什么在起量」。

★ 为什么抽简介就够
  番茄的简介是**作者主动标签化**的地方 —— 他们要把卖点堆在【】里，用「+」连起来，
  因为要被人搜到、被人点开。这是作者自己认定的卖点，比从正文里猜准得多。
  实测：都市高武 200 本书，从简介【】里能切出 900 多个标签。

⚠️ 抽出来的是**卖点元素**，回答的是「什么在吸引读者点进来」，
   不是「怎么写才能留住人」。后者必须拆正文（见 `distill`）。

⚠️ 作者会在简介里塞话术（「纯手搓」「评分刚出」「后面会涨」），
   那些不是元素，必须过滤，否则风向标会被污染 —— 实测 200 本里有 18 条这种。
"""
from __future__ import annotations

import re
from collections import Counter
from typing import Any, Iterable

# ── 作者话术 / 平台话术：不是元素 ──
NOISE = (
    "纯手搓", "手搓", "古法", "非遗", "纯手工", "自研", "原创",
    "评分刚出", "刚出评分", "后面会涨", "会涨的", "慢热", "勿弃", "别养",
    "新人", "新书", "求收藏", "求推荐", "求月票", "已肥", "可宰", "养肥",
    "日更", "稳定更新", "不断更", "断更", "单机", "扑街", "勿喷", "轻喷",
    "感谢", "打赏", "月票", "推荐票", "完本", "连载中", "已完结",
    "本书", "作者", "读者", "书评", "简介", "正文", "免费",
    "第一本", "第二本", "老书", "上架", "订阅", "追读", "数据",
)

# ── 维度归类：把作者写的自由标签归到「这个元素解决什么问题」 ──
# 顺序有讲究：先判感情线（「多女主」是感情线，不是主角身份）。
DIMENSIONS: list[tuple[str, tuple[str, ...]]] = [
    ("感情线", ("女主", "后宫", "单女", "无女", "多女", "百合", "变百", "变嫁",
                "恋爱", "甜", "宠", "追妻", "修罗场", "柴刀", "病娇", "纯爱",
                "双洁", "闪婚", "先婚后爱", "青梅", "天降", "攻略", "无cp", "1v1",
                "万人迷", "团宠", "双强", "双处")),
    ("金手指", ("系统", "签到", "模拟", "面板", "商城", "抽奖", "返还", "无限",
                "空间", "重生", "穿越", "转生", "胎穿", "穿书", "快穿", "金手指",
                "开挂", "外挂", "词条", "命格", "天赋", "异能", "序列", "转职",
                "神祇", "地牢", "副本", "游戏", "直播", "弹幕", "聊天群", "卡牌",
                "御兽", "灵根", "内景", "洞天", "长生", "寿命", "模拟器",
                "种田", "基建", "经营", "签到流", "系统流")),
    ("风格基调", ("爽文", "爽", "轻松", "搞笑", "沙雕", "热血", "黑暗", "压抑",
                  "温馨", "日常", "群像", "硬核", "理性", "苟", "不圣母", "杀伐",
                  "无脑", "节奏", "无系统", "反套路", "非套路", "治愈", "致郁",
                  "刀", "正能量", "智斗", "权谋", "慢热", "快节奏", "燃", "爽点")),
    ("冲突/剧情", ("复仇", "打脸", "逆袭", "争霸", "无敌", "升级流", "争锋",
                   "对决", "战争", "求生", "末世", "危机", "规则怪谈", "悬疑",
                   "推理", "刑侦", "谍战", "破限", "战斗", "杀戮", "求生",
                   "人前显圣", "装逼", "扮猪吃虎", "扮猪")),
    ("舞台/身份", ("高武", "都市", "玄幻", "仙侠", "武侠", "修真", "洪荒", "星际",
                   "历史", "年代", "校园", "职场", "娱乐", "娱乐圈", "神豪",
                   "赘婿", "战神", "大佬", "反派", "魔头", "教主", "学生", "老师",
                   "医生", "律师", "警察", "宗门", "家族", "王朝", "灵气复苏",
                   "全民", "全球", "数据化", "赛博", "机甲", "虫族", "地府",
                   # 2026-12-06 补：实测这两个分类里「西幻」「克苏鲁」占了半壁，
                   # 原来全掉进「其他」，风向标等于没做。
                   "西幻", "奇幻", "剑与魔法", "魔法", "克苏鲁", "异世界", "异界",
                   "龙与", "史诗", "废土", "蒸汽", "无限流", "灵异", "盗墓",
                   "武道", "剑修", "妖魔", "神祇", "深渊", "教廷", "帝国",
                   "领主", "转生", "魔王", "勇者", "冒险者", "公会", "地下城",
                   "女强", "男强", "大女主", "大男主", "总裁", "豪门")),
]

_TAG_RE = re.compile(r"【([^】]{1,30})】")
_SPLIT_RE = re.compile(r"[+＋、,，/|｜·]")
_COMPLETION_RE = re.compile(r"(?:完读|读完|读完率|留存)[^0-9]{0,8}([\d.]+)\s*%")


def _norm(tag: str) -> str:
    """把 ASCII 统一成小写。

    实测「无CP」和「无cp」会被算成两个元素，各占一行，风向标直接失真。
    中文不受影响，只动英文。
    """
    return "".join(c.lower() if c.isascii() else c for c in tag)


def _is_noise(tag: str) -> bool:
    return any(n in tag for n in NOISE)


def extract_tags(abstract: str) -> list[str]:
    """从简介的【】里切出元素标签。去重保序。

    只认【】里的内容 —— 正文里的词不算，因为那是叙事不是卖点。
    """
    if not abstract:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for block in _TAG_RE.findall(abstract):
        for piece in _SPLIT_RE.split(block):
            tag = piece.strip().strip("：:。.!！?？")
            if not (1 < len(tag) <= 12):
                continue
            tag = _norm(tag)
            if _is_noise(tag) or tag in seen:
                continue
            seen.add(tag)
            out.append(tag)
    return out


def extract_completion(abstract: str) -> float | None:
    """作者自曝的完读率（「10万字完读30%+」→ 0.30）。

    ★ 这个比在读值钱：在读能靠推荐位刷，完读率刷不出来。
      只有少数作者会写，属于「有就很好、没有不勉强」的加分信号。
    """
    if not abstract:
        return None
    m = _COMPLETION_RE.search(abstract)
    if not m:
        return None
    try:
        v = float(m.group(1))
    except ValueError:
        return None
    if not (0 < v <= 100):
        return None
    return round(v / 100, 3)


def classify(tag: str) -> str:
    """把一个标签归到维度。都不像就归「其他」。"""
    for name, words in DIMENSIONS:
        if any(w in tag for w in words):
            return name
    return "其他"


def _reading(book: dict) -> float | None:
    v = book.get("reading_wan")
    try:
        return float(v) if v is not None else None
    except (TypeError, ValueError):
        return None


def _avg(values: Iterable[float]) -> float | None:
    vals = [v for v in values if v is not None]
    return round(sum(vals) / len(vals), 1) if vals else None


def element_matrix(books: list[dict], top: int = 15, min_books: int = 3) -> dict:
    """元素风向标：哪些元素出现得最多、各自带的书平均在读多少。

    `books` 里每本要有 `tags`（`extract_tags` 的结果）。旧快照没这字段就返回空。
    """
    tagged = [b for b in books if b.get("tags")]
    if not tagged:
        return {"total_books": 0, "tagged_books": 0, "tags": 0, "top": [],
                "by_dimension": {}, "completion": [], "noise_note": ""}

    counter: Counter = Counter()
    readers: dict[str, list[float]] = {}
    dim_counter: dict[str, Counter] = {name: Counter() for name, _ in DIMENSIONS}
    dim_counter["其他"] = Counter()
    for b in tagged:
        r = _reading(b)
        for tag in b["tags"]:
            counter[tag] += 1
            if r is not None:
                readers.setdefault(tag, []).append(r)
            dim_counter[classify(tag)][tag] += 1

    overall = _avg(_reading(b) for b in books)

    def row(tag: str, count: int) -> dict:
        avg = _avg(readers.get(tag) or [])
        lift = round((avg / overall - 1) * 100, 1) if (avg is not None and overall) else None
        return {"tag": tag, "books": count, "avg_reading": avg, "lift_pct": lift}

    top_rows = [row(t, c) for t, c in counter.most_common(top) if c >= min_books]
    by_dim: dict[str, list[dict]] = {}
    for name, cnt in dim_counter.items():
        rows = [row(t, c) for t, c in cnt.most_common(8) if c >= min_books]
        if rows:
            by_dim[name] = rows

    # 完读率：只统计作者自曝了的
    comp = [(b, b.get("completion")) for b in tagged if b.get("completion")]
    completion = []
    if comp:
        vals = sorted(v for _, v in comp)
        completion = [{
            "books": len(comp),
            "median_pct": round(vals[len(vals) // 2] * 100, 1),
            "top": [{"name": b.get("name_raw") or b["id"], "pct": round(v * 100, 1),
                     "reading_wan": b.get("reading_wan")}
                    for b, v in sorted(comp, key=lambda x: -x[1])[:5]],
        }]

    return {
        "total_books": len(books),
        "tagged_books": len(tagged),
        "tags": len(counter),
        "overall_avg_reading": overall,
        "top": top_rows,
        "by_dimension": by_dim,
        "completion": completion,
        "noise_note": f"已过滤作者话术（{len(NOISE)} 类，如「纯手搓」「评分刚出」）",
    }


# ============================================================ 书名
# 书名结构里值得单独看的信号
_STRUCT = [
    ("带副标题（冒号/破折号）", re.compile(r"[：:—]")),
    ("带逗号", re.compile(r"[，,]")),
    ("带问号", re.compile(r"[?？]")),
    ("带感叹号", re.compile(r"[!！]")),
    ("带数字", re.compile(r"[0-9一二三四五六七八九十百千万亿]")),
    ("带「我」", re.compile(r"我")),
]


def _ngrams(title: str, n: int) -> set[str]:
    """书名里长度为 n 的连续中文片段（去重）。

    ★ 先按标点/空格切段，再在段内取窗口。
      不切段的话，「全民求生：我靠…」会切出「求生我」这种跨标点的碎片，
      实测这种碎片能排进 Top 20，看着像结论其实是噪声。
    """
    out: set[str] = set()
    for seg in re.split(r"[^\u4e00-\u9fff0-9]+", title):
        for i in range(max(0, len(seg) - n + 1)):
            out.add(seg[i:i + n])
    return out


def _dedupe_grams(rows: list[dict]) -> list[dict]:
    """去掉重复的切片，只留信息量最大的那个。

    实测三种噪声，都会把 Top 20 搞得没法看：

    1. **跨边界的碎片**：「重生开局」会切出「生开局」，「全民求生」会切出「求生我」。
       判据：一个长词如果**被某个更短的高频词包着**，而那个短词的出现次数明显更多
       （多两成以上），说明长词只是短词两边的延伸，不是独立的词 —— 丢长词。
       例：「我」出现几百次，「求生我」70 次 → 「求生我」是碎片。

    2. **被包含**：「全民领主」出现 6 次时，2-gram 会给出「全民」「民领」「领主」。
       短词没比长词多 → 短词才是碎片，丢短词。

    3. **错位切片**：「全民领」和「民领主」共享中间两个字，是同一个词的两次切片。
       等长、≥3 字、首尾错一位重合 → 只留出现次数多的。

    ★ 处理顺序必须**按出现次数降序**：先让高频的真词进来，再拿它们去否决低频的碎片。
      反过来（按长度降序）会让「生开局」先把「开局」挤掉，方向就错了。
    """
    kept: list[dict] = []
    # 次数相同时先放长词（更具体），再按字面排 —— 否则同一批数据两次跑可能给出不同结果
    for r in sorted(rows, key=lambda x: (-x["books"], -len(x["word"]), x["word"])):
        w = r["word"]
        dup = False
        for k in kept:
            kw = k["word"]
            if len(kw) == len(w):
                if len(w) >= 3 and (w[1:] == kw[:-1] or w[:-1] == kw[1:]):
                    dup = True
                    break
                continue
            short, long_ = (kw, w) if len(kw) < len(w) else (w, kw)
            if short not in long_:
                continue
            short_books = k["books"] if short is kw else r["books"]
            long_books = r["books"] if long_ is w else k["books"]
            # 短词明显更常见 → 长词是跨边界碎片，丢长词
            if long_ is w and short_books >= long_books * 1.2:
                dup = True
                break
            # 短词没比长词多 → 短词是碎片，丢短词
            if short is w and short_books <= long_books * 1.2:
                dup = True
                break
        if not dup:
            kept.append(r)
    return kept


def title_stats(books: list[dict], min_books: int = 5, top: int = 20) -> dict:
    """书名风向标：多长的书名、什么结构、哪些词放进书名平均在读更高。

    ★ 最后一项（`keyword_lift`）是最能直接用的：它告诉你「把哪个词放进书名，
      这本书的在读平均高百分之多少」。只有出现在 ≥`min_books` 本里的词才算，
      样本太少的词一律不报 —— 3 本书撑不起一个结论。
    """
    rows = [b for b in books if b.get("name_raw")]
    if not rows:
        return {"books": 0, "length": [], "structure": [], "keywords": [], "lift": []}

    overall = _avg(_reading(b) for b in rows)

    # 书名长度分布
    buckets: dict[str, list[float]] = {}
    for b in rows:
        n = len(re.sub(r"[^\u4e00-\u9fff0-9]", "", b["name_raw"]))
        if n <= 6:
            key = "1~6 字"
        elif n <= 10:
            key = "7~10 字"
        elif n <= 14:
            key = "11~14 字"
        else:
            key = "15 字以上"
        r = _reading(b)
        if r is not None:
            buckets.setdefault(key, []).append(r)
    order = ["1~6 字", "7~10 字", "11~14 字", "15 字以上"]
    length = [{"range": k, "books": len(buckets[k]), "avg_reading": _avg(buckets[k]),
               "reliable": len(buckets[k]) >= min_books}
              for k in order if buckets.get(k)]

    # 结构特征：带某特征 vs 不带的平均在读
    structure = []
    for label, pat in _STRUCT:
        with_it = [_reading(b) for b in rows if pat.search(b["name_raw"])]
        without = [_reading(b) for b in rows if not pat.search(b["name_raw"])]
        a, b_ = _avg(with_it), _avg(without)
        if len([x for x in with_it if x is not None]) < min_books:
            continue
        structure.append({
            "label": label,
            "books": len([x for x in with_it if x is not None]),
            "avg_reading": a,
            "without_avg": b_,
            "lift_pct": round((a / b_ - 1) * 100, 1) if (a and b_) else None,
        })

    # 高频词（2 字 + 3 字）
    grams: Counter = Counter()
    holders: dict[str, list[float]] = {}
    for b in rows:
        r = _reading(b)
        for n in (2, 3):
            for g in _ngrams(b["name_raw"], n):
                grams[g] += 1
                if r is not None:
                    holders.setdefault(g, []).append(r)

    keywords = _dedupe_grams(
        [{"word": w, "books": c} for w, c in grams.most_common(top * 3) if c >= min_books]
    )[:top]

    lift = []
    for w, c in grams.items():
        if c < min_books:
            continue
        avg = _avg(holders.get(w) or [])
        if avg is None or not overall:
            continue
        lift.append({"word": w, "books": c, "avg_reading": avg,
                     "lift_pct": round((avg / overall - 1) * 100, 1)})
    lift.sort(key=lambda x: (-x["lift_pct"], -x["books"]))
    lift = _dedupe_grams(lift)[:top]

    return {
        "books": len(rows),
        "overall_avg_reading": overall,
        "length": length,
        "structure": structure,
        "keywords": keywords,
        "lift": lift[:top],
        "min_books": min_books,
    }
