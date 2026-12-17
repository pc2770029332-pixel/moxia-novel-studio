"""Regression checks for restart gates, saving, and concurrent requests.

Uses temporary data and a fake model. No configured model endpoint is called.
NOVELFORGE_TEST_CODE can point at an older checkout for reverse verification.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

ROOT = Path(os.environ.get("NOVELFORGE_TEST_CODE") or Path(__file__).resolve().parent.parent)
sys.path.insert(0, str(ROOT))
TEMP = tempfile.TemporaryDirectory(prefix="novelforge-runtime-")
os.environ["NOVELFORGE_HOME"] = TEMP.name
os.environ["NOVELFORGE_LOG"] = str(Path(TEMP.name) / "logs")

from fastapi.testclient import TestClient
from src import main
from src.creation.engine import NovelInput, NovelWorkflow
from src.llm_client import LLMClient


class FakeModel:
    async def chat_stream(self, cfg, messages, *, role="", **kwargs):
        if role == "chapter_outline":
            yield "\n\n".join(f"## 第 {no} 章\n本章功能：推进主线\n事件：主角追查失物。" for no in range(1, 13))
        elif role in ("writer", "polisher"):
            yield "# 调查\n\n" + "他推开门，发现桌上多了一张纸。" * 170
        elif role == "continuity":
            yield json.dumps({"summary": "追查失物", "characters": {}, "open_threads": [], "facts": []})
        else:
            yield "# 规划\n\n主角追查失物，最后发现真相。"

    async def close(self):
        pass


def make_workflow(name="book", **overrides):
    data = {"title": name, "total_words": 24000, "words_per_chapter": 2000,
            "volume_words": 10000, "batch_size": 3, "machine_review": False, **overrides}
    return NovelWorkflow(name, NovelInput.from_dict(data), {"default": {}}, Path(TEMP.name) / name)


async def wait_gate(wf, task):
    for _ in range(5000):
        if task.done() or (wf.status.startswith("awaiting_") and wf.steps[wf.current_step].status != "done"):
            return
        await asyncio.sleep(0.001)
    raise AssertionError(f"没有到达审核门，状态为 {wf.status}")


async def restore_gate(wf, task):
    saved = (wf.output_dir / "state.json").read_bytes()
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    (wf.output_dir / "state.json").write_bytes(saved)
    return NovelWorkflow.restore(wf.output_dir, {"default": {}})


async def test_gates():
    with patch("src.creation.engine.LLMClient", FakeModel):
        wf = make_workflow("gates")
        task = asyncio.create_task(wf.run())
        gates = []
        while True:
            await wait_gate(wf, task)
            if task.done():
                await task
                break
            gate, volume = wf.status, wf.current_volume
            gates.append((gate, volume))
            # Every gate survives a restart, before and after approval.
            wf = await restore_gate(wf, task)
            task = asyncio.create_task(wf.run())
            await wait_gate(wf, task)
            assert wf.status == gate, (gate, wf.status)
            edits = {"1": "# 手工修改\n\n保留这一段。"} if gate == "awaiting_body_review" and volume == 1 else None
            await wf.approve_review("", edits)
        assert wf.status == "done", wf.error_message
        assert wf.current_volume == 3
        assert wf.to_dict()["chapters_count"] == 12
        assert sum(g == "awaiting_handoff_review" for g, _ in gates) == 2, gates
        assert sum(g == "awaiting_review" for g, _ in gates) == 3, gates
        assert sum(g == "awaiting_body_review" for g, _ in gates) == 5, gates
        assert "手工修改" in wf._read("chapters/001-polished.md")
        print("✅ 三卷十二章，全部审核门重启恢复、正文手改与归档")


async def test_recovery_details():
    with patch("src.creation.engine.LLMClient", FakeModel):
        wf = make_workflow("prepared", start_chapter=5)
        restored = NovelWorkflow.restore(wf.output_dir, {"default": {}})
        assert restored.status == "pending"
        assert restored.batch_end == 7
        wf.chapter_outline = "## 第 4 章\n甲\n\n## 第 5 章\n乙\n\n## 第 6 章\n丙"
        wf._write("outline/batches/004.md", wf.chapter_outline)
        wf.current_chapter = 5
        wf.batch_end = 6
        wf.update_input({"batch_size": 10})
        assert wf.batch_end == 6
        wf._save_state()
        restored = NovelWorkflow.restore(wf.output_dir, {"default": {}})
        assert "第 4 章" in restored.chapter_outline
        print("✅ 未启动项目保持待启动，批内恢复与调整批量不漏章")

        # A process shutdown can race with the human-review gate save. A step
        # still marked running plus saved review content means await approval,
        # not rerun generation.
        gate = make_workflow("review-gate-race")
        gate.volume_plan = "# 已生成的卷规划\n\n请由作者审核。"
        gate._write("volumes/001/volume-plan.md", gate.volume_plan)
        gate.current_step, gate.status = "review", "running"
        gate.steps["review"].status = "running"
        gate.error_message = ""
        gate._save_state()
        restored_gate = NovelWorkflow.restore(gate.output_dir, {"default": {}})
        assert restored_gate.status == "awaiting_review", restored_gate.status
        assert restored_gate.current_step == "review"
        assert "请由作者审核" in restored_gate.volume_plan
        print("✅ 重启时保留人工审核门，不会把已生成规划误报中断")

        wf = make_workflow("partial")
        ready = asyncio.Event()

        async def interrupted_stream(*args, **kwargs):
            yield "这是尚未达到四百字落盘阈值的草稿。"
            ready.set()
            await asyncio.Event().wait()

        wf.llm.chat_stream = interrupted_stream
        task = asyncio.create_task(wf._stream("writer", [], partial_rel="chapters/001-draft.partial.md"))
        await ready.wait()
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        assert wf._read("chapters/001-draft.partial.md") == "这是尚未达到四百字落盘阈值的草稿。"
        print("✅ 取消时保留不足落盘阈值的草稿")


def test_http():
    with patch("src.creation.engine.LLMClient", FakeModel), TestClient(main.app) as client:
        r = client.post("/api/prepare", json={"input": {"title": "HTTP保存"}})
        assert r.status_code == 200, r.text
        wid = r.json()["workflow_id"]
        wf = main._workflows[wid]
        wf._write("chapters/001-polished.md", "# 第一版\n\n原文")
        wf.archive_path = str(wf._write("final/全书.md", "原文"))
        wf.status = "done"
        for text in ("# 第二版\n\n修改一", "# 第三版\n\n修改二", "# 第四版\n\n修改三"):
            r = client.put(f"/api/workflows/{wid}/chapters/1", json={"body": text})
            assert r.status_code == 200, r.text
        assert len(list((wf.output_dir / ".history").glob("*.md"))) == 3
        r = client.get(f"/api/workflows/{wid}/download")
        assert "修改三" in r.text
        r = client.patch(f"/api/workflows/{wid}", json={"title": "改名后"})
        assert r.status_code == 200, r.text
        assert client.get(f"/api/workflows/{wid}/download").status_code == 200
        wf.status = "running"
        assert client.put(f"/api/workflows/{wid}/chapters/1", json={"body": "覆盖"}).status_code == 409
        assert client.post(f"/api/workflows/{wid}/adapt", json={"opinions": "换城市"}).status_code == 409
        assert client.get("/api/trash?kind=../../").status_code == 400
        assert client.delete("/api/trash/chapters?kind=../../").status_code == 400
        print("✅ HTTP保存、历史保留、导出更新、改名下载与并发保护")

        folder = main.config.DISTILL_DIR / "interrupted"
        folder.mkdir()
        (folder / "meta.json").write_text(json.dumps({"id": "stopped", "status": "running",
            "total_chunks": 10, "processed_chunks": 3}))
        data = client.get("/api/distill/stopped").json()
        assert data["processed_chunks"] == 3
        response = client.get("/api/distill/stopped/stream")
        assert '"event": "end"' in response.text
        print("✅ 蒸馏中断进度准确，磁盘历史实时连接正常结束")


def test_sse_parser():
    events = LLMClient._parse_sse_line('data: {"choices":[{"delta":{"reasoning_content":"分析","content":"正文"}}]}')
    assert ("content", "正文") in events
    events = LLMClient._parse_sse_line('data: {"choices":[{"delta":{},"finish_reason":"length"}]}')
    assert any(kind == "length" for kind, _ in events)
    print("✅ 同帧推理与正文完整接收，达到输出上限进入专用接续分支")


async def run():
    await test_gates()
    await test_recovery_details()


if __name__ == "__main__":
    asyncio.run(run())
    test_http()
    test_sse_parser()
    print("✅ 运行恢复回归全部通过")
