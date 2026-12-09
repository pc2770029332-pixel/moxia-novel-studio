"""素材块拆分单元测试（`src/distill/parts.py`）。

重点验三件事：
1. **不许丢章**。骨架表压缩时只能缩字段，行数必须等于细纲条数 ——
   少一行就意味着大纲环节看不到那一章，模型会自己编。
2. **缺料要吭声**。总纲缺节时必须降级到卡片并留 notes，
   不许静默返回空块（空块喂进提示词，模型就当没这回事继续写）。
3. **匹配要宽容**。模型把 `## 三、世界观` 写成 `## 3. 世界观` 不该算缺节。
"""
from __future__ import annotations

import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.distill import parts as P  # noqa: E402

_fail = 0


def check(cond: bool, msg: str) -> None:
    global _fail
    print(("    ✅ " if cond else "    ❌ ") + msg)
    if not cond:
        _fail += 1


# ---------------------------------------------------------------- 1. 分节
def test_split_sections() -> None:
    print("【1】按二级标题分节")
    md = ("# 书名\n\n## 一、故事内核\n\n内核正文\n\n"
          "## 二、主要人物\n\n### 甲\n甲的内容\n\n### 乙\n乙的内容\n")
    secs = P.split_sections(md)
    check(len(secs) == 2, f"只切出 2 节（实际 {len(secs)}）")
    check(secs[0][0] == "一、故事内核", "第一节标题正确")
    check("甲的内容" in secs[1][1] and "乙的内容" in secs[1][1],
          "三级标题不另起一节，跟着上一节走")
    check("# 书名" not in secs[0][1], "一级标题不算节，也不混进正文")

    check(P.split_sections("") == [], "空文本返回空列表")
    one = P.split_sections("没有二级标题的一段话")
    check(len(one) == 1 and one[0][1] == "没有二级标题的一段话",
          "没有二级标题时整篇算一节，不返回空")


# ---------------------------------------------------------------- 2. 摘节
def test_pick_sections() -> None:
    print("【2】按节名摘取（容忍序号写法差异）")
    md = "## 三. 世界观\n规则A\n\n## 四、主线结构\n主线B\n\n## 十二、AI 味禁区\n负面清单C\n"

    body, miss = P.pick_sections(md, ("世界观",))
    check("规则A" in body and not miss, "`三.` 与 `三、` 都能匹配到")

    body, miss = P.pick_sections(md, ("世界观", "换皮指南"))
    check(miss == ["换皮指南"], f"缺的节如实报出来（实际 {miss}）")
    check("规则A" in body, "命中的节照常返回，不因另一节缺失而整块为空")

    body, _ = P.pick_sections(md, ("AI 味禁区",))
    check("负面清单C" in body, "带空格的节名也能匹配")

    body, miss = P.pick_sections("", ("世界观",))
    check(body == "" and miss == ["世界观"], "空文档：返回空 + 报缺")


# ---------------------------------------------------------------- 3. 骨架表
def test_outline_skeleton() -> None:
    print("【3】细纲骨架表（压缩但一章不少）")
    rows = [
        {"no": i, "title": f"标题{i}", "function": "推进主线",
         "conflict": "谁要什么、谁挡着" * 20, "hook": "钩子手法" * 20}
        for i in range(1, 301)
    ]
    sk = P.outline_skeleton(rows, max_chars=40000)
    lines = [l for l in sk.split("\n") if l.strip()]
    check(len(lines) == 300, f"300 章一行不少（实际 {len(lines)} 行）")
    check(len(sk) <= 45000, f"总字数受控（实际 {len(sk)}）")
    check(lines[0].startswith("- 第1章"), "首行是第 1 章")
    check(lines[-1].startswith("- 第300章"), "末行是第 300 章，没有截断尾巴")
    check(sk.count("钩子：") == 300, "每行都留了钩子字段")

    # 只有几章时不该把每行写成 2000 字
    few = P.outline_skeleton(rows[:3], max_chars=40000)
    per_line = max(len(l) for l in few.split("\n"))
    check(per_line <= 260, f"章少时每行不超过 260 字（实际 {per_line}）")

    # 失败章要留标记，否则大纲会当成「这一章没什么事」
    bad = [{"no": 2, "error": "网关 502"}]
    sk2 = P.outline_skeleton(bad)
    check("⚠️缺" in sk2, "生成失败的章在骨架表里带告警标记")

    check(P.outline_skeleton([]) == "", "空细纲返回空串，不崩")
    check(P.outline_skeleton([{"title": "没有章号"}]) == "", "没有章号的行被丢掉（无法定位）")


# ---------------------------------------------------------------- 4. 文风压缩
def test_style_prompt() -> None:
    print("【4】文风块精简（只留能照着做的）")
    md = ("## 一、叙事视角\n第三人称\n\n## 十二、AI 味禁区\n- 不用「不是…而是…」\n\n"
          "## 十三、给主笔的写作指令\n- 每 300 字一次对白\n\n"
          "## 附录 A · 给主笔的硬约束（可数、可比对）\n- 长句不超 11.5%\n")
    out = P.style_prompt(md)
    check("长句不超 11.5%" in out, "硬约束保留")
    check("不用「不是…而是…」" in out, "AI 味禁区保留")
    check("每 300 字一次对白" in out, "祈使句指令保留")
    check("第三人称" not in out, "九维说明文被裁掉（那是给人看的，不是给主笔照做的）")

    check(P.style_prompt("") == "", "空文风返回空串")
    fallback = P.style_prompt("## 随便一节\n内容X")
    check("内容X" in fallback, "一节都对不上时退回全文，不给空")
    long_md = "## 十二、AI 味禁区\n" + ("禁" * 9000)
    check(len(P.style_prompt(long_md)) <= 6100, "超长时截断，不无限膨胀")


# ---------------------------------------------------------------- 5. 真目录
def test_build_parts_real() -> None:
    print("【5】真蒸馏目录（端到端验证-前6章）")
    d = Path(__file__).resolve().parent / "fixtures" / "distill-sample"
    if not d.exists():
        d = Path.home() / "Desktop/novelforge/蒸馏/端到端验证-前6章-025r8i"
    if not d.exists():
        print("    ⏭  目录不存在，跳过")
        return
    ps = P.build_parts(d)
    check([p.key for p in ps] == list(P.BLOCK_KEYS), "六块齐全且顺序正确")
    check(all(p.ok for p in ps), "六块都有内容：" + "、".join(f"{p.name}{p.chars}" for p in ps))
    check(not any(p.notes for p in ps), "真目录不该有任何降级告警")

    skin = next(p for p in ps if p.key == "skin")
    check("不能动的内核" in skin.content, "换皮指南含「不能动的内核」——改编环节的唯一依据")

    style = next(p for p in ps if p.key == "style")
    check("硬约束" in style.content, "文风块含硬约束")

    check({p.key for p in P.parts_for_step(ps, "writer")} == {"style"},
          "主笔只吃文风（本章细纲走项目自己的数据，不靠参考块）")
    check({p.key for p in P.parts_for_step(ps, "chapter_outline")} == {"cast", "outline"},
          "细纲环节吃人物 + 参考细纲（换皮改写的源头）")
    check({p.key for p in P.parts_for_step(ps, "background")} == {"setting", "cast"},
          "基本信息吃设定 + 人物")
    check({p.key for p in P.parts_for_step(ps, "adapt")} == {"skin"},
          "改编吃换皮指南")


# ---------------------------------------------------------------- 6. 降级
def test_degradation() -> None:
    print("【6】缺料降级（不许静默返回空块）")
    with tempfile.TemporaryDirectory() as td:
        d = Path(td)
        # 只有卡片，没有总纲
        (d / "世界观设定.md").write_text("## 时代\n架空\n", encoding="utf-8")
        (d / "人物卡.md").write_text("## 甲\n欲望：变强\n", encoding="utf-8")
        (d / "情节脉络.md").write_text("## 节点1\n开场\n", encoding="utf-8")
        ps = {p.key: p for p in P.build_parts(d)}
        check("架空" in ps["setting"].content and "世界观设定.md" in ps["setting"].sources,
              "总纲缺失 → 设定块用世界观设定.md 顶上")
        check(bool(ps["setting"].notes), "降级必须留 notes")
        check("变强" in ps["cast"].content, "总纲缺失 → 人物块用人物卡顶上")
        check("开场" in ps["structure"].content, "总纲缺失 → 结构块用情节脉络顶上")
        check(not ps["skin"].ok and ps["skin"].notes,
              "换皮指南没有替代品：空块 + 明确告警（不是静默空）")
        check(not ps["style"].ok and ps["style"].notes, "没有文风档案要明说")

    with tempfile.TemporaryDirectory() as td:
        ps = P.build_parts(Path(td))
        check(len(ps) == len(P.BLOCK_KEYS), "空目录也返回六块（不是抛异常）")
        check(all(not p.ok for p in ps), "空目录六块全空")


def main() -> int:
    test_split_sections()
    test_pick_sections()
    test_outline_skeleton()
    test_style_prompt()
    test_build_parts_real()
    test_degradation()
    print("=" * 60)
    if _fail:
        print(f"❌ {_fail} 项失败")
        return 1
    print("✅ 全部通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
