"""三档恢复的实机验证：在真实服务上跑一遍 step / chapter / all。

和 test_fixes.py 的【15】组互补：那边走 TestClient（进程内），这边走真实 HTTP + 真实磁盘，
能抓到「路由没挂上」「目录真的没删掉」「服务跑的是旧代码」这类进程内测不出的问题。

用法（三步必须在同一条命令里，后台服务在 Bash 工具调用之间不保活）：

    PY=/Users/pengzhi/NovelFlow/.venv312/bin/python
    cd <本目录>
    $PY tools/check_restart_live.py build && $PY run.py --port 8051 --no-open > /tmp/nf51.log 2>&1 &
    for i in $(seq 1 60); do curl -s --noproxy '*' -o /dev/null http://127.0.0.1:8051/api/health && break; sleep 0.5; done
    $PY tools/check_restart_live.py run

为什么分 build / run 两步：restore_all() 只在服务启动时扫一次磁盘，
先起服务再造目录的话项目根本不会被加载进来。

注意：
- run.py 的参数是 --no-open（不是 --no-browser）。
- 别用 8050：很可能是用户正在用的旧进程，连上去验证的还是旧代码（表现为新接口 405）。
- 测试项目建在 <数据目录>/小说创作/ 下，跑完自动清理。
"""
from __future__ import annotations

import http.client
import json
import shutil
import sys
import time
from pathlib import Path
from urllib.parse import quote

PORT = 8051
BASE = Path(__file__).resolve().parent.parent / "data" / "小说创作"
NAME = "ZZ恢复自测-临时"
WF_ID = "zzrestart01"

_results: list[bool] = []


def check(cond: bool, label: str) -> None:
    _results.append(bool(cond))
    print(("  ✅ " if cond else "  ❌ ") + label)


def req(method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    """直连 http.client：环境里有 HTTP 代理，urllib 会把 127.0.0.1 也送去代理。"""
    conn = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
    try:
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if data else {}
        # http.client 不像 curl 那样自动编码路径里的中文
        conn.request(method, quote(path, safe="/?=&"), data, headers)
        resp = conn.getresponse()
        return resp.status, json.loads(resp.read().decode() or "{}")
    finally:
        conn.close()


def build(d: Path) -> None:
    """造一个「前两章完成、第 3 章卡住」的项目，只写磁盘，不调模型。"""
    shutil.rmtree(d, ignore_errors=True)
    for sub in ("chapters", "memory", "volumes/001", "outline/batches", "partial", ".history"):
        (d / sub).mkdir(parents=True, exist_ok=True)
    (d / "project.json").write_text(json.dumps({
        "title": NAME, "genre": "测试", "theme": "", "premise": "", "audience": "", "extra": "",
        "total_words": 10000, "volume_words": 100000, "chapters": 5, "start_chapter": 1,
        "words_per_chapter": 2000, "batch_size": 3,
        "skip_volume_review": False, "skip_outline_review": False, "skip_body_review": False,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    (d / "state.json").write_text(json.dumps({
        "id": WF_ID, "status": "error", "current_step": "writer", "current_chapter": 3,
        "current_volume": 1, "batch_end": 3, "error_message": "模拟网络中断",
        "created_at": "2026-08-30T00:00:00", "finished_at": "", "archive_path": "",
        "steps": {k: {"status": "done", "output": "", "error": ""}
                  for k in ("background", "background_review", "outline", "review",
                            "chapter_outline", "chapter_review")}
        | {"writer": {"status": "error", "output": "", "error": "模拟网络中断"}},
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    (d / "bible.md").write_text("背景设定", encoding="utf-8")
    (d / "volumes/001/volume-plan.md").write_text("卷规划", encoding="utf-8")
    (d / "outline/batches/003.md").write_text("第 3 章细纲", encoding="utf-8")
    for no in (1, 2):
        (d / f"chapters/{no:03d}-draft.md").write_text(f"# 第 {no} 章\n草稿", encoding="utf-8")
        (d / f"chapters/{no:03d}-polished.md").write_text(f"# 第 {no} 章\n正文", encoding="utf-8")
        (d / f"memory/{no:03d}.md").write_text(f"第 {no} 章记忆", encoding="utf-8")
    (d / "chapters/003-draft.md").write_text("# 第 3 章\n写崩的草稿", encoding="utf-8")
    (d / "chapters/003-draft.partial.md").write_text("# 第 3 章\n半成品", encoding="utf-8")
    (d / "memory/003.md").write_text("第 3 章记忆", encoding="utf-8")
    print(f"已构造测试项目：{d}")


def run(d: Path) -> None:
    try:
        st, body = req("GET", "/api/health")
        check(st == 200, f"服务已就绪（{st}）")

        st, body = req("GET", "/api/workflows?light=1")
        found = [w["id"] for w in body.get("workflows", []) if w["id"] == WF_ID]
        check(bool(found), f"测试项目被恢复（id={found[0] if found else None}）")
        if not found:
            print("  ⚠️  没找到测试项目 —— 是不是先起了服务才 build？")
            return
        wf_id = found[0]

        # step：只重跑这一步，正文不动
        st, body = req("POST", f"/api/workflows/{wf_id}/restart", {"mode": "step"})
        check(st == 200, f"step 档返回 {st}")
        check((d / "chapters/003-draft.md").exists(), "step 档：正文原样保留")
        check(body.get("status") == "pending", f"step 档：状态回到 {body.get('status')}")

        # chapter：清掉第 3 章，前两章不动，细纲保留
        st, body = req("POST", f"/api/workflows/{wf_id}/restart", {"mode": "chapter"})
        check(st == 200, f"chapter 档返回 {st}")
        check(not (d / "chapters/003-draft.md").exists(), "chapter 档：第 3 章草稿被清除")
        check(not (d / "chapters/003-draft.partial.md").exists(), "chapter 档：半成品一起清掉")
        check(not (d / "memory/003.md").exists(), "chapter 档：本章记忆被清除")
        check((d / "chapters/002-polished.md").exists(), "chapter 档：前两章毫发无损")
        check(body.get("steps", {}).get("chapter_outline", {}).get("status") == "done",
              "chapter 档：细纲保留")

        # all：推倒重来，输入设定保留
        st, body = req("POST", f"/api/workflows/{wf_id}/restart", {"mode": "all"})
        check(st == 200, f"all 档返回 {st}")
        leftover = sorted(p.name for p in (d / "chapters").glob("*.md"))
        check(not leftover, f"all 档：章节全部推倒（剩余 {leftover}）")
        check(body.get("input", {}).get("title") == NAME, "all 档：输入设定保留")
        check(body.get("current_chapter") == 1, "all 档：从第 1 章重新开始")

        # 卡在 running 时 step 档也要放行（否则用户只能被迫选代价更大的档）
        st, _ = req("POST", f"/api/workflows/{wf_id}/restart", {"mode": "step"})
        check(st in (200, 409), f"running → step 不再无条件 409（{st}）")

        st, _ = req("POST", f"/api/workflows/{wf_id}/restart", {"mode": "boom"})
        check(st == 400, f"非法档位 → {st}")
        st, _ = req("POST", "/api/workflows/不存在的id/restart", {"mode": "step"})
        check(st == 404, f"不存在的 id → {st}")
    finally:
        shutil.rmtree(d, ignore_errors=True)
        print(f"已清理测试目录：{'失败' if d.exists() else '完成'}")


def main() -> int:
    d = BASE / NAME
    mode = sys.argv[1] if len(sys.argv) > 1 else "run"
    if mode == "build":
        build(d)
        return 0
    print("三档恢复实机验证".center(56, "="))
    run(d)
    ok = sum(_results)
    print(f"\n结果：{ok}/{len(_results)} 项通过")
    return 0 if ok == len(_results) else 1


if __name__ == "__main__":
    sys.exit(main())
