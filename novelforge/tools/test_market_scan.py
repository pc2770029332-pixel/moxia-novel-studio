#!/usr/bin/env python3
"""A6 扫榜的单测（离线 HTML，不真调网）。"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

_spec = importlib.util.spec_from_file_location("market_scan", Path(__file__).parent / "market_scan.py")
ms = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ms)

PASS = 0


def ok(cond: bool, name: str) -> None:
    global PASS
    if not cond:
        raise AssertionError(name)
    PASS += 1
    print(f"  ✅ {name}")


HTML = """
<div class="muye-rank-book-list">
<div class="rank-book-item"><div class="book-item-index"><h1>01</h1></div>
<div class="book-cover"><img alt="封面"/></div>
<div class="book-item-text"><div class="title"><a href="/page/111" class="font-x">\ue4c2诡异物语</a></div>
<div class="author"><a href="/author-page/1"><span class="font-x">\ue3e9某作者</span></a></div></div>
<div class="book-item-footer"><span class="book-item-footer-status">连载中</span>
<span class="book-item-count">在读：<!-- -->68.6万</span>
<span class="book-item-footer-time">2026-11-29</span></div></div>
<div class="rank-book-item"><div class="book-item-index"><h1>02</h1></div>
<div class="book-item-text"><div class="title"><a href="/page/222" class="font-x">正常名字</a></div>
<div class="book-item-footer"><span class="book-item-footer-status">已完结</span>
<span class="book-item-count">在读：<!-- -->12.3万</span></div></div></div>
</div>
"""


def main() -> None:
    print("== A6 扫榜 ==")
    books = ms.parse_fanqie_rank(HTML, "都市脑洞")
    ok(len(books) == 2, f"两本书都解析出来（实际 {len(books)}）")
    b1 = next(b for b in books if b["id"] == "/page/111")
    ok(b1["reading_wan"] == 68.6 and b1["status"] == "连载中" and b1["last_update"] == "2026-11-29", "在读/状态/更新时间")
    ok("诡异物语" in b1["name_raw"] and "⟦" not in b1["name_raw"], "PUA 书名已解码成汉字")
    ok(ms.decode_font("\ue000") == "\ue000", "解码表外的字符原样返回（不瞎猜）")
    b2 = next(b for b in books if b["id"] == "/page/222")
    ok(b2["status"] == "已完结" and "⟦" not in b2["name_raw"], "无混淆书名原样")
    # 多榜重合
    b2["categories"].append("都市日常")
    agg = ms.aggregate(books)
    ok(agg["total_books"] == 2 and "/page/222" in agg["multi_rank_books"], "多榜重合识别")
    ok(agg["distribution"][0]["category"] in ("都市脑洞", "都市日常"), "题材分布排序")
    # 渲染不炸
    md = ms.render(agg, ["测试注记"])
    ok("题材分布" in md and "多榜重合" in md, "报告渲染")
    # 起点 HTML 离线解析
    qh = '<h2><a href="//a.qidian.com">书名甲</a></h2><h2><a href="#">书名乙</a></h2>'
    rows = ms.parse_qidian_html(qh)
    ok(len(rows) == 2 and rows[0]["name_raw"] == "书名甲", "起点离线解析")
    # 榜类型对应关系：番茄 URL 里 1 = 新书榜（30 万字以下）、2 = 阅读榜。
    # 这两个标签曾经写反过（2026-12-06 实测纠正），留一条断言钉死。
    ok(ms.RANK_TYPES.get("1") == "新书榜" and ms.RANK_TYPES.get("2") == "阅读榜",
       "榜类型 1=新书榜 / 2=阅读榜")

    # ── 2026-12-06 修的三个 bug，各留一条断言 ──────────────────────
    from src.market_score import category_heat, score_books

    # (1) 题材热度必须落在 0~100。原来 nf 上限写成 2.0，能算出 184 分，
    #     把总分顶到 100 封顶，740 本书里前 30 名全是 100 分，排序失效。
    sample = [
        {"id": f"/page/{i}", "name_raw": f"书名{i}", "gender": 1,
         "categories": ["悬疑脑洞"], "ranks": ["阅读榜"], "reading_wan": 50.0,
         "word_wan": 120.0, "status": "连载中", "abstract": "重生+系统", "last_update": "2026-12-06"}
        for i in range(20)
    ]
    heat = category_heat(sample)
    ok(all(0 <= v <= 100 for v in heat.values()), f"题材热度落在 0~100（实际 {max(heat.values())}）")

    # (2) 同名分类不能跨频道合并：男频/女频都有「科幻末世」，键必须是 (频道, 分类)
    mixed = sample[:10] + [dict(b, gender=0, id=b["id"] + "-f") for b in sample[:10]]
    ok(len(category_heat(mixed)) == 2, "同名分类按频道分开算热度")

    # (3) 评分不能全员封顶：20 本同分的话「值得拆的样本」等于没排序
    scored = score_books([dict(b) for b in sample], "2026-12-06")
    ok(sum(1 for b in scored if b["score"] >= 100.0) == 0, "评分不会全员顶到 100")

    # (4) 趋势：旧快照没记 gender 时按分类名兜底；但同名分类两个频道都出现就不猜
    def bk(i, cat, gender, reads):
        return {"id": f"/page/{i}", "name_raw": f"书{i}", "gender": gender,
                "categories": [cat], "ranks": [], "reading_wan": reads}

    prev_old = [bk(1, "东方仙侠", None, 20.0), bk(2, "悬疑脑洞", None, 90.0)]
    cur_new = [bk(1, "东方仙侠", 1, 22.0), bk(2, "悬疑脑洞", 1, 91.0),
               bk(3, "悬疑脑洞", 0, 10.0)]
    tr = ms.diff_books(prev_old, cur_new, "prev")
    cats = {c["category"]: c["delta_avg"] for c in tr["categories"]}
    ok(cats.get("男频·东方仙侠") == 2.0, "趋势：旧快照没频道时按分类名兜底")
    ok("女频·悬疑脑洞" not in cats, "趋势：同名分类分不清频道时不瞎比（不给假涨跌）")
    ok(len(tr["ambiguous"]) == 2, f"趋势：歧义分类被列出（实际 {len(tr['ambiguous'])}）")

    # (5) 翻页接口的字段映射：`read_count` 是在读（个），要换算成万
    api_rows = [{
        "bookId": "123", "bookName": "\ue4c2诡异物语", "wordNumber": "1623360",
        "read_count": "1623360", "creationStatus": "0",
        "lastChapterUpdateTime": "1796550009", "abstract": "重生+系统",
        "lastChapterTitle": "第1508章 王国老臣", "currentPos": 7,
    }]
    got = ms.books_from_api(api_rows, "都市高武", "阅读榜")
    ok(len(got) == 1 and got[0]["id"] == "/page/123", "接口书目：id 拼接")
    ok(got[0]["reading_wan"] == 162.3, f"接口书目：read_count 换算成万（实际 {got[0]['reading_wan']}）")
    ok(got[0]["word_wan"] == 162.3, "接口书目：字数换算成万")
    ok(got[0]["status"] == "已完结", "接口书目：creationStatus 0=已完结")
    ok("⟦" not in got[0]["name_raw"] and "诡异" in got[0]["name_raw"], "接口书目：书名同样要解码")
    ok(got[0]["last_chapter"] == "第1508章 王国老臣", "接口书目：带上最新章标题")

    # (6) 深度不同时不能把「多扫出来的」全算成新上榜
    def bk2(i, cat, gender, pos):
        return {"id": f"/page/{i}", "name_raw": f"书{i}", "gender": gender,
                "categories": [cat], "ranks": ["阅读榜"], "reading_wan": 10.0, "pos": pos}

    prev_deep = [bk2(i, "东方仙侠", 1, i) for i in range(1, 11)]          # 上次只扫到第 10 名
    cur_deep = prev_deep + [bk2(i, "东方仙侠", 1, i) for i in range(11, 101)]  # 这次扫到第 100 名
    tr2 = ms.diff_books(prev_deep, cur_deep, "p",
                        prev_meta={"depth": 1}, cur_meta={"depth": 10})
    ok(tr2["pos_limit"] == 10, f"趋势：按两次共同覆盖的名次截取（实际 {tr2['pos_limit']}）")
    ok(len(tr2["new_books"]) == 0, f"趋势：多扫出来的 90 名不算新上榜（实际 {len(tr2['new_books'])}）")

    # (7) 上次只扫男频时，女频的书不能被算成「新上榜」
    prev_male = [bk2(i, "悬疑脑洞", 1, i) for i in range(1, 6)]
    cur_both = prev_male + [bk2(100 + i, "悬疑脑洞", 0, i) for i in range(1, 6)]
    tr3 = ms.diff_books(prev_male, cur_both, "p",
                        prev_meta={"depth": 1}, cur_meta={"depth": 1})
    ok(len(tr3["new_books"]) == 0,
       f"趋势：上次没扫的频道不算新上榜（实际 {len(tr3['new_books'])}）")

    # ── 元素风向标 / 书名风向标（2026-12-06 新增）──
    from src.market_elements import (classify, element_matrix, extract_completion,
                                     extract_tags, title_stats)

    tags = extract_tags("【都市高武+无敌+多女主】【纯手搓】【评分刚出】正文正文")
    ok(tags == ["都市高武", "无敌", "多女主"], f"简介标签：切【】并按+拆开（实际 {tags}）")
    ok("纯手搓" not in tags and "评分刚出" not in tags, "简介标签：作者话术被过滤")
    ok(extract_tags("【爽文+爽文】") == ["爽文"], "简介标签：去重")
    ok(extract_tags("【无CP】") == extract_tags("【无cp】"), "简介标签：英文大小写归一（无CP = 无cp）")

    ok(extract_completion("刚出评分，10万字完读30%+") == 0.3, "完读率：30% → 0.30")
    ok(extract_completion("十万完读39.02%") == 0.39, "完读率：带小数（保留 3 位）")
    ok(extract_completion("没有这个数据") is None, "完读率：没写就返回 None")

    ok(classify("多女主") == "感情线", "归类：多女主→感情线（不能归成身份）")
    ok(classify("无系统") == "金手指", "归类：无系统→金手指")
    ok(classify("西幻") == "舞台/身份", "归类：西幻→舞台（原来掉进「其他」）")
    ok(classify("完全不认识的词") == "其他", "归类：认不出→其他")

    def mb(name, tags_, reading):
        return {"id": "/p/" + name, "name_raw": name, "tags": tags_, "reading_wan": reading}

    el = element_matrix([mb("甲", ["高武"], 100.0), mb("乙", ["高武"], 60.0),
                         mb("丙", ["多女主"], 20.0), mb("丁", [], 20.0)], min_books=2)
    ok(el["tagged_books"] == 3, "元素矩阵：只算带标签的书")
    ok(el["top"][0]["tag"] == "高武" and el["top"][0]["books"] == 2, "元素矩阵：按出现次数排")
    ok(el["top"][0]["lift_pct"] == 60.0, f"元素矩阵：lift = 80/50-1 = 60%（实际 {el['top'][0]['lift_pct']}）")

    # 书名：n-gram 去冗余 ——「全民领主」不该同时冒出「民领」「民领主」
    books_t = [mb(f"全民领主{i}", [], 30.0) for i in range(6)]
    books_t += [mb(f"别的书名{i}", [], 10.0) for i in range(6)]
    ts = title_stats(books_t, min_books=5)
    words = [r["word"] for r in ts["lift"]]
    ok("民领" not in words and "民领主" not in words,
       f"书名：错位切片被去掉（实际 {words[:6]}）")
    ok(any("全民" in w for w in words), "书名：保留了有信息量的长词")

    print(f"\n结果：{PASS}/{PASS} 项通过")


if __name__ == "__main__":
    main()
