"""扫榜选题：番茄分榜聚合 → 题材热度表。

设计口径（沿用 oh-story story-long-scan 的原则）：

1. **单本排名只提供线索，多榜重复模式才支持趋势判断。**
   所以主产出是「题材分布 / 热度 / 字数 / 完结占比 / 多榜重合」，不是逐本抄榜。
2. **番茄书名带字体混淆（PUA 私有区字符）。**
   现在能解：`src/fanqie_font.py` 是番茄的字体偏移表，`_clean` 会先解码再落库。
   解不掉的字符保留 `⟦hex⟧` 占位 —— 表过期时能一眼看出来，不会被悄悄换成错字。
   主键仍然用 `/page/<id>`，不靠书名。
3. **起点有 JS challenge**，命令行拿不到 → 留 `--html` 离线入口。

2026-12-06 实测补的两条（改代码前先看）：

- 榜单页是**服务端渲染，一页固定 10 本**；翻页接口 `/api/rank/category/list` 要过字节的签名，
  实测 `offset=10` 返回空 `book_list`，命令行拿不到。
  → 改抓**两个榜**：`{性别}_2_<分类>`（阅读榜，30 万字以上，代表「现在什么最火」）和
  `{性别}_1_<分类>`（新书榜，30 万字以下，代表「新人还有没有位置」）。两榜各 10 本、
  实测互不重合，并集正好 20 本；顺带得到「同一本书上了两个榜」这个信号，比硬翻页更符合口径。
- 榜单页内嵌 `window.__INITIAL_STATE__.rank.book_list`，里面有字数、连载状态、更新时间、
  简介、榜内位次。它**不是严格 JSON**（会出现 `"pos_category_id":undefined`），
  要先把 JS 的 `undefined` 换成 `null` 再 `json.loads`。
  「在读」只有 HTML 里有，所以两份都要解析，按 `/page/<id>` 合并。
"""
from __future__ import annotations

import argparse
import asyncio
import datetime
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Callable

import httpx

from .fanqie_font import decode as decode_font
from .market_elements import element_matrix, extract_completion, extract_tags, title_stats
from .market_score import score_books, trope_stats

UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
      "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36")
FANQIE_RANK_URL = "https://fanqienovel.com/rank/"
FANQIE_API_URL = "https://fanqienovel.com/api/rank/category/list"
TIMEOUT = 20.0
# 一个分类最多留多少本（阅读榜 10 + 新书榜 10，去重后正好 20）
PER_TAB_LIMIT = 20
CONCURRENCY = 4

# ★ 翻页接口的参数，是从番茄页面自己的 JS（muye_*.js 里的 `ie` 函数）里抄出来的，
#   不是我猜的。2026-12-06 之前一直以为「翻页要过字节签名、拿不到」——那个结论是错的，
#   错在我把参数名写成了 `rank_type`，还漏了 `app_id` 和 `rank_version`。
#   正确参数：app_id=2503 / rank_list_type=3 / rankMold（1=新书榜 2=阅读榜）
#            + 页面内嵌的 rank_version（每份榜单快照一个，不带就返回空列表）
#   实测 offset 0/10/…/90 十页全有数据，每榜 total_num=100，去重后正好 100 本。
API_APP_ID = 2503
API_RANK_LIST_TYPE = 3
PAGE_SIZE = 10
MAX_PAGES = 10          # 每榜上限 10 页 = 100 本（番茄自己写的 total_num）
DEFAULT_DEPTH = 3       # 默认每榜翻 3 页 = 30 本/榜、60 本/分类，约 1 分钟

# 番茄的 URL 口径是 {性别}_{榜类型}_{分类}
GENDERS: dict[int, str] = {1: "男频", 0: "女频"}
# ★ 榜类型：1 = 新书榜（30 万字以下），2 = 阅读榜（30 万字以上）。
# 2026-12-06 实测纠正：一开始按直觉写成 1=阅读榜、2=新书榜，结果两榜的标签全是反的。
# 判定依据是番茄榜单页自己的说明 + 逐本字数：
#   新书榜：30万字以下、已签约未下架、已经开始推荐的且未断更，完结未超过90天
#   阅读榜：30万字以上、已签约未下架、已经开始推荐的
# 实测 /rank/1_1_1014 前 5 本 23.7/28.1/23.2/21.6/18.1 万（全 <30 万），
# /rank/1_2_1014 前 5 本 400/442/426/35/138 万 —— 别凭印象改回去。
RANK_TYPES: dict[str, str] = {"1": "新书榜", "2": "阅读榜"}

_BOOK_BLOCK = re.compile(r'<div class="rank-book-item".*?(?=<div class="rank-book-item"|$)', re.S)
_PAGE_LINK = re.compile(r'href="(/page/\d+)"')
_TITLE = re.compile(r'<div class="title"><a href="(/page/\d+)"[^>]*>([^<]+)</a>')
_READING = re.compile(r"在读[：:]\s*(?:<!--\s*-->)?\s*([\d.]+)万")
_STATUS = re.compile(r'class="book-item-footer-status"[^>]*>([^<]+)<')
_LAST_UPDATE = re.compile(r'book-item-footer-time">(\d{4}-\d{2}-\d{2})')
# 分类 tab：/rank/{性别}_1_{分类} → 名字（只取阅读榜那一套，新书榜的 tab 是同一批分类）
_TAB_LINK = re.compile(r'href="/rank/(\d)_1_(\d+)"[^>]*>([^<]{1,12})<')

_STATE_MARK = "window.__INITIAL_STATE__="
# JS 的 undefined 不是合法 JSON：只替换「值位置」上的，字符串里的不动
_JS_UNDEFINED = re.compile(r'(?<=[:\[,])\s*undefined\s*(?=[,}\]])')


# ============================================================ 解析
def _pua_safe(text: str) -> str:
    """PUA 字符（\\ue000-\\uf8ff）替换成 ⟦hex⟧ 占位，避免写文件时变乱码。"""
    out = []
    for ch in text:
        cp = ord(ch)
        out.append(f"⟦{cp:x}⟧" if 0xE000 <= cp <= 0xF8FF else ch)
    return "".join(out)


def _clean(value: Any) -> str:
    """先解番茄的字体混淆（`fanqie_font`），解不掉的字符标成 ⟦hex⟧ 占位。

    为什么要保留占位：解码表是番茄的字体映射，它一换字体表就过期了。
    过期的表现是**解出别的字**而不是报错，所以解不掉的部分必须看得见 ——
    宁可显示 `⟦e521⟧` 让人知道「这里没解开」，也不能悄悄换成错的字。
    """
    return _pua_safe(decode_font(str(value or "").strip()))


def _to_float(value: Any) -> float | None:
    try:
        num = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    return num if num > 0 else None


def _ts_date(value: Any) -> str:
    """秒级时间戳 → YYYY-MM-DD；解析不了就返回空串。"""
    try:
        ts = int(str(value).strip())
    except (TypeError, ValueError):
        return ""
    if ts <= 0:
        return ""
    return datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d")


def parse_fanqie_rank(html: str, category: str) -> list[dict]:
    """从一段番茄分榜 HTML 里提取书卡（**兜底解析**，内嵌 JSON 解析失败时用）。

    能拿到的只有：书名（PUA 占位）、在读、连载状态、最近更新时间。
    字数与简介要靠 `books_from_state`。
    """
    books: dict[str, dict] = {}
    for block in _BOOK_BLOCK.findall(html):
        m = _PAGE_LINK.search(block)
        if not m:
            continue
        bid = m.group(1)
        title = _TITLE.search(block)
        reading = _READING.search(block)
        status = _STATUS.search(block)
        updated = _LAST_UPDATE.search(block)
        b = books.setdefault(bid, {"id": bid,
                                   "name_raw": _clean(title.group(2)) if title else "",
                                   "categories": []})
        if category not in b["categories"]:
            b["categories"].append(category)
        if reading:
            b["reading_wan"] = float(reading.group(1))
        if status:
            b["status"] = status.group(1).strip()
        if updated:
            b["last_update"] = updated.group(1)
    return list(books.values())[:PER_TAB_LIMIT]


def parse_fanqie_tabs(html: str) -> dict[int, dict[str, str]]:
    """分类 tab：{性别: {分类 id: 名字}}。

    番茄的分类**男女频各一套**（id 会撞车，比如 8 在男频是科幻末世、女频是另一类），
    所以必须按性别分开存，不能拍平成一张表。
    """
    out: dict[int, dict[str, str]] = defaultdict(dict)
    for gender, cid, name in _TAB_LINK.findall(html):
        out[int(gender)].setdefault(cid, name.strip())
    return dict(out)


def extract_initial_state(html: str) -> dict | None:
    """抠出页面内嵌的 `window.__INITIAL_STATE__`（大括号配对 + JS undefined 兜底）。

    解析不了就返回 None —— 调用方会自动退回 HTML 正则解析，不会整页失败。
    """
    pos = html.find(_STATE_MARK)
    if pos < 0:
        return None
    start = html.find("{", pos)
    if start < 0:
        return None

    depth = 0
    in_str = False
    escaped = False
    for index in range(start, len(html)):
        ch = html[index]
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                raw = _JS_UNDEFINED.sub("null", html[start:index + 1])
                try:
                    data = json.loads(raw)
                except json.JSONDecodeError:
                    return None
                return data if isinstance(data, dict) else None
    return None


def books_from_state(state: dict | None, category: str, rank_label: str) -> list[dict]:
    """从内嵌 JSON 里取书目（字数 / 状态 / 更新时间 / 简介 / 榜内位次）。"""
    rank = (state or {}).get("rank") or {}
    out: list[dict] = []
    for row in rank.get("book_list") or []:
        bid = str(row.get("bookId") or "").strip()
        if not bid:
            continue
        words = _to_float(row.get("wordNumber"))
        abstract_full = _clean(row.get("abstract"))
        out.append({
            "id": f"/page/{bid}",
            "name_raw": _clean(row.get("bookName")),
            "categories": [category],
            "ranks": [rank_label],
            "word_wan": round(words / 10000, 1) if words else None,
            # 实测 creationStatus: "1" = 连载中，"0" = 已完结（跟 HTML 里的状态文字逐本对得上）
            "status": "已完结" if str(row.get("creationStatus")) == "0" else "连载中",
            "last_update": _ts_date(row.get("lastChapterUpdateTime")),
            "abstract": abstract_full[:160],
            "tags": extract_tags(abstract_full),
            "completion": extract_completion(abstract_full),
            "pos": row.get("currentPos"),
        })
    return out[:PER_TAB_LIMIT]


def merge_books(html_books: list[dict], state_books: list[dict]) -> list[dict]:
    """同一页的两份解析结果按 `/page/<id>` 合并。

    顺序有讲究：**先 JSON 后 HTML**，让 HTML 的「在读 / 状态 / 更新时间」覆盖 JSON 的，
    因为 JSON 的 `readCount` 恒为 0（实测），HTML 的「在读」才是番茄的热度口径。
    """
    by_id: dict[str, dict] = {}
    for source in (state_books, html_books):
        for row in source:
            cur = by_id.setdefault(row["id"], {"id": row["id"], "categories": [], "ranks": []})
            for key, value in row.items():
                if key in ("id", "categories", "ranks"):
                    continue
                if value not in (None, ""):
                    cur[key] = value
            for cat in row.get("categories") or []:
                if cat not in cur["categories"]:
                    cur["categories"].append(cat)
            for label in row.get("ranks") or []:
                if label not in cur["ranks"]:
                    cur["ranks"].append(label)
    return list(by_id.values())


def books_from_api(rows: list[dict], category: str, rank_label: str) -> list[dict]:
    """把翻页接口返回的书目行转成内部结构。

    ★ 跟 SSR 那份比，接口多给两样关键东西：
      1. `read_count` = **真实在读数**（单位就是「个」，1623360 → 162.3 万）。
         SSR 内嵌 JSON 的 `readCount` 恒为 0，所以老路径得靠 HTML 正则抓「在读」。
      2. `lastChapterTitle`（最新章标题），拆书时能看出作者在写什么。
      另外书名/简介在接口里**同样是 PUA 乱码**，照样要过 `_clean()` 解码。
    """
    out: list[dict] = []
    for row in rows:
        bid = str(row.get("bookId") or "").strip()
        if not bid:
            continue
        words = _to_float(row.get("wordNumber"))
        reads = _to_float(row.get("read_count"))
        # 简介全文只用来抽标签，存库的还是前 160 字 ——
        # 7200 本书存全文会让 books.json 从 9MB 涨到 30MB 以上，页面加载会卡。
        abstract_full = _clean(row.get("abstract"))
        out.append({
            "id": f"/page/{bid}",
            "name_raw": _clean(row.get("bookName")),
            "categories": [category],
            "ranks": [rank_label],
            "word_wan": round(words / 10000, 1) if words else None,
            "reading_wan": round(reads / 10000, 1) if reads else None,
            "status": "已完结" if str(row.get("creationStatus")) == "0" else "连载中",
            "last_update": _ts_date(row.get("lastChapterUpdateTime")),
            "abstract": abstract_full[:160],
            "tags": extract_tags(abstract_full),
            "completion": extract_completion(abstract_full),
            "last_chapter": _clean(row.get("lastChapterTitle")),
            "pos": row.get("currentPos"),
        })
    return out


async def fetch_rank_page(client, gender: int, cid: str, rank_type: str,
                          offset: int, rank_version: str,
                          category: str, rank_label: str) -> list[dict]:
    """取榜单的一页（10 本）。参数见文件头 `API_APP_ID` 那段注释。"""
    resp = await client.get(FANQIE_API_URL, params={
        "app_id": API_APP_ID,
        "rank_list_type": API_RANK_LIST_TYPE,
        # rankMold 跟 URL 里的榜类型是同一套编号：1=新书榜、2=阅读榜
        "rankMold": int(rank_type),
        "offset": offset,
        "limit": PAGE_SIZE,
        "category_id": cid,
        "gender": gender,
        "rank_version": rank_version,
    })
    if resp.status_code != 200:
        raise RuntimeError(f"HTTP {resp.status_code}")
    payload = resp.json()
    if payload.get("code") not in (0, None):
        raise RuntimeError(f"接口返回 code={payload.get('code')} {payload.get('message')}")
    data = payload.get("data") or {}
    return books_from_api(data.get("book_list") or [], category, rank_label)


def parse_qidian_html(html: str) -> list[dict]:
    """离线解析浏览器另存的起点榜单页（模块化留口，实际字段以存档为准）。"""
    rows = re.findall(r'<h2[^>]*><a[^>]*>([^<]+)</a>', html)
    cats = re.findall(r'class="book-img-text"', html)
    return [{"id": f"qidian-{i}", "name_raw": name.strip(), "categories": ["起点离线"],
             "word_wan": None, "status": ""}
            for i, name in enumerate(rows)] if cats or rows else []


# ============================================================ 聚合
def aggregate(books: list[dict]) -> dict:
    """题材分布 / 热度分布 / 字数分布 / 多榜重合。

    ★ 男女频分类名会撞车（两边都有「科幻末世」），所以只扫一个频道时用分类名，
      两个频道都扫时自动加前缀「男频·」「女频·」，避免两行被合并成一行。
    """
    genders = {b.get("gender") for b in books if b.get("gender") is not None}
    show_gender = len(genders) > 1

    def label_for(book: dict, cat: str) -> str:
        gender = book.get("gender")
        if show_gender and gender is not None:
            return f"{GENDERS.get(gender, str(gender))}·{cat}"
        return cat

    cat_count: Counter = Counter()
    cat_reading: dict[str, list[float]] = defaultdict(list)
    cat_words: dict[str, list[float]] = defaultdict(list)
    cat_done: Counter = Counter()
    cat_rank: dict[str, Counter] = defaultdict(Counter)
    cat_meta: dict[str, dict] = {}

    name_of: dict[str, str] = {}
    cat_of: dict[str, set[str]] = defaultdict(set)
    label_of: dict[str, set[str]] = defaultdict(set)

    for b in books:
        cats = list(dict.fromkeys(b.get("categories") or []))
        ranks = list(dict.fromkeys(b.get("ranks") or []))
        name_of.setdefault(b["id"], b.get("name_raw") or "")
        for cat in cats:
            label = label_for(b, cat)
            cat_meta.setdefault(label, {"name": cat, "gender": b.get("gender")})
            cat_count[label] += 1
            if b.get("reading_wan"):
                cat_reading[label].append(float(b["reading_wan"]))
            if b.get("word_wan"):
                cat_words[label].append(float(b["word_wan"]))
            if "完结" in (b.get("status") or ""):
                cat_done[label] += 1
            for rank_label in ranks:
                cat_rank[label][rank_label] += 1
            cat_of[b["id"]].add(label)
            for rank_label in ranks:
                label_of[b["id"]].add(f"{label}·{rank_label}")

    distribution = []
    for cat, count in cat_count.most_common():
        readings = cat_reading[cat]
        words = cat_words[cat]
        distribution.append({
            "category": cat,
            "name": cat_meta[cat]["name"],
            "gender": cat_meta[cat]["gender"],
            "books": count,
            "avg_reading_wan": round(sum(readings) / len(readings), 1) if readings else None,
            "max_reading_wan": round(max(readings), 1) if readings else None,
            "avg_word_wan": round(sum(words) / len(words), 1) if words else None,
            "finished_ratio": round(cat_done[cat] / count, 2) if count else None,
            "ranks": dict(cat_rank[cat]),
        })

    # ★ 按「在读均值」从高到低排，不是按书数。
    # 每个分类都是 20 本，按书数排等于按抓取顺序排 —— 那张表就没法看了（v0.9.0 修）。
    distribution.sort(key=lambda d: (-(d["avg_reading_wan"] or 0), -d["books"], d["category"]))

    multi = {bid: cats for bid, cats in cat_of.items() if len(cats) >= 2}
    overlap = [
        {"id": bid, "name": name_of.get(bid, ""), "labels": sorted(labels)}
        for bid, labels in label_of.items() if len(labels) >= 2
    ]
    overlap.sort(key=lambda item: (-len(item["labels"]), item["id"]))

    return {
        "distribution": distribution,
        "multi_rank_books": multi,
        "overlap_books": overlap,
        "total_books": len(cat_of),
        "total_rows": len(books),
    }


def to_json_safe(agg: dict) -> dict:
    """`multi_rank_books` 的值是 set，转成排好序的 list 才能进 JSON。"""
    out = dict(agg)
    out["multi_rank_books"] = {k: sorted(v) for k, v in (agg.get("multi_rank_books") or {}).items()}
    return out


def render(agg: dict, notes: list[str], picks: list[dict] | None = None,
           trend: dict | None = None) -> str:
    lines = ["# 扫榜 · 题材分布", "",
             "> 榜单头部才有判断价值：每个分类抓「阅读榜」+「新书榜」各 10 本；"
             "单本排名只是线索，重复模式才是趋势。", ""]
    for note in notes:
        lines.append(f"> {note}")
    lines += ["", "| 分类 | 书数 | 在读均值（万） | 在读峰值（万） | 字数均值（万） | 完结占比 | 阅读榜 | 新书榜 |",
              "|---|---:|---:|---:|---:|---:|---:|---:|"]
    for d in agg["distribution"]:
        ranks = d.get("ranks") or {}
        lines.append(
            f"| {d['category']} | {d['books']} | "
            f"{d['avg_reading_wan'] if d['avg_reading_wan'] else '—'} | "
            f"{d['max_reading_wan'] if d['max_reading_wan'] else '—'} | "
            f"{d['avg_word_wan'] if d['avg_word_wan'] else '—'} | "
            f"{d['finished_ratio'] if d['finished_ratio'] is not None else '—'} | "
            f"{ranks.get('阅读榜', 0)} | {ranks.get('新书榜', 0)} |"
        )

    if picks:
        lines += ["", f"## 值得拆的样本（Top {min(10, len(picks))}）", "",
                  "> 按「仿写适合度」打分：体量、在读、更新活跃、题材吸量、套路密度、金手指清晰度。"
                  "**只是排序工具，不能代替你自己翻两章。**", "",
                  "| # | 书名 | 分类 | 分 | 字数（万） | 在读（万） | 状态 |",
                  "|---:|---|---|---:|---:|---:|---|"]
        for index, book in enumerate(picks[:10], 1):
            lines.append(
                f"| {index} | {book.get('name_raw') or book['id']} | "
                f"{(book.get('categories') or ['—'])[0]} | {book.get('score')} | "
                f"{book.get('word_wan') or '—'} | {book.get('reading_wan') or '—'} | "
                f"{book.get('status') or '—'} |"
            )

    if trend and trend.get("prev_id"):
        lines += ["", f"## 跟上一份比（{trend['prev_id']}）"]
        if trend.get("new_books"):
            lines.append("")
            lines.append(f"**新上榜 {len(trend['new_books'])} 本**，前 8：")
            for item in trend["new_books"][:8]:
                lines.append(f"- {item['name']}（{item['category']}·{item['rank']}）")
        if trend.get("gone_books"):
            lines.append("")
            lines.append(f"**掉榜 {len(trend['gone_books'])} 本**，前 8：")
            for item in trend["gone_books"][:8]:
                lines.append(f"- {item['name']}（{item['category']}）")
        moved = [c for c in (trend.get("categories") or []) if c.get("delta_avg")]
        if moved:
            lines += ["", "**题材涨跌**（在读均值）：", ""]
            for item in sorted(moved, key=lambda x: -(x["delta_avg"] or 0))[:10]:
                arrow = "↑" if item["delta_avg"] > 0 else "↓"
                lines.append(f"- {item['category']} {arrow} {abs(item['delta_avg'])} 万"
                             f"（现在 {item['avg_reading']} 万）")

    overlap = agg.get("overlap_books") or []
    lines += ["", f"## 多榜重合（出现在 ≥2 个榜，共 {len(overlap)} 本）"]
    if overlap:
        lines.append("")
        lines.append("> 同一本书同时上了多个分类的榜（或既在阅读榜又在新书榜）= 题材边界模糊、"
                     "读者群有重叠，是最值得拆的样本。")
        lines.append("")
        for item in overlap[:20]:
            lines.append(f"- {item['name'] or item['id']}：{'、'.join(item['labels'])}")
    else:
        lines.append("")
        lines.append("（本次没有书同时出现在两个榜）")

    lines += ["", f"合计去重 {agg['total_books']} 本（原始行 {agg['total_rows']} 条）。"]
    return "\n".join(lines) + "\n"


# ============================================================
#  多日趋势差分
# ============================================================
def find_previous(out_dir: Path) -> Path | None:
    """找同一目录下、比当前这次更早的最近一份快照（按目录名排序，名就是时间戳）。"""
    root = out_dir.parent
    if not root.exists():
        return None
    candidates = [
        p for p in root.iterdir()
        if p.is_dir() and p.name < out_dir.name and (p / "books.json").exists()
    ]
    return max(candidates, key=lambda p: p.name) if candidates else None


def _cat_key(book: dict) -> tuple:
    """趋势对比用的分类键：男女频同名分类不能混在一起。"""
    cats = book.get("categories") or [""]
    return (book.get("gender"), cats[0])


def _pos_limit(meta: dict | None) -> int:
    """这次扫描覆盖到每个榜的第几名（depth 页 × 10 本）。老快照没记 depth 就按 1 页算。"""
    depth = int((meta or {}).get("depth") or 1)
    return max(1, depth) * PAGE_SIZE


def diff_books(prev: list[dict], cur: list[dict], prev_id: str = "",
               prev_meta: dict | None = None, cur_meta: dict | None = None) -> dict:
    """跟上一次快照比：谁新上榜、谁掉榜、各题材在读均值涨跌多少。

    ⚠️ 两次扫描的分类集合可能不一样（比如这次只扫了男频），
       所以只比「两次都有的分类」，新出现的分类单独列在 `new_categories`。

    ★ 两次扫的深度也可能不一样（这次扫到每榜第 100 名、上次只扫到第 10 名）。
      这时候多出来的 90 名当然「上次没有」，全算成新上榜就是假的 ——
      2026-12-06 实测：7211 本里报了 6472 本「新上榜」，纯属样本量变化。
      所以先按「两次都覆盖到的名次」（`min(两次 limit)`）截一遍，再比。
      `pos` 是榜内位次；没有 `pos` 的老数据没法判断，保留不截（不悄悄丢数据）。
    """
    if not prev:
        return {"prev_id": "", "categories": [], "ambiguous": [], "new_books": [], "gone_books": [],
                "new_categories": [], "comparable": False, "pos_limit": 0,
                "prev_limit": 0, "cur_limit": 0}

    prev_limit = _pos_limit(prev_meta)
    cur_limit = _pos_limit(cur_meta)
    limit = min(prev_limit, cur_limit)

    def within(rows: list[dict]) -> list[dict]:
        return [b for b in rows
                if not isinstance(b.get("pos"), int) or b["pos"] <= limit]

    prev = within(prev)
    cur = within(cur)

    prev_by = {b["id"]: b for b in prev}
    cur_by = {b["id"]: b for b in cur}

    def label(book: dict) -> str:
        cats = book.get("categories") or [""]
        gender = book.get("gender")
        prefix = GENDERS.get(gender, "") if gender is not None else ""
        return f"{prefix}·{cats[0]}" if prefix else cats[0]

    def avg_by_cat(rows: list[dict]) -> dict[tuple, float]:
        buckets: dict[tuple, list[float]] = defaultdict(list)
        for b in rows:
            if b.get("reading_wan"):
                buckets[_cat_key(b)].append(float(b["reading_wan"]))
        return {k: sum(v) / len(v) for k, v in buckets.items()}

    prev_avg = avg_by_cat(prev)
    cur_avg = avg_by_cat(cur)

    def match(key: tuple, pool: dict) -> tuple | None:
        """把 `(频道, 分类)` 键对到 pool 里的键上。

        ★ 为什么要兜底：20261206-190423 及更早的快照没记 `gender`（当时只扫男频），
          键是 `(None, 分类)`。严格按元组比会让「分类涨跌」永远 0 条 —— 2026-12-06 实测踩到。
          所以同分类名时按名字匹配；但同名分类在两个频道都出现就不猜，
          宁可漏比一次，也不要把男频的涨跌算到女频头上。
        """
        if key in pool:
            return key
        _, cat = key
        same = [k for k in pool if k[1] == cat]
        return same[0] if len(same) == 1 else None

    # 一个旧键被两个新键同时认领（男女频都有「悬疑脑洞」，旧快照又没记频道）
    # → 分不清这份旧数据是谁的，两边都跳过。宁可少比一条，不能给假涨跌。
    claims: dict[tuple, list[tuple]] = defaultdict(list)
    for key in cur_avg:
        pk = match(key, prev_avg)
        if pk is not None:
            claims[pk].append(key)

    categories = []
    skipped: list[str] = []
    matched_cur: set[tuple] = set()
    for key in cur_avg:
        pk = match(key, prev_avg)
        gender, cat = key
        if pk is None:
            continue
        if len(claims[pk]) > 1:
            skipped.append(f"{GENDERS.get(gender, '')}·{cat}" if gender is not None else cat)
            continue
        matched_cur.add(key)
        categories.append({
            "category": f"{GENDERS.get(gender, '')}·{cat}" if gender is not None else cat,
            "name": cat,
            "gender": gender,
            "avg_reading": round(cur_avg[key], 1),
            "prev_avg_reading": round(prev_avg[pk], 1),
            "delta_avg": round(cur_avg[key] - prev_avg[pk], 1),
        })
    categories.sort(key=lambda x: -abs(x["delta_avg"]))

    # 「新上榜/掉榜」只在**两次都扫过的分类**里算。
    # 否则上次只扫男频、这次扫了男女频，女频的书会被全算成「新上榜」
    # （2026-12-06 实测：378 条里有 300 多条是这么来的）。
    # 注意过滤必须作用在**原始书**上 —— 输出条目里没有 gender/categories，拿它判会全判成不可比。
    comparable_keys = {(c["gender"], c["name"]) for c in categories}

    def comparable(book: dict) -> bool:
        gender = book.get("gender")
        cat = (book.get("categories") or [""])[0]
        if gender is None:  # 老快照没记频道：同名分类唯一时才算可比
            return sum(1 for k in comparable_keys if k[1] == cat) == 1
        return (gender, cat) in comparable_keys

    new_books = [
        {"id": b["id"], "name": b.get("name_raw") or b["id"], "category": label(b),
         "rank": "、".join(b.get("ranks") or []), "reading_wan": b.get("reading_wan")}
        for b in cur if b["id"] not in prev_by and comparable(b)
    ]
    gone_books = [
        {"id": b["id"], "name": b.get("name_raw") or b["id"], "category": label(b)}
        for b in prev if b["id"] not in cur_by and comparable(b)
    ]

    new_categories = [
        {"category": f"{GENDERS.get(g, '')}·{c}" if g is not None else c, "name": c}
        for (g, c) in cur_avg if match((g, c), prev_avg) is None
    ]

    return {
        "prev_id": prev_id,
        "comparable": True,
        "pos_limit": limit,
        "prev_limit": prev_limit,
        "cur_limit": cur_limit,
        "categories": categories,
        "ambiguous": skipped,
        "new_books": new_books,
        "gone_books": gone_books,
        "new_categories": new_categories,
    }


# ============================================================
#  抓取
# ============================================================
async def fetch_categories(gender: int = 1) -> list[dict]:
    """拿某个性别的分类表（页面上的 tab）。

    给设置页的「分类多选」用。番茄的分类名会变（新增/合并），所以不写死在代码里。
    """
    async with httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=True,
                                 headers={"user-agent": UA}) as client:
        seed = await client.get(f"{FANQIE_RANK_URL}{gender}_1_8")
        if seed.status_code != 200:
            raise RuntimeError(f"番茄榜单页不可达（HTTP {seed.status_code}）")
        tabs = parse_fanqie_tabs(seed.text).get(gender) or {}
        if not tabs:
            raise RuntimeError("番茄榜单页解析不出分类 tab（页面结构可能变了）")
        return [{"id": cid, "name": name} for cid, name in tabs.items()]


async def fetch_fanqie(
    genders: tuple[int, ...] | list[int] = (1,),
    categories: list[str] | None = None,
    on_progress: Callable[[int, int, str], None] | None = None,
    depth: int = DEFAULT_DEPTH,
) -> tuple[list[dict], list[str], dict]:
    """抓番茄榜单。

    `categories` 传空 = 该性别的全部分类。`on_progress(已完成, 总数, 当前在抓什么)` 用来喂进度条。
    `depth` = 每个榜翻几页（1 页 10 本，上限 10 页 100 本）。
    返回 (书目行, 注记, 元信息)。单页抓失败只记一笔注记，不影响整体。

    ★ 走的是番茄页面自己用的翻页接口（参数见 `API_APP_ID` 那段注释），
      所以每分类能拿到 `depth × 10 × 2` 本，而不是以前死卡在 20 本。
      接口取不到 `rank_version` 时自动退回老的服务端渲染路径（每分类 20 本），
      宁可少抓也不整轮报错。
    """
    genders = tuple(genders) or (1,)
    depth = max(1, min(MAX_PAGES, int(depth or DEFAULT_DEPTH)))
    wanted = {c.strip() for c in (categories or []) if c.strip()}
    books: list[dict] = []
    notes: list[str] = []
    failures: list[str] = []
    meta: dict[str, Any] = {"genders": list(genders), "categories": {},
                            "ranks": list(RANK_TYPES.values()), "depth": depth}

    async with httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=True,
                                 headers={"user-agent": UA}) as client:
        # 分类表：一个种子页里男女频的 tab 都有，一次拿全
        seed = await client.get(FANQIE_RANK_URL + "1_1_8")
        if seed.status_code != 200:
            raise RuntimeError(f"番茄榜单页不可达（HTTP {seed.status_code}）")
        tab_map = parse_fanqie_tabs(seed.text)
        if not tab_map:
            raise RuntimeError("番茄榜单页解析不出分类 tab（页面结构可能变了）")
        seed_rank = (extract_initial_state(seed.text) or {}).get("rank") or {}
        rank_version = str(seed_rank.get("rankVersion") or "").strip()
        meta["rank_version"] = rank_version

        tasks: list[tuple[int, str, str, str]] = []
        for gender in genders:
            cats = tab_map.get(gender) or {}
            if not cats:
                notes.append(f"{GENDERS.get(gender, gender)}：没解析到分类，跳过。")
                continue
            # 过滤条件三种写法都认：
            #   `1:1014`  频道:分类id —— 界面用这个，男女频同名分类不会串（两边都有「科幻末世」）
            #   `都市高武` 分类名 —— 命令行 --tabs 用这个，够方便
            #   `1014`    分类 id
            picked = {
                cid: name for cid, name in cats.items()
                if not wanted or f"{gender}:{cid}" in wanted or name in wanted or cid in wanted
            }
            if wanted and not picked:
                continue
            meta["categories"][GENDERS.get(gender, str(gender))] = list(picked.values())
            for cid, name in picked.items():
                for rank_type, rank_label in RANK_TYPES.items():
                    tasks.append((gender, cid, name, rank_type))

        if not tasks:
            raise RuntimeError("没有可扫的分类（检查分类名是否写对）")

        use_api = bool(rank_version)
        pages = depth if use_api else 1
        total = len(tasks) * pages
        done = 0
        sem = asyncio.Semaphore(CONCURRENCY)

        async def one(gender: int, cid: str, name: str, rank_type: str) -> None:
            nonlocal done
            label = RANK_TYPES[rank_type]
            rows: list[dict] = []
            for page in range(pages):
                async with sem:
                    try:
                        if use_api:
                            got = await fetch_rank_page(
                                client, gender, cid, rank_type,
                                page * PAGE_SIZE, rank_version, name, label)
                        else:
                            got = await _ssr_page(client, gender, cid, rank_type, name, label)
                        if not got:
                            # 翻到空页就是到底了（total_num 只有 100），不算失败
                            if page == 0:
                                failures.append(f"{name}·{label}(空页)")
                            break
                        rows.extend(got)
                    except Exception as exc:  # 单页失败不拖垮整轮
                        failures.append(f"{name}·{label}第{page + 1}页({type(exc).__name__})")
                    finally:
                        done += 1
                        if on_progress:
                            on_progress(done, total, f"{name} · {label} · 第{page + 1}页")
            # 频道要记在书上：男女频有同名分类（两边都有「科幻末世」），
            # 不记频道的话聚合时会把两边的书合成一行。
            for row in rows:
                row["gender"] = gender
            books.extend(rows)

        await asyncio.gather(*(one(g, cid, name, rt) for g, cid, name, rt in tasks))

    names = "、".join(GENDERS.get(g, str(g)) for g in genders)
    if use_api:
        notes.append(f"番茄（{names}）：走榜单翻页接口，每榜取前 {depth} 页（{depth * PAGE_SIZE} 本），"
                     f"两个榜合计最多 {depth * PAGE_SIZE * 2} 本/分类。"
                     f"在读取接口的 `read_count`，跟页面显示的「在读」是同一个口径。")
    else:
        notes.append(f"番茄（{names}）：**没取到榜单版本号，已退回老路径**（每分类只能拿 20 本）。"
                     f"若长期这样，说明番茄改版了，需要重新核对接口参数。")
    notes.append("书名已按番茄的字体偏移表解码成汉字；若某条还带 ⟦…⟧，"
                 "说明番茄换了字体、解码表没跟上，那部分原样保留。")
    notes.append("起点：命令行被 JS challenge 拦截（202 拦截页），本次未取到；"
                 "可在浏览器打开起点榜单另存 HTML 后用 --html 离线解析。")
    if failures:
        notes.append(f"抓取失败 {len(failures)} 页：{'、'.join(failures[:8])}"
                     + ("…" if len(failures) > 8 else ""))
    meta["failed"] = failures
    return books, notes, meta


async def _ssr_page(client, gender: int, cid: str, rank_type: str,
                    name: str, label: str) -> list[dict]:
    """兜底路径：抓服务端渲染的榜单页（每榜只有前 10 本）。

    接口参数一旦失效（番茄改版），至少还能出 20 本/分类，不至于整轮报错。
    """
    resp = await client.get(f"{FANQIE_RANK_URL}{gender}_{rank_type}_{cid}")
    if resp.status_code != 200:
        raise RuntimeError(f"HTTP {resp.status_code}")
    state = extract_initial_state(resp.text)
    state_rows = books_from_state(state, name, label)
    html_rows = parse_fanqie_rank(resp.text, name)
    rows = merge_books(html_rows, state_rows)
    if not rows:
        raise RuntimeError("页面结构变了")
    return rows


def write_outputs(books: list[dict], notes: list[str], out_dir: Path, meta: dict) -> dict:
    """把结果落盘：books.json（给程序）+ 题材分布.md（给人看）。

    落盘前做两件事（都是 2026-12-06 加的）：
    1. **跟上一份快照对比** —— 谁新上榜、谁掉榜、哪个题材涨了。
       没有上一份就跳过（`trend.prev_id` 为空），不报错。
    2. **给每本打「仿写适合度」分** —— 见 `market_score.py`。
    """
    if not books:
        raise RuntimeError("没有抓到任何书目")

    today = datetime.date.today().isoformat()
    prev_path = find_previous(out_dir)
    prev_books: list[dict] = []
    prev_meta: dict = {}
    if prev_path:
        try:
            prev_payload = json.loads((prev_path / "books.json").read_text(encoding="utf-8"))
            prev_books = prev_payload.get("books") or []
            prev_meta = prev_payload.get("meta") or {}
        except (OSError, json.JSONDecodeError):
            prev_books = []
    trend = diff_books(prev_books, books, prev_path.name if prev_path else "",
                       prev_meta=prev_meta, cur_meta=meta)

    # 打分（原地写回 score / s_* 字段），seen_before 用来给「连续在榜」加分
    scored = score_books(books, today, {b["id"] for b in prev_books})
    # 候选书单：非虚构（出版实操类）剔掉 —— 它们没有人物和情节线，拆不出东西
    picks = [b for b in scored if not b.get("nonfiction")][:30]

    agg = aggregate(books)
    safe = to_json_safe(agg)
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "books": books,
        "aggregate": safe,
        "picks": picks,
        "trend": trend,
        "tropes": trope_stats(books),
        "elements": element_matrix(books),
        "titles": title_stats(books),
        "notes": notes,
        "meta": {**meta, "scanned_at": datetime.datetime.now().isoformat(timespec="seconds")},
    }
    (out_dir / "books.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    text = render(agg, notes, picks, trend)
    (out_dir / "题材分布.md").write_text(text, encoding="utf-8")
    return {"dir": str(out_dir), "aggregate": safe, "markdown": text, "picks": picks,
            "trend": trend, "tropes": payload["tropes"],
            "elements": payload["elements"], "titles": payload["titles"],
            "books": books, "notes": notes, "count": len(books)}


def scan_sync(
    out_dir: Path,
    genders: tuple[int, ...] | list[int] = (1,),
    categories: list[str] | None = None,
    depth: int = DEFAULT_DEPTH,
) -> dict:
    """命令行用的同步入口（API 那边直接 await fetch_fanqie + write_outputs）。"""
    books, notes, meta = asyncio.run(fetch_fanqie(genders, categories, depth=depth))
    return write_outputs(books, notes, out_dir, meta)


def main() -> None:
    ap = argparse.ArgumentParser(description="扫榜选题：题材分布 / 热度 / 字数 / 多榜重合")
    ap.add_argument("--tabs", help="只扫这些分类（逗号分隔，如 都市脑洞,玄幻脑洞）")
    ap.add_argument("--gender", default="1", help="性别：1=男频（默认），0=女频，all=两个都扫")
    ap.add_argument("--depth", type=int, default=DEFAULT_DEPTH,
                    help=f"每个榜翻几页（1 页 10 本，上限 {MAX_PAGES} 页；默认 {DEFAULT_DEPTH}）")
    ap.add_argument("--html", help="离线解析浏览器另存的起点榜单 HTML（可多个，逗号分隔）")
    ap.add_argument("--out", help="输出目录（默认 扫榜/{YYYYMMDD}/，相对当前目录）")
    args = ap.parse_args()

    out_dir = Path(args.out) if args.out else Path("扫榜") / datetime.date.today().strftime("%Y%m%d")
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.html:
        books: list[dict] = []
        for f in args.html.split(","):
            p = Path(f.strip())
            if not p.exists():
                print(f"跳过不存在的离线文件：{p}")
                continue
            books.extend(parse_qidian_html(p.read_text(encoding="utf-8", errors="ignore")))
        notes = [f"起点离线解析：{len(books)} 本（字段以存档页为准）。"]
        result = write_outputs(books, notes, out_dir, {"genders": [], "categories": {}})
    else:
        genders = (1, 0) if args.gender == "all" else (int(args.gender),)
        cats = [t.strip() for t in args.tabs.split(",")] if args.tabs else None
        result = scan_sync(out_dir, genders, cats, depth=args.depth)

    top = result["aggregate"]["distribution"][:5]
    print(f"已写入 {result['dir']}/题材分布.md 与 books.json（{result['count']} 行）")
    print("头部分类：" + "、".join(f"{d['category']}({d['books']}本)" for d in top))


if __name__ == "__main__":
    main()
