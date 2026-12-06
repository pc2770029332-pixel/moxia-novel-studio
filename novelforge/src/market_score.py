"""仿写选书评分：给每本书算一个「值不值得拆着学」的分。

★ 模型来源：WindXRan/fanqie-radar（MIT 许可）的 `scoring.py`
  https://github.com/WindXRan/fanqie-radar/blob/HEAD/src/fanqie_index/scoring.py
  它把评分拆成两套，因为「男频连载」和「女频完结短书」根本不是一种生意：
    - **连载母本**：看体量（够不够拆）、在读、更新活不活跃、题材吸量、套路密度、金手指清晰度
    - **完结短书**：看完结度、体量适配（别太长）、在读、题材吸量、套路密度、金手指清晰度
  本项目按 `status` 自动选模型，分数与各维度分都写进书目里，页面上能摊开看。

★ 我们改了它一处：它用**章节数**当体量，因为它的采集器拿不到字数；我们有 `wordNumber`，
  所以直接用**字数（万）**，并按 2250 字/章把它的章节阈值折算过来：
  70/90/220/450 章 → 15.75/20.25/49.5/101 万字。

⚠️ 这是**排序工具**，不是判决。它只说明「按榜单信号看，这本的骨架更值得拆」，
   不能代替你自己翻两章。分数相近的书，差别没有意义。
"""
from __future__ import annotations

import math
from collections import Counter, defaultdict

# ── 体量阈值（万字）：由 70/90/220/450 章 × 2250 字/章 折算 ──
W_LO, W_BEST_LO, W_BEST_HI, W_HI = 15.75, 20.25, 49.5, 101.0
# 连载母本：越厚越值钱（跟短书相反）
W_SERIAL_LO, W_SERIAL_BEST = 49.5, 101.0

# 套路词表：简介里命中越多，说明骨架越清晰、越容易拆
TROPE = [
    "穿越", "重生", "快穿", "系统", "豪门", "总裁", "替身", "假千金", "联姻", "契约",
    "萌宝", "穿成", "种田", "经商", "发家", "年代", "七零", "军婚", "战神", "赘婿",
    "修真", "修仙", "王妃", "世子", "侯爷", "太子", "宫", "嫡女", "庶女", "虐渣",
    "白月光", "团宠", "万人迷", "马甲", "大佬", "病娇", "偏执", "强制", "开局",
    "签到", "无敌", "升级", "末世", "废柴", "逆袭", "打脸", "复仇", "闪婚",
    "先婚后爱", "带娃", "隐婚", "破镜重圆", "娱乐圈", "直播", "美食", "外卖",
    "玄学", "悬疑", "刑侦", "灵异", "星际", "兽世", "基建", "神豪", "神医",
    "摄政", "女帝", "冲喜", "换亲", "追妻", "火葬场", "双洁", "甜宠", "宠妻",
    "高武", "武道", "异能", "龙国", "华夏", "灵根", "宗门", "洪荒", "长生",
]

# 金手指词表：命中 1~2 种最清楚（好仿），0 种或 3 种以上都降分
GOLDEN_FINGER = [
    "系统", "穿书", "快穿", "重生", "穿越", "读心术", "听心声", "直播", "签到", "无敌",
    "升级", "金手指", "马甲", "神豪", "神医", "囤物资", "规则怪谈", "聊天群", "卡牌",
    "弹幕", "玄学", "鉴宝", "种田", "基建", "御兽", "错位系统", "无系统", "苟道",
    "倒计时", "天幕", "绑定", "空间", "商城", "兑换", "异能", "预知",
]

# 非虚构识别：番茄榜单里混着出版类实操书（运营教程、行业分析），没有人物和情节线，
# 拆不出结构参照，进候选池纯属污染。
NONFIC_TITLE = ("一本通", "步法", "7步", "心法", "秘笈", "攻略", "指南", "宝典",
                "手册", "教程", "实战", "运营", "营销", "管理学", "创业", "开店",
                "进化逻辑", "成长逻辑", "之道", "法则", "图解", "入门", "进阶",
                "全书", "解读", "案例", "白皮书", "方法论", "商学")
NONFIC_ABS = ("本书", "该书", "全书", "作者在", "读者", "章节", "内容分为",
              "实操", "干货", "方法论", "案例分析", "行业", "企业", "市场份额",
              "数据分析", "经验总结", "讲解", "教你", "帮助你", "出版", "编著",
              "本书的内容", "为您进行解答", "一一为", "系统性图书", "从业者")
FICTION_ABS = ("系统", "宿主", "重生", "穿越", "金手指", "打脸", "恭喜宿主",
               "我竟然", "没想到", "醒来", "前世", "退婚", "废物", "老祖",
               "修为", "冷笑", "咬牙", "他说", "她说", "剧情", "主角")

DONE = ("已完结", "完结")


def is_nonfiction(book: dict) -> tuple[bool, str]:
    """是不是出版实操类（非虚构）。返回 (是否非虚构, 证据)。

    书名信号权重 2、简介信号 1、小说反信号按 1 抵扣，阈值 3。
    """
    title = book.get("name_raw") or ""
    abstract = book.get("abstract") or ""
    hit_t = [k for k in NONFIC_TITLE if k in title]
    hit_a = [k for k in NONFIC_ABS if k in abstract]
    hit_f = [k for k in FICTION_ABS if k in abstract]
    score = len(hit_t) * 2 + len(hit_a) - len(hit_f)
    return score >= 3, "/".join(hit_t + hit_a[:3]) or "-"


# ============================================================ 各维度
def score_words(words_wan: float, serial: bool) -> float:
    """体量适配。连载：越厚越好（50 万起步、100 万满分）；完结短书：20~50 万最合适。"""
    if not words_wan or words_wan <= 0:
        return 30.0
    if serial:
        if words_wan >= W_SERIAL_BEST:
            return 100.0
        if words_wan <= W_SERIAL_LO:
            return 30 + 70 * max(0.0, words_wan - 20) / (W_SERIAL_LO - 20)
        return 70 + 30 * (words_wan - W_SERIAL_LO) / (W_SERIAL_BEST - W_SERIAL_LO)

    if W_BEST_LO <= words_wan <= W_BEST_HI:
        return 100.0
    if words_wan < W_BEST_LO:
        if words_wan < W_LO:
            return 25.0
        return 40 + 60 * (words_wan - W_LO) / (W_BEST_LO - W_LO)
    if words_wan > W_HI:
        return 15.0
    return 100 - 70 * (words_wan - W_BEST_HI) / (W_HI - W_BEST_HI)


def score_reads(reads_wan: float, reads_max: float) -> float:
    """单本热度：对数归一，免得头部一本把所有人压成 0 分。"""
    if not reads_wan or reads_wan <= 0 or reads_max <= 0:
        return 20.0
    return 100 * math.log10(1 + reads_wan) / math.log10(1 + reads_max)


def score_update(last_update: str, today: str) -> float:
    """更新活跃度：7 天内满分；超 30 天大概率弃坑。"""
    import datetime

    def parse(s: str):
        try:
            return datetime.date.fromisoformat((s or "").strip())
        except ValueError:
            return None

    last, now = parse(last_update), parse(today)
    if not last or not now:
        return 60.0
    age = (now - last).days
    if age <= 7:
        return 100.0
    if age <= 30:
        return max(40.0, 100 - (age - 7) * 2.4)
    return 25.0


def score_trope(abstract: str) -> float:
    """套路密度：命中 6 个及以上满分。"""
    if not abstract:
        return 20.0
    return min(100.0, 20 + sum(1 for k in TROPE if k in abstract) * 14)


def score_golden(abstract: str) -> float:
    """金手指清晰度：1~2 种最好仿；0 种看不清机制；3 种以上堆叠难拆。"""
    if not abstract:
        return 20.0
    n = sum(1 for k in GOLDEN_FINGER if k in abstract)
    if n == 0:
        return 25.0
    if n <= 2:
        return 100.0
    return max(30.0, 100 - (n - 2) * 25)


def category_heat(books: list[dict]) -> dict[tuple, float]:
    """题材吸量指数（0~100）：在读总量对数归一 × 样本量折扣 × 新书榜占比加成。

    这是「这个题材现在有多吃香」，同一分类的书共享这个分。

    ★ 键是 `(gender, 分类名)`，不是分类名。男频和女频有同名分类（两边都有「科幻末世」
      「悬疑脑洞」），只按名字聚合会把两个完全不同的市场合成一个。

    ★ 2026-12-06 修：原来写的是 `nf = min(2.0, n/10)`，n=20 本时 nf 恒为 2，
      于是这一项最高能到 100×2×1.15=230 —— 而调用方按 0~100 的权重算总分，
      结果 740 本书里前 30 名全部被顶到 100 分封顶，排序等于失效。
      现在 nf 上限 1（不足 10 本才打折），并除以 nw 的理论上限 1.3，
      让结果真正落在 0~100，靠截断兜底而不是靠截断排序。
    """
    agg: dict[tuple, dict] = defaultdict(lambda: {"n": 0, "reads": 0.0, "new": 0})
    for b in books:
        gender = b.get("gender")
        for cat in (b.get("categories") or []):
            a = agg[(gender, cat)]
            a["n"] += 1
            a["reads"] += max(0.0, float(b.get("reading_wan") or 0))
            if "新书榜" in (b.get("ranks") or []):
                a["new"] += 1
    if not agg:
        return {}
    reads_max = max(a["reads"] for a in agg.values()) or 1.0
    nw_max = 1.3  # nw 的理论上限（全部是新书榜）
    heat: dict[tuple, float] = {}
    for key, a in agg.items():
        if a["n"] == 0:
            continue
        nf = min(1.0, a["n"] / 10.0)
        rf = math.log10(1 + a["reads"]) / math.log10(1 + reads_max)
        nw = 1 + 0.3 * a["new"] / a["n"]
        heat[key] = round(min(100.0, 100 * nf * rf * nw / nw_max), 1)
    return heat


def _median(values: list[float], fallback: float = 50.0) -> float:
    vals = sorted(v for v in values if v is not None)
    return vals[len(vals) // 2] if vals else fallback


# ============================================================ 主入口
def score_books(books: list[dict], today: str, seen_before: set[str] | None = None) -> list[dict]:
    """给每本书打分（原地写回 `score` 等字段），返回按分数降序的副本。

    `seen_before` 是上一份快照里出现过的书 id —— 有它才能给「连续在榜」加分。
    """
    if not books:
        return []
    seen_before = seen_before or set()
    heat = category_heat(books)
    reads_max = max((float(b.get("reading_wan") or 0) for b in books), default=1.0)
    heat_mid = _median(list(heat.values()))
    reads_mid = _median([score_reads(float(b.get("reading_wan") or 0), reads_max)
                         for b in books if b.get("reading_wan")])

    for b in books:
        serial = "完结" not in (b.get("status") or "")
        abstract = b.get("abstract") or ""
        s_words = score_words(float(b.get("word_wan") or 0), serial)
        s_reads = score_reads(float(b.get("reading_wan") or 0), reads_max) \
            if b.get("reading_wan") else reads_mid
        s_heat = heat.get((b.get("gender"), (b.get("categories") or [""])[0]), heat_mid)
        s_trope = score_trope(abstract)
        s_gold = score_golden(abstract)
        s_update = score_update(b.get("last_update") or "", today)

        if serial:
            # 连载母本：体量 25 / 在读 25 / 更新 15 / 题材 15 / 套路 10 / 金手指 10
            total = (s_words * 0.25 + s_reads * 0.25 + s_update * 0.15
                     + s_heat * 0.15 + s_trope * 0.10 + s_gold * 0.10)
            model = "连载母本"
        else:
            # 完结短书：完结度 20 / 体量 20 / 在读 15 / 题材 15 / 套路 15 / 金手指 15
            total = (100 * 0.20 + s_words * 0.20 + s_reads * 0.15
                     + s_heat * 0.15 + s_trope * 0.15 + s_gold * 0.15)
            model = "完结短书"

        # 加成：新书榜（近期起量）＋连续在榜（套路耐看）
        bonus = 0.0
        if "新书榜" in (b.get("ranks") or []):
            bonus += 6
        if b["id"] in seen_before:
            bonus += 2

        b["score"] = round(min(100.0, total + bonus), 1)
        b["score_model"] = model
        b["score_bonus"] = round(bonus, 1)
        b["s_words"] = round(s_words)
        b["s_reads"] = round(s_reads)
        b["s_update"] = round(s_update)
        b["s_heat"] = round(s_heat)
        b["s_trope"] = round(s_trope)
        b["s_gold"] = round(s_gold)
        b["trope_hits"] = sum(1 for k in TROPE if k in abstract)
        b["gf_hits"] = sum(1 for k in GOLDEN_FINGER if k in abstract)
        b["nonfiction"] = is_nonfiction(b)[0]

    return sorted(books, key=lambda x: -x["score"])


def trope_stats(books: list[dict], top: int = 15) -> list[dict]:
    """书名里的套路词频次 —— 「现在流行什么标题」。"""
    counter: Counter = Counter()
    for b in books:
        title = b.get("name_raw") or ""
        for word in TROPE:
            if word in title:
                counter[word] += 1
    return [{"word": w, "count": c} for w, c in counter.most_common(top)]
