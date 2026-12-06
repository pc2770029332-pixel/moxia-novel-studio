#!/usr/bin/env python3
"""伏笔限期对账（R1）与 facts 归档（R1'）的单测。

覆盖：
- 细纲承诺行解析（埋设/回收/期限）
- 承诺台账落盘与去重
- 限期告警（含台账兜底期限）、去重
- 豁免单：生效、过期失效、拦截告警
- 兑现标记与对账视图（unconfirmed → open → fulfilled）
- facts 溢出归档、幂等、相关度挑选、全 0 分回退
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.creation.engine import NovelInput, NovelWorkflow  # noqa: E402
from src.config import DEFAULT_SETTINGS  # noqa: E402

PASS = 0


def ok(cond: bool, name: str) -> None:
    global PASS
    if not cond:
        raise AssertionError(name)
    PASS += 1
    print(f"  ✅ {name}")


def make_wf(root: Path, wid: str) -> NovelWorkflow:
    inp = NovelInput.from_dict({
        "title": "对账测试", "genre": "都市", "total_words": 9000, "chapters": 3,
        "words_per_chapter": 3000, "batch_size": 1,
        "skip_volume_review": True, "skip_outline_review": True, "skip_body_review": True,
    })
    return NovelWorkflow(workflow_id=wid, novel_input=inp, settings=DEFAULT_SETTINGS,
                         output_dir=root / wid)


OUTLINE = "## 第 2 章 夜访\n埋设伏笔：钟楼的钥匙少了一把（最迟第 3 章回收）\n钩子类型：悬念揭示"


def main() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        print("== R1 伏笔限期对账 ==")
        wf = make_wf(root, "p1")
        prom = wf._parse_promises(OUTLINE)
        ok(prom["plant"] == [{"what": "钟楼的钥匙少了一把", "by": 3}] and prom["pay"] == [], "承诺行解析")
        wf._register_promises(2, prom)
        ok(wf._load_promises()["2"]["plant"][0]["by"] == 3, "台账落盘")
        # 限期告警：state 未填期限时从台账兜底
        wf.continuity_state = {"open_threads": [{"id": "t1", "what": "钟楼的钥匙少了一把", "planted_at": 2}], "resolved": []}
        msgs: list[dict] = []
        wf.on_event = lambda payload: msgs.append(payload.get("data", {}))
        wf._warn_stale_threads(3)
        ok(any("限期已到" in m.get("message", "") for m in msgs), "限期告警触发（台账兜底）")
        wf._warn_stale_threads(3)
        ok(sum("限期已到" in m.get("message", "") for m in msgs) == 1, "同一条只报一次")
        # 豁免
        wf2 = make_wf(root, "p2")
        wf2._register_promises(2, wf2._parse_promises(OUTLINE))
        wf2.waive_thread("钟楼的钥匙少了一把", reason="挪到第二卷", until=5)
        ok(bool(wf2._waiver_keys(3)) and not wf2._waiver_keys(6), "豁免 until=5 生效 / 第 6 章失效")
        wf2.continuity_state = {"open_threads": [{"id": "t1", "what": "钟楼的钥匙少了一把", "planted_at": 2}], "resolved": []}
        ok(wf2.promise_report()["promises"][0]["status"] == "waived", "对账视图 status=waived")
        # 兑现
        wf2.continuity_state["resolved"] = [{"what": "钟楼的钥匙少了一把"}]
        wf2._register_promises(3, {"plant": [], "pay": [{"what": "钟楼的钥匙少了一把"}]})
        wf2._mark_fulfilled(3)
        ok(wf2._load_promises()["3"]["pay"][0]["fulfilled_at"] == [3], "兑现写入台账")
        rep = wf2.promise_report()
        ok(len(rep["promises"]) == 1 and rep["promises"][0]["status"] == "fulfilled"
           and rep["promises"][0]["planted_chapter"] == 2, "plant+pay 合并为单行 fulfilled")
        # unconfirmed → open
        wf3 = make_wf(root, "p3")
        wf3._register_promises(2, wf3._parse_promises(OUTLINE))
        ok(wf3.promise_report()["promises"][0]["status"] == "unconfirmed", "细纲埋设未建档=unconfirmed")
        wf3.continuity_state = {"open_threads": [{"id": "t1", "what": "钟楼的钥匙少了一把", "planted_at": 2}], "resolved": []}
        ok(wf3.promise_report()["promises"][0]["status"] == "open", "continuity 建档后转 open")
        # 豁免拦截限期告警
        wf4 = make_wf(root, "p4")
        wf4._register_promises(2, wf4._parse_promises(OUTLINE))
        wf4.waive_thread("钟楼的钥匙少了一把", "测试", 0)
        wf4.continuity_state = {"open_threads": [{"id": "t1", "what": "钟楼的钥匙少了一把", "planted_at": 2}], "resolved": []}
        m4: list[dict] = []
        wf4.on_event = lambda payload: m4.append(payload.get("data", {}))
        wf4._warn_stale_threads(10)
        ok(not any("限期已到" in m.get("message", "") for m in m4), "豁免单拦住第 10 章限期告警")

        print("== R1' facts 归档与挑选 ==")
        wf5 = make_wf(root, "p5")
        wf5.continuity_state = {"facts": [f"旧设定{i}" for i in range(40)]}
        merged = wf5._merge_continuity({"facts": [f"旧设定{i}" for i in range(40, 45)]}, 2)
        ok(merged["facts"] == [f"旧设定{i}" for i in range(5, 45)], "活跃区保持 40 条")
        ok(merged.get("facts_archived") == 5 and len(wf5._load_archived_facts()) == 5, "溢出 5 条进归档")
        wf5._archive_facts([f"旧设定{i}" for i in range(5)])
        ok(len(wf5._load_archived_facts()) == 5, "重复归档幂等")
        wf5.continuity_state["facts"] = [f"无关设定{i}" for i in range(10)] + ["钟楼顶层有一把铜钥匙", "老陈的左腿在火灾中落下残疾"]
        sel = wf5._select_continuity("本章细纲：主角再探钟楼顶层，寻找那把铜钥匙")
        ok("钟楼顶层有一把铜钥匙" in sel and "老陈的左腿" not in sel and "已按本章相关度挑选" in sel, "相关度挑选命中")
        sel2 = wf5._select_continuity("本章细纲：两人走在雨里的街道上对话")
        ok("未命中具体设定" in sel2 and "无关设定9" in sel2, "全 0 分回退最近 N 条")
        wf6 = make_wf(root, "p6")
        wf6._archive_facts(["钟楼建于 1923 年"])
        wf6.continuity_state = {"facts": ["无关设定0"]}
        sel3 = wf6._select_continuity("细纲：查证钟楼建于哪一年")
        ok("钟楼建于 1923 年" in sel3 and "共 2 条" in sel3, "归档分片里的设定可被检索")
        # render_continuity_md 展示归档注记
        wf5.continuity_state["facts_archived"] = 5
        md = __import__("src.creation.engine", fromlist=["render_continuity_md"]).render_continuity_md(wf5.continuity_state)
        ok("facts-archive" in md, "continuity.md 带归档注记")

    print(f"\n结果：{PASS}/{PASS} 项通过")


if __name__ == "__main__":
    main()
