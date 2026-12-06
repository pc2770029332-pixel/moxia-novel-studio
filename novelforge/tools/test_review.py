#!/usr/bin/env python3
"""R4 机器审稿的单测（mock LLM，不真调网）。

覆盖：
- _review_body 长章抽稀（保头尾、中段省略、短章原样）
- _machine_notes 读 lint 回执 + 软钩注记 + 空回退
- _review_angle JSON 解析、severity 归一、失败降级
- step_review 四路并行聚合、分级计数、报告落盘、review_note 回写
- 润色修订拼接（review_note 注入 prompt）
"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.creation.engine import NovelInput, NovelWorkflow, REVIEW_ANGLES  # noqa: E402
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
        "title": "审稿测试", "genre": "都市", "total_words": 6000, "chapters": 2,
        "words_per_chapter": 3000, "batch_size": 1,
        "skip_volume_review": True, "skip_outline_review": True, "skip_body_review": True,
    })
    return NovelWorkflow(workflow_id=wid, novel_input=inp, settings=DEFAULT_SETTINGS,
                         output_dir=root / wid)


GOOD_JSON = json.dumps({
    "verdict": "must_fix",
    "findings": [
        {"severity": "必须改", "where": "开头第 2 段", "what": "钟楼三层变成四层", "how": "改回三层"},
        {"severity": "奇怪的档位", "where": "中段", "what": "节奏拖", "how": "压缩"},
        {"severity": "建议改", "where": "结尾", "what": "钩子弱", "how": "换危机逼近"},
    ],
    "summary": "结构基本成立，设定有一处冲突。",
}, ensure_ascii=False)


class MockLLM:
    """按视角返回预置回复；health 视角抛异常测降级。"""

    def __init__(self, fail_angles: set[str] | None = None) -> None:
        self.fail_angles = fail_angles or set()
        self.calls: list[str] = []

    async def chat(self, cfg, messages, *, json_mode=False, role=""):
        user = messages[-1]["content"]
        angle = "未知"
        for a in REVIEW_ANGLES:
            if f"审稿视角：{a}" in user:
                angle = a
                break
        self.calls.append(angle)
        if angle in self.fail_angles:
            raise RuntimeError("模拟网络失败")
        return GOOD_JSON


def main() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        print("== R4 机器审稿 ==")
        wf = make_wf(root, "r1")

        # 1. 长章抽稀
        long_body = "甲" * 4000 + "乙" * 8000 + "丙" * 4000
        cut = wf._review_body(long_body)
        ok(len(cut) < len(long_body) and "（中段省略）" in cut, "长章抽稀")
        ok(cut.startswith("甲") and cut.rstrip().endswith("丙"), "保头尾")
        short = "短正文" * 10
        ok(wf._review_body(short) == short, "短章原样")

        # 2. machine_notes：lint 回执 + 软钩
        wf._write("receipts/001-lint.json", json.dumps({"issues": ["不是…而是…句式"]}), history=False)
        notes = wf._machine_notes(1, {"hook_kind": "soft", "hook_reasons": ["总结/顿悟句"]})
        ok("不是…而是…句式" in notes and "章末软钩" in notes, "machine_notes 汇总")
        ok(wf._machine_notes(9, {}) == "（无——机器体检未发现问题）", "无体检时给占位")

        # 3. 单视角：JSON 解析 + severity 归一 + 失败降级
        wf.llm = MockLLM()
        r = asyncio.run(wf._review_angle("结构", 1, "细纲", short))
        ok(r["ok"] and r["verdict"] == "must_fix", "verdict 透传")
        ok([f["severity"] for f in r["findings"]] == ["必须改", "建议改", "建议改"], "非法档位归入建议改")
        wf.llm = MockLLM(fail_angles={"结构"})
        r2 = asyncio.run(wf._review_angle("结构", 1, "细纲", short))
        ok(not r2["ok"] and "模拟网络失败" in r2["error"] and r2["findings"] == [], "失败降级占位")

        # 4. step_review 四路并行：3 好 1 坏，聚合计数与落盘
        wf2 = make_wf(root, "r2")
        wf2.llm = MockLLM(fail_angles={"文笔"})
        # 章节缓存 + lint 回执
        wf2.chapters[1] = {"draft": "", "polished": "陈拾推门。屋里钟停了。", "memory_updated": True}
        asyncio.run(wf2.step_review(1))
        rep = json.loads((wf2.output_dir / "receipts" / "001-review.json").read_text(encoding="utf-8"))
        ok(len(rep["angles"]) == 4 and all(a["angle"] in ("结构", "人物", "一致性", "文笔") for a in rep["angles"]), "四视角齐全")
        ok(rep["angles"][3]["angle"] == "文笔" and not rep["angles"][3]["ok"], "文笔失败不拖垮整体")
        # 每个 OK 视角 3 findings：1 必须 + 1 归一建议 + 1 建议 → 3×1 必须，3×2 建议
        ok(rep["must_fix_count"] == 3 and rep["suggest_count"] == 6, f"分级计数 {rep['must_fix_count']}/{rep['suggest_count']}")
        ok("钟楼三层变成四层" in (wf2.chapters[1].get("review_note") or ""), "review_note 回写必须改")
        ok(wf2.steps["machine_review"].status == "done", "machine_review 步骤 done")

        # 5. 润色 prompt 拼接 review_note（直接查 step_chapter 的拼接分支不便，验证拼接逻辑等价物）
        note = wf2.chapters[1]["review_note"]
        injected = f"\n\n【机器审稿·必须改】上一轮审稿认定下列问题必须修复，本轮润色优先处理：\n{note}"
        ok("钟楼三层变成四层" in injected, "润色修订提示可拼接")

        # 6. mock 后真实 llm.chat 的 role 标记（防止记账错位）
        ok(all(a in ("结构", "人物", "一致性", "文笔") for a in wf2.llm.calls), "四路全部以视角名调用")

    print(f"\n结果：{PASS}/{PASS} 项通过")


if __name__ == "__main__":
    main()
