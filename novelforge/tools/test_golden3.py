#!/usr/bin/env python3
"""黄金三章体检（tools/golden3.py）与平台口径表（src/platforms.py）的单测。

用合成章节验证判定逻辑本身（好/坏样例都要过），不用真实作品——
真实作品会随内容漂移，合成样例钉死行为。
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from golden3 import run_golden3, _report  # noqa: E402
from src import platforms as P  # noqa: E402

PASS = 0


def ok(cond: bool, name: str) -> None:
    global PASS
    if not cond:
        raise AssertionError(name)
    PASS += 1
    print(f"  ✅ {name}")


def _fill(body: str, target: int) -> str:
    """把正文垫到目标字数（用短句填充，不引入干扰信号）。"""
    pad = "他往前走了一步。"
    while len(body) < target:
        body += pad
    return body


GOOD1 = _fill("## 第 1 章 雨夜\n\n陈拾蹲在屋檐下，雨水顺着瓦片砸进脖子。对面楼道里突然传出玻璃碎裂的声音，"
              "有人低声威胁：“钥匙交出来，别逼我动手。”他攥紧了手里的铜钥匙。夜里十二点，楼道的灯忽然全灭了。“", 1500)
GOOD2 = _fill("## 第 2 章 钥匙\n\n他终于发现钥匙背面刻着一行小字。“你到底是谁？”陈拾问。"
              "钥匙插进锁孔的一瞬间，门后传来呼吸声。“", 1500)
GOOD3 = _fill("## 第 3 章 门后\n\n门开了。正主就站在里面，两人面对面。“三年了，你还在找？”对方摊牌。"
              "陈拾终于爆发，一把抓住对方的衣领。“", 1500)
BAD1 = _fill("## 第 1 章 序幕\n\n多年以后，他回忆起小时候的事，一切都像一场梦境。后来，这个故事才刚刚开始。"
             "远处传来钟声，天色渐渐暗了下来。“", 1500)


def main() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        print("== golden3 合成样例 ==")
        proj = root / "p1"
        (proj / "chapters").mkdir(parents=True)
        (proj / "bible").mkdir(parents=True)
        (proj / "bible" / "cards.json").write_text(json.dumps(
            {"cards": [{"kind": "character", "title": "陈拾", "body": "主角"}]}, ensure_ascii=False), encoding="utf-8")
        for no, t in ((1, GOOD1), (2, GOOD2), (3, GOOD3)):
            (proj / "chapters" / f"{no:03d}-polished.md").write_text(t, encoding="utf-8")
        d = run_golden3(proj, [], 1200)
        ok(d["ok"] and d["protagonist"] == "陈拾", "主角从 cards.json 识别")
        ok(not any("没有冲突信号" in i for i in d["chapters"][0]["issues"]), "好样例：开局有冲突信号")
        ok(not any("劝退开场" in i for i in d["chapters"][0]["issues"]), "好样例：无劝退开场")
        # 填充句不含「爆发」等小高潮词，第 3 章会有一条弱高潮提示——只要求推进类注记为零
        ok(not any("没有推进信号" in n for n in d["progress_notes"]), "好样例：第 2/3 章有推进信号")
        # 坏样例：梦境回忆开场、无冲突
        proj2 = root / "p2"
        (proj2 / "chapters").mkdir(parents=True)
        (proj2 / "chapters" / "001-polished.md").write_text(BAD1, encoding="utf-8")
        d2 = run_golden3(proj2, [], 1200)
        ok(any("劝退开场" in i for i in d2["chapters"][0]["issues"]), "坏样例：梦/回忆开场被抓")
        ok(any("没有冲突信号" in i for i in d2["chapters"][0]["issues"]), "坏样例：开局无冲突被抓")
        # 主角不在第 1 章
        proj3 = root / "p3"
        (proj3 / "chapters").mkdir(parents=True)
        (proj3 / "chapters" / "001-polished.md").write_text(GOOD1.replace("陈拾", "无名氏"), encoding="utf-8")
        d3 = run_golden3(proj3, [], 1200, main_character_hint="陈拾")
        ok(any("没有点名主角" in i for i in d3["chapters"][0]["issues"]), "第 1 章未点名主角被抓")
        # 空项目
        d4 = run_golden3(root / "empty", [], 1200)
        ok(not d4["ok"], "空目录给明确错误")
        _report(d)  # 不抛异常即可

        print("== platforms 口径表 ==")
        ok(P.PLATFORMS["fanqie"]["words"]["default"] == 2200, "番茄默认 2200")
        ok(P.recommend_chapters(600000, 2200) == 273, "60 万字÷2200 = 273 章")
        ok(P.clamp_words_per_chapter("qidian", 2200) == 2800, "2200 字按起点口径钳到下限 2800")
        ok(P.clamp_words_per_chapter("qidian", 3000) == 3000, "区间内原样保留")
        ok(P.clamp_words_per_chapter("unknown", 1234) == 1234, "未知平台不钳制")
        ok(P.platform_label("jjwxc") == "晋江", "label 查询")
        ok(P.PLATFORMS["jjwxc"]["cover"] == (200, 280), "晋江封面 5:7")
        # API 层
        from src import main as m
        body = json.loads(m.platform_recommend(platform="qidian", total_words=600000).body.decode())
        ok(body["words_per_chapter"] == 3000 and body["chapters"] == 200 and body["cover"] == [600, 800], "API recommend 起点 3000x200")
        try:
            m.platform_recommend(platform="nope")
            ok(False, "未知平台应 404")
        except Exception:
            ok(True, "未知平台应 404")

    print(f"\n结果：{PASS}/{PASS} 项通过")


if __name__ == "__main__":
    main()
