"""文风量化统计的单元测试（纯计算，不联网、不碰用户数据）。

运行：
    /Users/pengzhi/NovelFlow/.venv312/bin/python tools/test_style_stats.py

为什么这个模块值得单独测
------------------------
它算出来的数字会直接写进「文风档案」和「给主笔的硬约束」。算错了不会报错，
只会让模型照着错的数字写——比如对白占比算成 109%，主笔就会以为「对白越多越好」，
写出来全是对话。所以这里的断言都盯在「数字离谱」这个方向，而不是「能不能跑」。

覆盖：
    1. 句子/段落切分的基本口径
    2. 对白占比不会超过 100%（★ 落单引号会把正则喂到几十万字之后）
    3. 引号错配时宁可丢掉这一段，也不要把整本书算成对白
    4. 长短句占比的边界值（10 字 / 50 字）取闭区间
    5. 硬约束的方向：长句上限高于原文、对白下限低于原文
    6. 采样不越界、段数正确、超短文本走「全文」分支
    7. 高频片段过滤纯虚词，但不该滤掉「突然/仿佛」这类 AI 腔标志词
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.distill import style_stats as ss  # noqa: E402

PASS, FAIL = "✅", "❌"
_results: list[bool] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    _results.append(bool(cond))
    print(f"  {PASS if cond else FAIL} {name}" + (f"  → {detail}" if detail and not cond else ""))


def main() -> int:
    print("文风统计单元测试".center(60, "="))

    # ---------- 1. 切分口径 ----------
    print("\n【1】切分口径")
    sents = ss.split_sentences("他走了。她也走了！你走吗？好。")
    check("按。！？切句，丢弃空碎片", sents == ["他走了。", "她也走了！", "你走吗？", "好。"], str(sents))
    # 「……」里每个 … 都是句末标点，切出来是 1 字的碎片，会被丢弃；
    # 结果就是省略号不单独成句（它本来也不是句子），这是有意的。
    check("省略号碎片被丢弃、不影响后面的句子",
          ss.split_sentences("……好。") == ["好。"], str(ss.split_sentences("……好。")))
    paras = ss.split_paragraphs("第一段内容在这里\n\n短\n第二段内容也在这里")
    check("段落按换行切、丢 5 字以下", len(paras) == 2, str(paras))

    # ---------- 2. 对白占比的上界（★ 实测踩过的坑） ----------
    print("\n【2】对白占比：落单引号不能吃掉整本书")
    # 一个没有闭合的开引号，后面跟着 20 万字正文，最后才出现一个闭引号。
    # 用非贪婪正则会把它配成一对，算出 100% 以上——这就是最初的真实 bug。
    bad = "「这是落单的引号。" + ("正文内容。" * 5000) + "」。"
    ratio_bad = ss.compute_stats(bad)["对白占比%"]
    check("落单开引号不会算出 >100%", 0 <= ratio_bad <= 100, f"实际 {ratio_bad}%")
    check("落单开引号应判定为 0（跨段不配对）", ratio_bad == 0.0, f"实际 {ratio_bad}%")

    # 同一段内正常配对，应该被算进去
    good = "「你来了。」他说。\n\n" + ("普通叙述文字，没有对白。" * 200)
    ratio_good = ss.compute_stats(good)["对白占比%"]
    check("段内正常对白被计入", ratio_good > 0, f"实际 {ratio_good}%")

    # 嵌套引号只算最外层，不能重复计
    nested = "「他说『这本书不错』然后就走了。」" + ("叙述。" * 300)
    ratio_nested = ss.compute_stats(nested)["对白占比%"]
    check("嵌套引号不重复计数", 0 < ratio_nested <= 100, f"实际 {ratio_nested}%")

    # 单段超长对白（>600 字）判定为引号错位，不计入
    long_quote = "「" + ("啊" * 900) + "」"
    check("单段超过 600 字的引号内容被丢弃",
          ss.compute_stats(long_quote + "叙述。" * 100)["对白占比%"] == 0.0)

    # ---------- 3. 长短句边界 ----------
    print("\n【3】长短句占比的边界值")
    ten = "一二三四五六七八九十。"          # 连标点 11 字 → 句子长度按含标点算
    st = ss.compute_stats(ten * 10)
    check("10 字句（含标点 11）不计入短句", st["短句占比%(<=10字)"] == 0.0,
          f"实际 {st['短句占比%(<=10字)']}%")
    check("10 字句不计入长句", st["长句占比%(>=50字)"] == 0.0)
    long_sent = ("这是一句非常长的句子" * 6) + "。"
    st2 = ss.compute_stats(long_sent * 10)
    check("≥50 字句计入长句", st2["长句占比%(>=50字)"] == 100.0,
          f"实际 {st2['长句占比%(>=50字)']}%")

    # ---------- 4. 硬约束的方向 ----------
    print("\n【4】硬约束方向（别把上下限写反）")
    fake = {"句长_中位数": 18.0, "长句占比%(>=50字)": 4.0, "短句占比%(<=10字)": 27.0,
            "对白占比%": 28.0, "段长_中位数": 24.0, "章节数": 72, "平均章字数": 2800}
    brief = "\n".join(ss.build_style_brief(fake))
    check("长句上限高于原文（放宽但不放任）", "不得超过 7.2%" in brief, brief)
    check("对白下限低于原文（允许浮动）", "不低于 19.6%" in brief, brief)
    check("约束条数合理（4~6 条）", 4 <= len(ss.build_style_brief(fake)) <= 6)
    check("缺字段时不崩、不编造", ss.build_style_brief({}) == [])

    # ---------- 5. 采样 ----------
    print("\n【5】采样不越界")
    text = "段落内容。" * 5000
    picks = ss.sample_passages(text, 6, 500)
    check("采样段数 = n_samples", len(picks) == 6, str(len(picks)))
    check("每段不超过上限（对齐换行可能略短）", all(len(s) <= 500 for _, s in picks),
          str([len(s) for _, s in picks]))
    check("超短文本走「全文」分支", ss.sample_passages("很短的一段话。", 8, 1500)[0][0] == "全文（较短）")
    # 对照组用「真实的平淡叙述」：一句长句、无对白、无感叹。
    # 不能用「平淡叙述。」重复 30 次来当对照组——那样短句密度爆表，
    # 任何按短句打分的算法都会选它，测出来的是测试文本的毛病而不是算法的。
    plain = "他沿着河岸慢慢走着，想着白天发生的事情，心里有些说不出的滋味，但也没有多想什么。"
    sig = ss.find_signature_passages("「你来了！」他喊。\n\n" + plain, 2)
    check("高特征段落优先抓对白/感叹", sig and "「" in sig[0][1], str(sig)[:80])
    check("短对白段不会被长度下限筛掉",
          any("「" in s for _, s in ss.find_signature_passages("「你来了。」他笑。\n\n" + plain, 3)))

    # ---------- 6. 高频片段 ----------
    print("\n【6】高频片段")
    body = ("他慢慢走过来，突然停住，仿佛看见了什么。" * 40)
    p2 = [g for g, _ in ss.top_phrases(body, 2, 30, 10)]
    check("虚词被过滤（的/了/是 不出现）", not ({"的", "了", "是"} & set(p2)), str(p2[:10]))
    check("AI 腔标志词保留（突然/仿佛）", ("突然" in p2) or ("仿佛" in p2), str(p2[:10]))
    p4 = [g for g, _ in ss.top_phrases(body, 4, 10, 5)]
    check("四字片段能抓到重复搭配", any(len(g) == 4 for g in p4), str(p4))

    # ---------- 7. 渲染 ----------
    print("\n【7】Markdown 渲染")
    md = ss.render_stats_md("测试书", fake, [("九条美姬", 10)], [("自己", 5)])
    check("含标题与表格", md.startswith("# 《测试书》· 量化统计") and "| 指标 |" in md)
    check("不把 每千字标点 塞进主表格", "每千字标点 |" not in md)
    check("缺字段时渲染不崩", ss.render_stats_md("x", {}, [], []).startswith("# 《x》"))

    ok = sum(_results)
    print("\n" + "=" * 60)
    if ok == len(_results):
        print(f"✅ 全部 {ok} 项通过")
        return 0
    print(f"❌ {len(_results) - ok}/{len(_results)} 项未通过")
    return 1


if __name__ == "__main__":
    sys.exit(main())
