"""历史管理回归测试（任务 #16）：重命名 / 软删除 / 回收站 / 蒸馏重跑。

和 test_fixes.py 的区别：这一组走真实 HTTP 层（TestClient），
把「路由有没有挂上、参数有没有写错、目录是不是真的动了」一起验掉 ——
之前 /api/distill/refs 被 /api/distill/{job_id} 吃掉 404 就是只测函数、没测路由漏掉的。
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

from src import config  # noqa: E402
import src.main as M  # noqa: E402
from src.creation.engine import NovelInput, NovelWorkflow  # noqa: E402

_results: list[bool] = []


def check(cond: bool, msg: str) -> None:
    _results.append(bool(cond))
    print(("  ✅ " if cond else "  ❌ ") + msg)


def make_project(parent: Path, title: str, chapters: int = 0) -> NovelWorkflow:
    """造一个停在「待启动」的创作项目，不会真的去调模型。"""
    d = M._unique_dir(parent, title, "novel")
    inp = NovelInput.from_dict({
        "title": title, "genre": "测试", "synopsis": "用于回归测试的假项目",
        "chapters": chapters or 10, "words_per_chapter": 2000,
        "volume_words": 20000, "start_chapter": 1, "batch_size": 3,
    })
    wf = NovelWorkflow("test" + d.name[-6:], inp, {"default": {"api_key": "x"}}, d)
    wf.status = "pending"
    wf._save_state()
    return wf


def main() -> None:
    print("历史管理回归测试（重命名 / 删除 / 回收站 / 重跑）".center(60, "="))

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        config.CREATION_DIR = tmp / "小说创作"
        config.DISTILL_DIR = tmp / "蒸馏"
        config.TRASH_DIR = tmp / ".trash"
        for d in (config.CREATION_DIR, config.DISTILL_DIR, config.TRASH_DIR):
            d.mkdir(parents=True, exist_ok=True)

        wf = make_project(config.CREATION_DIR, "旧书名", chapters=4)
        M._workflows[wf.id] = wf
        M._workflow_buses[wf.id] = M.EventBus()

        client = TestClient(M.app)

        # ---------- 1. 重命名 ----------
        print("\n【1】重命名：标题 + 目录名一起改")
        old_dir = Path(wf.output_dir)
        r = client.patch(f"/api/workflows/{wf.id}", json={"title": "长夜将尽"})
        check(r.status_code == 200, f"PATCH 返回 {r.status_code}（路由要真的挂上）")
        data = r.json()
        check(data["input"]["title"] == "长夜将尽", f"标题已改为「{data['input']['title']}」")
        new_dir = Path(data["output_dir"])
        check(new_dir.is_dir(), f"新目录存在：{new_dir.name}")
        check(new_dir.name.startswith("长夜将尽"), "目录名跟着标题走了")
        check(not old_dir.exists(), f"旧目录 {old_dir.name} 已经不在了")
        check("旧书名" not in (new_dir / "project.json").read_text(encoding="utf-8"),
              "project.json 里写的是新标题（不然重启后又变回去）")
        state = json.loads((new_dir / "state.json").read_text(encoding="utf-8"))
        check(state["output_dir"] == str(new_dir), "state.json 里的绝对路径也更新了")
        check(len(list(config.CREATION_DIR.iterdir())) == 1, "没有多余目录残留")

        # 空标题要被拦
        check(client.patch(f"/api/workflows/{wf.id}", json={"title": "  "}).status_code == 400,
              "空标题被拒绝（400）")
        check(client.patch("/api/workflows/nope", json={"title": "x"}).status_code == 404,
              "不存在的 id 返回 404")

        # ---------- 2. 软删除 ----------
        print("\n【2】软删除：进 .trash 而不是直接消失")
        r = client.delete(f"/api/workflows/{wf.id}")
        check(r.status_code == 200, f"DELETE 返回 {r.status_code}")
        check(r.json().get("trashed_to"), "返回了回收站路径")
        check(not new_dir.exists(), "原目录已移走")
        check(wf.id not in M._workflows, "内存里的项目也摘掉了")
        trashed = list((config.TRASH_DIR / "creation").iterdir())
        check(len(trashed) == 1, f"回收站里正好 1 项（{len(trashed)}）")
        check((trashed[0] / ".origin.json").exists(), "留了 origin.json 记录原路径")
        check((trashed[0] / "project.json").exists(), "作品文件完整搬过去了，没丢")

        # ---------- 3. 回收站列表 ----------
        print("\n【3】回收站：列表 / 还原 / 彻底删除")
        r = client.get("/api/trash")
        check(r.status_code == 200, f"GET /api/trash 返回 {r.status_code}")
        items = r.json()["items"]
        check(len(items) == 1, f"列表里有 1 项（{len(items)}）")
        check(items[0]["title"] == "长夜将尽", f"标题读出来了：{items[0]['title']}")
        check(items[0]["kind"] == "creation", "类型标记正确")
        check(items[0]["origin"] == str(new_dir), "原路径被记住了")
        check(bool(items[0]["deleted_at"]), "记录了删除时间")

        # 按类型过滤
        check(len(client.get("/api/trash?kind=distill").json()["items"]) == 0,
              "kind=distill 过滤掉了创作项目")

        # ---------- 4. 还原 ----------
        name = items[0]["name"]
        r = client.post(f"/api/trash/{name}/restore?kind=creation")
        check(r.status_code == 200, f"还原返回 {r.status_code}")
        check(Path(r.json()["restored_to"]) == new_dir, "放回了原来的路径")
        check(new_dir.exists() and (new_dir / "project.json").exists(), "文件在原位回来了")
        check(not (config.TRASH_DIR / "creation" / name).exists(), "回收站里不再有它")
        check(not (new_dir / ".origin.json").exists(), "还原后 origin.json 被清掉")
        check(wf.id in M._workflows, "重新挂载回运行列表了")

        # 再删一次，测彻底删除
        client.delete(f"/api/workflows/{wf.id}")
        name2 = client.get("/api/trash?kind=creation").json()["items"][0]["name"]
        r = client.delete(f"/api/trash/{name2}?kind=creation")
        check(r.status_code == 200, f"彻底删除返回 {r.status_code}")
        check(len(list((config.TRASH_DIR / "creation").iterdir())) == 0, "回收站已清空")
        check(len(list(config.CREATION_DIR.iterdir())) == 0, "创作目录也空了")

        # ---------- 5. 蒸馏重跑 ----------
        print("\n【4】蒸馏重跑：从 source.md 读回原文，不用重传整本书")
        import src.distill.engine as DE
        book_dir = config.DISTILL_DIR / "测试书-ab12cd"
        book_dir.mkdir(parents=True, exist_ok=True)
        (book_dir / "source.md").write_text("第一章 张三走进了房间。" * 500, encoding="utf-8")
        job = DE.DistillJob("distill01", "测试书", "第一章 张三走进了房间。" * 500,
                            "low", {"distiller": {"api_key": "x"}}, book_dir)
        job.status, job.finished_at = "interrupted", "2026-01-01T00:00:00"
        job.release_text()                     # 模拟服务重启：内存里的正文已经没了
        job._save_meta()
        M._distill_jobs["distill01"] = job
        M._distill_buses["distill01"] = M.EventBus()
        check(job.text == "", "前置条件：内存正文已释放（旧版到这里就彻底没法续跑了）")

        started = []
        real_create = asyncio.create_task

        def fake_create(coro):
            # 不让真的调模型，只验证「重跑任务被创建起来了」
            coro.close()
            t = real_create(asyncio.sleep(0, result=None))
            started.append(t)
            return t

        M.asyncio.create_task = fake_create
        try:
            r = client.post("/api/distill/distill01/rerun")
            check(r.status_code == 200, f"rerun 返回 {r.status_code}")
            body = r.json()
            check(body.get("rerun") is True, "标记了这是一次重跑")
            check(body.get("chars", 0) > 0, f"从磁盘读回 {body.get('chars')} 字原文")
            check(M._distill_jobs["distill01"].text.startswith("第一章"),
                  "新任务的正文确实是重读回来的")
            check(M._distill_jobs["distill01"].status == "pending", "状态被重置为待启动")
        finally:
            M.asyncio.create_task = real_create

        # 没有 source.md 的老任务要给出明确提示，而不是 500
        legacy = config.DISTILL_DIR / "老任务-zz99yy"
        legacy.mkdir(parents=True, exist_ok=True)
        (legacy / "meta.json").write_text(json.dumps(
            {"id": "legacy01", "title": "老任务", "depth": "low",
             "created_at": "2026-01-01T00:00:00", "status": "interrupted"},
            ensure_ascii=False), encoding="utf-8")
        r = client.post("/api/distill/legacy01/rerun")
        check(r.status_code == 400, f"缺 source.md 时返回 {r.status_code}（400 而不是 500）")
        check("source.md" in r.json().get("detail", ""), "提示里说明了原因")

        # ---------- 6. 蒸馏重命名 / 删除 ----------
        print("\n【5】蒸馏任务：改名与删除")
        r = client.patch("/api/distill/distill01", json={"title": "新测试书"})
        check(r.status_code == 200, f"蒸馏改名返回 {r.status_code}")
        check((config.DISTILL_DIR / "新测试书-ab12cd").is_dir(), "蒸馏目录跟着改了名")
        r = client.delete("/api/distill/distill01")
        check(r.status_code == 200, f"蒸馏删除返回 {r.status_code}")
        check(not (config.DISTILL_DIR / "新测试书-ab12cd").exists(), "目录已移入回收站")
        check(len(list((config.TRASH_DIR / "distill").iterdir())) == 1, "回收站里有这一项")
        check("distill01" not in M._distill_jobs, "内存里的任务也清了")

        M._workflows.clear(); M._distill_jobs.clear()

    ok = sum(_results)
    print("\n" + "=" * 60)
    print(f"结果：{ok}/{len(_results)} 项通过")
    if ok != len(_results):
        sys.exit(1)


if __name__ == "__main__":
    main()
