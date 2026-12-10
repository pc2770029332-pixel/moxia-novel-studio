"""针对本轮修复的回归测试（用假的 LLM，不消耗任何 token、不碰用户真实配置）。

运行：
    /Users/pengzhi/NovelFlow/.venv312/bin/python tools/test_fixes.py

覆盖：
    1. EventBus 多订阅者不互相抢事件（旧版单队列会导致多标签页各看一半）
    2. SSE chunk 聚合：delta 事件被合并，数量下降一个数量级
    3. _stream 中途断线：已生成内容落盘 partial，不再整章丢失
    4. _stream 续写：重试时把 partial 作为已写部分拼进 prompt
    5. 覆盖章节时自动留存历史版本
    6. max_tokens 按每章字数自动上调
    7. 参考蒸馏注入 prompt
    8. 懒加载：restore 不读正文；蒸馏任务上限淘汰
    9. 结构化连续性记忆：解析 / 保守合并 / 按需检索 / 端到端落盘
    10. 三档恢复（重跑本步 / 重跑本章 / 全部重来）与 /restart 路由
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.llm_client import LLMClient  # noqa: E402
from src.creation.engine import NovelInput, NovelWorkflow  # noqa: E402
from src.main import EventBus, SSE_FLUSH_CHARS, SSE_FLUSH_SEC  # noqa: E402

PASS, FAIL = "✅", "❌"
_results: list[bool] = []


def check(cond: bool, label: str, detail: str = "") -> None:
    _results.append(bool(cond))
    print(f"  {PASS if cond else FAIL} {label}" + (f" —— {detail}" if detail else ""))


# ---------------------------------------------------------------- 假的 LLM
class FakeLLM:
    """按脚本产出 delta；可选在指定位置中断。"""

    def __init__(self, chunks: list[str], fail_at: int | None = None):
        self.chunks, self.fail_at = chunks, fail_at
        self.prompts: list[str] = []

    async def chat_stream(self, cfg, messages, role=None, **kw):
        self.prompts.append("\n".join(m.get("content", "") for m in messages))
        for i, c in enumerate(self.chunks):
            if self.fail_at is not None and i == self.fail_at:
                raise RuntimeError("模拟网络中断")
            yield c

    async def close(self):
        pass


def make_wf(tmp: Path, llm: FakeLLM) -> NovelWorkflow:
    inp = NovelInput.from_dict({"title": "测试小说", "words_per_chapter": 2000, "total_words": 10000})
    wf = NovelWorkflow("testwf", inp, {"default": {"api_key": "x", "model": "m"}},
                       tmp, event_queue=EventBus())
    wf.llm = llm          # 换掉真实客户端
    return wf


# ---------------------------------------------------------------- 各项测试
async def test_bus_multi_subscriber() -> None:
    print("\n【1】EventBus 多订阅者不抢事件")
    bus = EventBus()
    q1, q2 = bus.subscribe(), bus.subscribe()
    for i in range(10):
        bus.put_nowait({"event": "chunk", "data": {"delta": str(i)}})
    got1 = [q1.get_nowait()["data"]["delta"] for _ in range(10)]
    got2 = [q2.get_nowait()["data"]["delta"] for _ in range(10)]
    check(got1 == [str(i) for i in range(10)], "订阅者1 收到完整 10 条")
    check(got2 == [str(i) for i in range(10)], "订阅者2 也收到完整 10 条（旧版会被抢走一半）")
    bus.unsubscribe(q1)
    check(bus.subscribers == 1, "断开后队列被注销，不会泄漏")


async def test_sse_aggregation() -> None:
    print("\n【2】SSE delta 聚合")
    from src.main import _sse_stream
    bus = EventBus()
    n = 600
    sse_events: list[dict] = []

    def snap():
        return {"id": "t"}

    def end_fn():
        return True              # 任务已结束

    async def consume():
        # 注意顺序：必须先让生成器建立订阅，再投递事件，
        # 否则事件在订阅前就广播完了，新订阅者收不到（这也是真实场景的行为）
        started = asyncio.Event()
        gen = _sse_stream(bus, snap, end_fn)

        async def feed():
            await started.wait()
            for _ in range(n):
                bus.put_nowait({"event": "chunk", "data": {"step": "writer", "delta": "字"}})
            bus.put_nowait({"event": "progress", "data": {"message": "x"}})

        task = asyncio.create_task(feed())
        started.set()
        async for line in gen:
            if line.startswith("data: "):
                sse_events.append(json.loads(line[6:]))
        await task

    try:
        await asyncio.wait_for(consume(), timeout=15.0)
    except asyncio.TimeoutError:
        check(False, "SSE 流未能在 15 秒内收尾（死循环）")
        return

    chunks = [e for e in sse_events if e["event"] == "chunk"]
    text = "".join(c["data"]["delta"] for c in chunks)
    check(len(text) == n, f"聚合后内容无丢失（{len(text)}/{n} 字）")
    check(len(chunks) <= n // SSE_FLUSH_CHARS + 2,
          f"事件数从 {n} 降到 {len(chunks)}（约 {n // max(1, len(chunks))} 倍压缩）")


async def test_partial_on_failure() -> None:
    print("\n【3】中途断线：内容落盘 partial")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        # 每块 100 字，共 20 块（2000 字），在第 12 块断掉
        llm = FakeLLM([f"段落{i}。" * 20 for i in range(20)], fail_at=12)
        wf = make_wf(tmp, llm)
        partial = "chapters/001-draft.partial.md"
        try:
            await wf._stream("writer", [{"role": "user", "content": "写"}], partial_rel=partial)
            check(False, "应当抛异常")
        except RuntimeError:
            pass
        p = tmp / partial
        check(p.exists(), "断线后 partial 文件存在（旧版这几千字既不在磁盘也不在 state）")
        if p.exists():
            body = p.read_text(encoding="utf-8")
            check(len(body) >= 800, f"已保留 {len(body)} 字，用户可看见并接续")
        check(not (tmp / "chapters" / "001-draft.md").exists(), "正式草稿未被写成残缺版")


async def test_resume_from_partial() -> None:
    print("\n【4】重试续写：partial 作为已写部分拼进 prompt")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        (tmp / "chapters").mkdir(parents=True, exist_ok=True)
        existing = "开头已经写好的内容。" * 40
        (tmp / "chapters" / "001-draft.partial.md").write_text(existing, encoding="utf-8")

        wf = make_wf(tmp, FakeLLM(["续写内容A", "续写内容B"]))
        wf.chapter_outline = "## 第 1 章 测试\n内容"
        wf.chapters[1] = {"no": 1, "draft": "", "polished": "", "memory_updated": False}
        wf.continuity = ""
        wf.background = "背景"

        # 直接驱动 step_chapter 的 writer 分支
        await wf.step_chapter(1)
        got = wf.chapters[1]["draft"]
        check(got.startswith(existing), "草稿以上次的半成品开头，没有从零重跑")
        check("续写内容A" in got and "续写内容B" in got, "续写的新内容已拼上")
        # step_chapter 会连跑 writer → polisher → continuity，要看全部 prompt
        check(any("不要重复" in p for p in wf.llm.prompts), "prompt 里带了「不要重复已写内容」的续写指令")
        check(any(existing[:20] in p for p in wf.llm.prompts), "prompt 里带上了上次已写出的正文")
        check(not (tmp / "chapters" / "001-draft.partial.md").exists(), "成功后 partial 被清理")


def llm_captured_prompt(wf: NovelWorkflow) -> str:
    return wf.llm.prompts[-1] if getattr(wf.llm, "prompts", None) else ""


async def test_version_history() -> None:
    print("\n【5】覆盖章节时留存历史版本")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        wf = make_wf(tmp, FakeLLM([]))
        wf._write("chapters/001-polished.md", "第一版正文")
        wf._write("chapters/001-polished.md", "第二版正文")
        wf._write("chapters/001-polished.md", "第二版正文")   # 内容相同，不该产生新版本
        hist = sorted((tmp / ".history").glob("001-polished-*.md"))
        check(len(hist) == 1, f"只留存真正变化过的版本（{len(hist)} 份，旧版会永久丢掉上一版）")
        if hist:
            check(hist[0].read_text(encoding="utf-8") == "第一版正文", "历史版本内容正确")
        cur = (tmp / "chapters" / "001-polished.md").read_text(encoding="utf-8")
        check(cur == "第二版正文", "当前正文是最新版")


async def test_max_tokens_auto() -> None:
    print("\n【6】max_tokens 按每章字数自动上调")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        wf = make_wf(tmp, FakeLLM([]))
        wf.input.words_per_chapter = 20000     # 上限值
        cfg = wf._cfg("writer", wf._min_tokens_for_chapter())
        need = wf._min_tokens_for_chapter()
        check(cfg.max_tokens >= need,
              f"两万字的章节，max_tokens 从默认 8192 上调到 {cfg.max_tokens}（不再被静默截断）")


async def test_reference_injection() -> None:
    print("\n【7】参考蒸馏注入 prompt")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        dj = Path(td) / "distillation.json"
        dj.write_text(json.dumps({
            "characters": {"张三": {"name": "张三", "role": "主角", "traits": ["沉稳", "寡言"]}},
            "events": [{"summary": "张三初入江湖"}],
            "world": ["以武为尊的世界"], "themes": ["复仇"],
        }, ensure_ascii=False), encoding="utf-8")
        wf = make_wf(tmp, FakeLLM([]))
        wf.set_reference(str(dj), "参考书目")
        blk = wf._reference_block("background")
        check("张三" in blk and "以武为尊" in blk, "背景阶段注入了人物卡与世界观")
        check("不要照搬" in blk, "带上了防照搬的使用原则")
        check("张三" in wf._reference_block("writer"), "写作阶段也注入了人物卡")
        wf.reference = {}
        check(wf._reference_block("writer") == "", "未挂载时不注入任何内容")


async def test_lazy_restore() -> None:
    print("\n【8】启动懒加载：restore 不再逐章读正文")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)

        # 先造一个「有 100 章」的项目
        wf = make_wf(tmp, FakeLLM([]))
        wf.input.chapters = 100
        for no in range(1, 101):
            wf._write(f"chapters/{no:03d}-draft.md", f"# 第 {no} 章 标题{no}\n" + "正文" * 500)
            wf._write(f"chapters/{no:03d}-polished.md", f"# 第 {no} 章 标题{no}\n" + "润色" * 500)
        idx_file = tmp / "chapters" / "index.json"
        check(idx_file.exists(), "生成了持久化索引 chapters/index.json")

        # 统计 restore 期间读文件的次数
        reads = []
        orig_read = NovelWorkflow._read

        def counting_read(self, relative):
            reads.append(relative)
            return orig_read(self, relative)

        NovelWorkflow._read = counting_read
        try:
            wf2 = NovelWorkflow.restore(tmp, {"default": {"api_key": "x"}}, EventBus())
        finally:
            NovelWorkflow._read = orig_read

        body_reads = [r for r in reads if r.startswith("chapters/")]
        check(len(body_reads) == 0,
              f"restore 期间读了 {len(body_reads)} 次章节正文（旧版 100 章 = 200 次）")
        check(len(wf2.chapter_index()) == 100, "索引里 100 章齐全")

        d = wf2.to_dict()
        check(d["chapters_count"] == 100, f"to_dict 报 {d['chapters_count']} 章（不需要加载正文）")
        check(len(d["chapter_states"]) == 100, "chapter_states 100 条")

        # 点开某一章时才真正读盘
        reads.clear()
        NovelWorkflow._read = counting_read
        try:
            c = wf2._chapter(42)
        finally:
            NovelWorkflow._read = orig_read
        check("第 42 章" in (c.get("polished") or ""), "按需加载第 42 章内容正确")
        check(any("042" in r for r in reads), "只有被点开的那一章读了盘")
        check(len([r for r in reads if r.startswith("chapters/")]) <= 2,
              f"点开一章只读了 {len([r for r in reads if r.startswith('chapters/')])} 个文件")


async def test_job_eviction() -> None:
    print("\n【9】蒸馏任务内存淘汰与正文释放")
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    import src.main as M

    d = Path(tempfile.mkdtemp())
    job = M.DistillJob("evict1", "测试书", "正" * 100000, "low", {}, d)
    check(len(job.text) == 100000, "任务持有整本书正文")
    job.release_text()
    check(job.text == "", "结束后正文被释放（旧版常驻内存不回收）")

    # 淘汰：塞入一批已结束的任务，正在跑的不该被动
    M._distill_jobs.clear()
    for i in range(15):
        j = M.DistillJob(f"j{i}", f"书{i}", "", "low", {}, Path(tempfile.mkdtemp()))
        j.status = "done"
        j.finished_at = f"2026-01-{i+1:02d}T00:00:00"
        M._distill_jobs[f"j{i}"] = j
    running = M.DistillJob("running1", "正在跑", "x", "low", {}, Path(tempfile.mkdtemp()))
    running.status = "running"
    M._distill_jobs["running1"] = running
    M._evict_finished_jobs()
    check(len(M._distill_jobs) <= M.MAX_FINISHED_JOBS + 1,
          f"已结束任务被淘汰到 {len(M._distill_jobs)} 个（上限 {M.MAX_FINISHED_JOBS} + 运行中的）")
    check("running1" in M._distill_jobs, "正在运行的任务没有被误淘汰")
    M._distill_jobs.clear()


# ---------------------------------------------------------------- 10~12
SAMPLE_STATE = {
    "summary": "张三潜入档案室。",
    "characters": {
        "张三": {"status": "躲在档案室", "location": "总部大楼", "last_seen": 12,
                "traits": ["左肩有旧伤"]},
        "李四": {"status": "在审讯室", "location": "总部大楼", "last_seen": 12, "traits": []},
        "王五": {"status": "已离开本市", "location": "外地", "last_seen": 3, "traits": []},
    },
    "open_threads": [
        {"id": "t1", "what": "档案室那把丢失的钥匙", "planted_at": 8},
        {"id": "t2", "what": "张三左肩旧伤的来历", "planted_at": 5},
        {"id": "t3", "what": "王五寄出的那封信", "planted_at": 3},
    ],
    "timeline": [{"chapter": c, "event": f"第 {c} 章的事件"} for c in range(1, 13)],
    "facts": ["这座大楼的监控每晚两点重启"],
}


def test_continuity_parse() -> None:
    print("\n【10】连续性状态：容错解析")
    from src.creation.engine import parse_continuity_json
    # 干净 JSON
    ok = parse_continuity_json('{"summary":"x","characters":{}}')
    check(ok.get("summary") == "x", "干净 JSON 正常解析")
    # 代码围栏（模型最常见的格式）
    fenced = '好的，这是结果：\n```json\n{"summary":"y"}\n```\n希望有帮助'
    check(parse_continuity_json(fenced).get("summary") == "y", "去掉代码围栏后解析成功")
    # 前后废话
    check(parse_continuity_json('记忆如下： {"summary":"z"} 以上').get("summary") == "z",
          "前后有解释文字也能解析")
    # 截断（流式中断，大括号没闭合）
    check(parse_continuity_json('{"summary":"a","characters":{"张三":').get("summary") == "a",
          "截断的 JSON 抢救回已完整的字段")
    # 完全不是 JSON → 返回空，由调用方降级，不能抛异常
    check(parse_continuity_json("这是一段普通文字") == {}, "非 JSON 返回空 dict（不抛异常）")
    check(parse_continuity_json("") == {}, "空输入返回空 dict")


def test_continuity_merge() -> None:
    print("\n【11】连续性状态：保守合并（模型漏输出时不丢东西）")
    with tempfile.TemporaryDirectory() as td:
        wf = make_wf(Path(td), FakeLLM([]))
        wf.continuity_state = json.loads(json.dumps(SAMPLE_STATE))

        # 模型这一章只提到了张三，把李四、王五漏了
        new = {
            "summary": "张三找到了钥匙。",
            "characters": {"张三": {"status": "拿到钥匙", "location": "档案室", "last_seen": 13}},
            "open_threads": [{"id": "t1", "what": "档案室那把丢失的钥匙", "planted_at": 8}],
            "resolved": ["t1"],
            "timeline": [{"chapter": 13, "event": "张三拿到钥匙"}],
            "facts": ["档案室的门锁是老式弹子锁"],
        }
        merged = wf._merge_continuity(new, 13)
        chars = merged.get("characters", {})
        check("李四" in chars and "王五" in chars,
              "模型漏掉的人物没有被删掉（旧版会直接消失）")
        check(chars["张三"]["status"] == "拿到钥匙", "出场人物的状态被更新了")
        ids = [t.get("id") for t in merged.get("open_threads", [])]
        check("t1" not in ids, "已回收的伏笔 t1 被移除")
        check("t2" in ids and "t3" in ids, "其余伏笔保留")
        facts = merged.get("facts", [])
        check(len(facts) == 2, f"设定累积到 {len(facts)} 条（旧的没被覆盖）")
        tl = merged.get("timeline", [])
        check(tl and tl[-1]["chapter"] == 13, "时间线按章号追加在末尾")
        check(len(tl) <= 10, f"时间线只留最近 {len(tl)} 条，不会无限增长")

        # 渲染成人可读 Markdown
        from src.creation.engine import render_continuity_md
        md = render_continuity_md(merged)
        check("张三" in md and "未回收伏笔" in md, "渲染出的 Markdown 含人物与伏笔段落")
        check("监控每晚两点重启" in md, "设定段落也在 Markdown 里")


def test_continuity_select() -> None:
    print("\n【12】检索式注入：只带本章用得上的记忆")
    with tempfile.TemporaryDirectory() as td:
        wf = make_wf(Path(td), FakeLLM([]))
        wf.continuity_state = json.loads(json.dumps(SAMPLE_STATE))

        # 本章细纲：只讲张三在档案室找钥匙
        outline = "第 14 章：张三在档案室翻找，终于撬开了抽屉，里面是那把丢失的钥匙。"
        picked = wf._select_continuity(outline)
        check("张三" in picked, "细纲提到的人物被带上")
        check("王五" not in picked, f"本章无关的人物「王五」没有被带进来")
        check("丢失的钥匙" in picked, "与本章相关的伏笔被带上")
        check("监控每晚两点重启" in picked, "已揭示设定全量带上（设定不能按需裁剪）")
        check("第 12 章" in picked, "带了最近的时间线")
        check(len(picked) < 1200, f"注入长度 {len(picked)} 字（全量是 "
                                  f"{len(json.dumps(SAMPLE_STATE, ensure_ascii=False))} 字级别）")

        # 换个细纲，检索结果应该跟着变
        outline2 = "第 15 章：王五在外地收到回信，回忆起当年寄信的经过。"
        picked2 = wf._select_continuity(outline2)
        check("王五" in picked2, "换了细纲后，相关人物跟着变")

        # 空状态降级：老项目只有 continuity.md，没有 state.json
        wf2 = make_wf(Path(td), FakeLLM([]))
        wf2.continuity_state = {}
        check(wf2._select_continuity("任何内容") == "", "没有结构化状态时返回空（由调用方退回旧全文）")

        # 超长记忆要被截断，不能把 prompt 撑爆
        big = json.loads(json.dumps(SAMPLE_STATE))
        big["facts"] = [f"设定 {i}：" + "很长的描述" * 30 for i in range(50)]
        wf.continuity_state = big
        check(len(wf._select_continuity("张三")) <= 2600, "超长记忆被截断到上限内")


async def test_continuity_e2e() -> None:
    print("\n【13】端到端：一章跑完，结构化记忆落盘 + 质检只提示")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        # continuity 这一步返回带代码围栏的 JSON，还夹了一条质检问题
        memory_json = (
            '```json\n'
            '{"summary":"张三撬开抽屉","'
            'characters":{"张三":{"status":"拿到钥匙","location":"档案室","last_seen":1}},'
            '"open_threads":[{"id":"t9","what":"抽屉里的密信","planted_at":1}],'
            '"timeline":[{"chapter":1,"event":"张三撬开抽屉"}],'
            '"facts":["档案室的锁是老式的"],'
            '"issues":[{"type":"设定冲突","detail":"前文说门锁是电子锁","severity":"warn"}]}'
            '\n```'
        )
        llm = FakeLLM([memory_json])
        wf = make_wf(tmp, llm)
        # EventBus 不是 Queue：要先把自己的队列挂上去才能收到广播
        inbox = wf.event_queue.subscribe()
        wf.current_chapter = 1
        c = wf._chapter(1)
        c["draft"] = "# 第 1 章\n草稿"
        c["polished"] = "# 第 1 章\n张三撬开了抽屉。"
        await wf.step_chapter(1)

        state_file = tmp / "memory" / "state.json"
        check(state_file.exists(), "结构化状态落到 memory/state.json")
        state = json.loads(state_file.read_text(encoding="utf-8"))
        check(state.get("characters", {}).get("张三", {}).get("status") == "拿到钥匙",
              "人物状态被正确解析并保存")
        check((tmp / "memory" / "continuity.md").exists(),
              "同时渲染了人可读的 continuity.md")
        check("未回收伏笔" in (tmp / "memory" / "continuity.md").read_text(encoding="utf-8"),
              "Markdown 里能看到伏笔段落")
        check(c["memory_updated"] is True, "该章标记为已更新记忆")

        # 质检问题只发 warn，不抛异常、不改状态
        warns = [e for e in _drain(inbox) if e.get("event") == "warn"]
        check(any("质检" in w["data"].get("message", "") for w in warns),
              f"质检问题以 warn 形式发出（{len(warns)} 条），创作没有被打断")

        # 模型返回非 JSON 时：保留上一版，不崩溃
        llm2 = FakeLLM(["这一章讲的是张三拿到了钥匙，记忆如上。"])
        wf.llm = llm2
        before = json.dumps(wf.continuity_state, ensure_ascii=False)
        c2 = wf._chapter(2)
        c2["draft"] = "# 第 2 章\n草稿"
        c2["polished"] = "# 第 2 章\n正文"
        await wf.step_chapter(2)
        check(json.dumps(wf.continuity_state, ensure_ascii=False) == before,
              "模型没按 JSON 输出时，上一版记忆原样保留（不会清空重来）")


def _seed_progress(wf: NovelWorkflow, broken: int = 3) -> None:
    """造一个「前两章已完成、第 N 章写崩了」的现场，供三档恢复复用。"""
    wf.background, wf.volume_plan = "背景设定：测试世界", "第一卷规划"
    wf.chapter_outline = f"第 {broken} 章细纲"
    wf._write("bible.md", wf.background)
    wf._write(f"volumes/{wf.current_volume:03d}/volume-plan.md", wf.volume_plan)
    wf._write(f"outline/batches/{broken:03d}.md", wf.chapter_outline)
    for no in (1, 2):
        wf._write(f"chapters/{no:03d}-draft.md", f"# 第 {no} 章\n草稿")
        wf._write(f"chapters/{no:03d}-polished.md", f"# 第 {no} 章\n正文")
        wf._write(f"memory/{no:03d}.md", f"第 {no} 章记忆")
    for key in ("background", "background_review", "outline", "review",
                "chapter_outline", "chapter_review"):
        wf.steps[key].status = "done"
    # 崩掉的这一章：正文只写了一半，还留了个 partial
    wf._write(f"chapters/{broken:03d}-draft.md", f"# 第 {broken} 章\n写崩的草稿")
    wf._write(f"chapters/{broken:03d}-draft.partial.md", f"# 第 {broken} 章\n写崩的半成品")
    wf.current_chapter = broken
    wf.current_step = "writer"
    wf.steps["writer"].status, wf.steps["writer"].error = "error", "模拟网络中断"
    wf.status, wf.error_message = "error", "模拟网络中断"
    wf.continuity_state = {"summary": "前情提要",
                           "characters": {"张三": {"status": "活着", "last_seen": 2}}}


def test_restart_modes() -> None:
    print("\n【14】三档恢复：重跑本步 / 重跑本章 / 全部重来")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        wf = make_wf(tmp, FakeLLM([]))

        # ---------- step：只重跑出错的那一步 ----------
        _seed_progress(wf, broken=3)
        wf.prepare_restart("step")
        check(wf.steps["writer"].status == "pending", "step：出错的那一步回到待办")
        check(wf.steps["writer"].error == "", "step：错误信息被清掉")
        check(wf.steps["background"].status == "done" and wf.steps["outline"].status == "done",
              "step：前面的背景设定 / 卷规划原样保留")
        check(wf.steps["chapter_outline"].status == "done", "step：细纲保留")
        check((tmp / "chapters" / "003-draft.md").exists(), "step：正文不动（是重跑，不是重写）")
        check(wf.status == "pending" and wf.error_message == "", "step：状态恢复为可运行")

        # 不在 error 状态时要拒绝，否则用户点了没反应还以为生效了
        try:
            wf.prepare_restart("step")
            check(False, "step：非出错状态下应当拒绝")
        except ValueError as exc:
            check("重跑本章" in str(exc), f"step：非出错状态被拒绝并提示换档 —— {exc}")

        try:
            wf.prepare_restart("随便填")
            check(False, "未知档位应当报错")
        except ValueError as exc:
            check("未知的重启方式" in str(exc), f"未知档位被挡下 —— {exc}")

        # ---------- chapter：清掉当前这一章，细纲保留 ----------
        _seed_progress(wf, broken=3)
        wf.prepare_restart("chapter")
        check(not (tmp / "chapters" / "003-draft.md").exists(), "chapter：本章草稿被清除")
        check(not (tmp / "chapters" / "003-draft.partial.md").exists(),
              "chapter：连半成品一起清掉（否则会顺着崩掉的地方续写）")
        check(3 not in wf.chapter_index(), "chapter：章节索引同步剔除")
        saved_idx = json.loads((tmp / "chapters" / "index.json").read_text(encoding="utf-8"))["chapters"]
        check("3" not in saved_idx, "chapter：索引落盘同步（不然界面还显示这章已完成）")
        check((tmp / "chapters" / "002-polished.md").exists(), "chapter：前面已完成的章节毫发无损")
        check(wf.steps["chapter_outline"].status == "done",
              "chapter：细纲保留（按批生成，单章重写不该连累同批其他章）")
        check(wf.steps["writer"].status == "pending" and wf.steps["polisher"].status == "pending"
              and wf.steps["continuity"].status == "pending",
              "chapter：正文 / 润色 / 记忆三步重置")
        check(wf.current_step == "writer", "chapter：从主笔重新开始")

        # ---------- all：推倒重来，但输入设定必须留下 ----------
        _seed_progress(wf, broken=3)
        wf.prepare_restart("all")
        check(wf.background == "" and wf.volume_plan == "" and wf.chapter_outline == "",
              "all：内存里的产出全部清空")
        check(wf.continuity_state == {}, "all：连续性记忆重置（否则新书带着旧人物开局）")
        leftover = sorted(p.name for p in (tmp / "chapters").glob("*.md"))
        check(not leftover, f"all：磁盘上的章节全部推倒（剩余 {leftover}）")
        check(all(s.status == "pending" for s in wf.steps.values()), "all：所有步骤回到待办")
        check(wf.current_chapter == wf.input.start_chapter, f"all：从第 {wf.current_chapter} 章重新开始")
        project = json.loads((tmp / "project.json").read_text(encoding="utf-8"))
        check(project.get("title") == "测试小说", "all：输入设定（书名 / 字数 / 章节数）完整保留")
        check((tmp / "chapters").is_dir() and (tmp / "memory").is_dir() and (tmp / "partial").is_dir(),
              "all：目录结构重建（否则下一步写文件直接崩）")


def test_restart_api() -> None:
    print("\n【15】恢复接口：POST /api/workflows/{id}/restart 走真实 HTTP")
    import time

    import src.main as M
    from src import config
    from fastapi.testclient import TestClient

    class _FakeTask:
        """模拟一个僵住的后台任务：只关心它有没有被 cancel。"""

        def __init__(self) -> None:
            self.cancelled = False

        def done(self) -> bool:
            return False

        def cancel(self) -> None:
            self.cancelled = True

        def __await__(self):
            async def _noop() -> None:
                return None
            return _noop().__await__()

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        saved = (config.CREATION_DIR, config.DISTILL_DIR, config.TRASH_DIR)
        config.CREATION_DIR, config.DISTILL_DIR = tmp / "小说创作", tmp / "蒸馏"
        config.TRASH_DIR = tmp / ".trash"
        for d in (config.CREATION_DIR, config.DISTILL_DIR, config.TRASH_DIR):
            d.mkdir(parents=True, exist_ok=True)
        wf = None
        try:
            # 关键：先起 TestClient（此时目录是空的，startup 里的 restore_all 不会
            # 把我们要用的项目重新 restore 一遍、覆盖掉 M._workflows 里的引用）
            with TestClient(M.app) as client:
                wf = make_wf(config.CREATION_DIR / "proj", FakeLLM([]))
                bus = M.EventBus()
                M._workflows[wf.id], M._workflow_buses[wf.id] = wf, bus
                inbox = bus.subscribe()
                ran: list[str] = []

                async def fake_run() -> None:
                    ran.append("run")
                    wf.status = "pending"

                wf.run = fake_run          # 不真的去调模型

                # 1) chapter 档：先掐掉僵住的旧任务，再重新拉起
                stuck = _FakeTask()
                M._workflow_tasks[wf.id] = stuck
                _seed_progress(wf, broken=3)
                r = client.post(f"/api/workflows/{wf.id}/restart", json={"mode": "chapter"})
                time.sleep(0.2)            # 让后台 task 有机会跑起来
                check(r.status_code == 200, f"chapter 档重启返回 {r.status_code}")
                check(stuck.cancelled is True, "重启前先取消了可能僵住的旧任务（否则两个流程抢着写同一批文件）")
                check(ran == ["run"], "重启后确实重新拉起了流程")
                check(r.json()["status"] == "pending", "接口返回待运行状态")
                events = [e for e in _drain(inbox) if e.get("event") == "restart"]
                check(any(e["data"].get("mode") == "chapter" for e in events),
                      f"前端能收到 restart 事件（{len(events)} 条），不会卡在旧画面")

                # 2) 不传 body 时按 step 处理
                _seed_progress(wf, broken=3)
                r = client.post(f"/api/workflows/{wf.id}/restart")
                check(r.status_code == 200, f"不传 body 时按 step 处理（{r.status_code}）")

                # 3) all 档
                _seed_progress(wf, broken=3)
                r = client.post(f"/api/workflows/{wf.id}/restart", json={"mode": "all"})
                check(r.status_code == 200, "all 档重启成功")
                check(wf.background == "", "all 档：后台确实清空了产出")

                # 4) 老的 /retry 仍然可用（等价于 step）
                _seed_progress(wf, broken=3)
                r = client.post(f"/api/workflows/{wf.id}/retry")
                check(r.status_code == 200, f"旧 /retry 接口仍然可用（{r.status_code}）")
                check(wf.steps["writer"].status == "pending", "/retry 等价于 step 档")

                # 5) 卡在 running：这才是最常见的「卡住了」，step 档必须放行
                _seed_progress(wf, broken=3)
                wf.status = "running"          # 卡住的样子：状态还在跑，其实早没动静了
                r = client.post(f"/api/workflows/{wf.id}/restart", json={"mode": "step"})
                check(r.status_code == 200,
                      f"卡在 running 时 step 档也放行（{r.status_code}，不处理的话会撞 409，用户只能被迫选更大代价的档）")

                # 6) 非法参数与不存在的 id
                r = client.post(f"/api/workflows/{wf.id}/restart", json={"mode": "boom"})
                check(r.status_code == 400, f"非法档位返回 {r.status_code}（应为 400）")
                r = client.post("/api/workflows/不存在的id/restart", json={"mode": "step"})
                check(r.status_code == 404, f"不存在的项目返回 {r.status_code}（应为 404）")
        finally:
            if wf is not None:
                for store in (M._workflows, M._workflow_buses, M._workflow_tasks):
                    store.pop(wf.id, None)
            config.CREATION_DIR, config.DISTILL_DIR, config.TRASH_DIR = saved


def test_fallback_config() -> None:
    """备用端点：不同服务商的 Key 必须能分开配。

    以前备用端点只有 base_url / model 两个字段，Key 一律复用主端点的 ——
    换个厂商就必然 401，备用形同虚设。
    """
    print("\n【16】备用端点：独立的 Key")
    import src.main as M
    from src import config as _cfg
    from src.llm_client import LLMConfig

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        # SETTINGS_FILE 是模块加载时由 CONFIG_DIR 算出来的常量，改 CONFIG_DIR 不会带着它变，
        # 两个必须一起改，否则测试会写到用户真实的配置文件上。
        saved = (_cfg.CONFIG_DIR, _cfg.SETTINGS_FILE)
        _cfg.CONFIG_DIR = tmp / ".config"
        _cfg.SETTINGS_FILE = _cfg.CONFIG_DIR / "settings.json"
        _cfg.CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        try:
            # ---------- 1. 解析：备用填了自己的 Key 就用它 ----------
            cfg = LLMConfig.from_dict({
                "api_key": "sk-main-key-0001", "base_url": "https://api.a.com/v1", "model": "mA",
                "fallback": {"base_url": "https://api.b.com/v1", "model": "mB",
                             "api_key": "sk-fallback-key-0002"},
            })
            check(cfg.fallback is not None, "备用端点被解析出来")
            check(cfg.fallback.api_key == "sk-fallback-key-0002",
                  f"备用用自己的 Key（{cfg.fallback.api_key}），不是主端点的")
            check(cfg.api_key == "sk-main-key-0001", "主端点的 Key 不受影响")
            check(cfg.fallback.base_url == "https://api.b.com/v1", "备用的 URL 独立")

            # ---------- 2. 解析：备用没填 Key 才回落（同一服务商换域名） ----------
            cfg2 = LLMConfig.from_dict({
                "api_key": "sk-main-key-0001", "base_url": "https://api.a.com/v1", "model": "mA",
                "fallback": {"base_url": "https://mirror.a.com/v1", "model": "mA"},
            })
            check(cfg2.fallback.api_key == "sk-main-key-0001",
                  "备用没填 Key 时回落主端点（兼容同一服务商换域名）")

            # ---------- 3. 掩码：备用的 Key 不能明文回传给浏览器 ----------
            raw = {"api_key": "sk-main-key-0001",
                   "fallback": {"base_url": "https://api.b.com/v1", "api_key": "sk-fallback-key-0002"}}
            _cfg_masked = json.loads(json.dumps(raw))
            M._mask_key(_cfg_masked)
            check("****" in _cfg_masked["api_key"], "主端点 Key 已掩码")
            check("****" in _cfg_masked["fallback"]["api_key"],
                  "备用端点 Key 同样掩码（GET /api/settings 不再明文外泄）")
            check("sk-fallback-key-0002" not in json.dumps(_cfg_masked), "响应里搜不到备用 Key 原文")

            # ---------- 4. 合并：掩码回传时不能把 **** 写进文件 ----------
            # 真实流程是「先落盘真实配置 → GET 拿到掩码 → 改别的字段 → 保存」，
            # 所以这里先写一份到磁盘，再模拟掩码回传。
            M._save_settings({"default": json.loads(json.dumps(raw))})
            masked = json.loads(json.dumps(raw))
            M._mask_key(masked)
            merged = M._merge_settings({"default": masked}, [])
            check(merged["default"]["fallback"]["api_key"] == "sk-fallback-key-0002",
                  f"掩码回传时备用 Key 保留原值（得到 {merged['default']['fallback']['api_key']!r}）")
            check(merged["default"]["api_key"] == "sk-main-key-0001",
                  f"主端点 Key 同样保留原值（得到 {merged['default']['api_key']!r}）")
        finally:
            _cfg.CONFIG_DIR, _cfg.SETTINGS_FILE = saved


def test_prompt_store() -> None:
    """创作 + 蒸馏的每个环节提示词都要可查看、可修改、可回退，变量替换要宽容。"""
    print("\n【17】提示词存储：创作 + 蒸馏，可查看 / 可修改 / 可回退")
    from src import prompt_store as P

    # ---------- 1. safe_format：漏写占位符不崩，原样保留 ----------
    check(P.safe_format("你好 {name}，{missing}", name="张三") == "你好 张三，{missing}",
          "没提供的占位符保持字面量（不 KeyError 整章崩掉）")
    check(P.safe_format("JSON 示例 {\"summary\": 1}", foo="x") == "JSON 示例 {\"summary\": 1}",
          "非标识符的 {（如 JSON 示例）不被误伤")

    # ---------- 2. 出厂默认值齐全：创作 11 环节（含机器审稿 + 改编三连）+ 蒸馏 8 环节 ----------
    check(list(P.GROUPS) == ["creation", "distill"], f"两条流水线（实际 {P.GROUPS}）")
    check(len(P.DEFAULTS["creation"]) == 11,
          f"创作组默认提示词覆盖 11 个环节（实际 {len(P.DEFAULTS['creation'])}）")
    for step in ("background", "outline", "chapter_outline", "writer", "polisher", "continuity",
                 "archiver", "review", "adapt_plan", "adapt_setting", "adapt_structure"):
        check(step in P.DEFAULTS["creation"]
              and P.DEFAULTS["creation"][step]["system"] and P.DEFAULTS["creation"][step]["user"],
              f"创作 · {step} 有 system + user")
    check(len(P.DEFAULTS["distill"]) == 8,
          f"蒸馏组默认提示词覆盖 8 个环节（实际 {len(P.DEFAULTS['distill'])}）")
    for step in ("extract", "merge", "finalize", "overview",
                 "digest_cast", "digest_world", "chapter_outline", "style"):
        check(step in P.DEFAULTS["distill"]
              and P.DEFAULTS["distill"][step]["system"] and P.DEFAULTS["distill"][step]["user"],
              f"蒸馏 · {step} 有 system + user")
    # 两组各自都有中文标签、都标了可用占位符，否则提示词页会显示成原始英文 key
    for g in P.GROUPS:
        check(all(s in P.LABELS[g] for s in P.DEFAULTS[g]), f"{g} 组每个环节都有中文标签")
        check(all(s in P.VARS[g] for s in P.DEFAULTS[g]), f"{g} 组每个环节都列了可用占位符")

    # ---------- 3. 加载 / 覆盖 / 回退 ----------
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        f = tmp / "prompts.json"
        f.write_text(json.dumps({
            "creation": {"writer": {"system": "SYS", "user": "写第 {chapter_no} 章"}},
            "distill": {"extract": {"system": "ESYS", "user": "抽取 {title} 的 {marker}"}},
        }), encoding="utf-8")
        P.load_prompts(f)
        allp = P.get_all()

        check(allp["creation"]["writer"]["overridden"] is True, "创作·改过的环节标记为 overridden")
        check(allp["creation"]["writer"]["system"] == "SYS"
              and allp["creation"]["writer"]["user"] == "写第 {chapter_no} 章", "创作·改过的提示词生效")
        check(allp["creation"]["polisher"]["overridden"] is False, "创作·没改过的环节回退默认")
        check(P.user("writer", "creation", chapter_no=5) == "写第 5 章",
              "创作·改过的 user 提示词变量正常替换")

        check(allp["distill"]["extract"]["overridden"] is True, "蒸馏·改过的环节标记为 overridden")
        check(P.user("extract", "distill", title="某书", marker="第3章") == "抽取 某书 的 第3章",
              "蒸馏·改过的 user 提示词变量正常替换")
        check(allp["distill"]["merge"]["overridden"] is False, "蒸馏·没改过的环节回退默认")
        # 两组相互独立：改了创作，蒸馏的 extract 不该跟着变
        check(P.user("extract", "distill", title="某书", marker="第3章") == "抽取 某书 的 第3章"
              and P.user("writer", "creation", chapter_no=5) == "写第 5 章",
              "两组各自读自己的值，互不污染")
        check(P.user("extract", "creation") == "" and P.system("extract", "creation") == "",
              "拿创作组的名去查蒸馏环节返回空串，不抛异常")

        # 保存 + 持久化：同路径重新加载后改动还在
        P.save("creation", "writer", "SYS2", "重写 {chapter_no}")
        P.save("distill", "merge", "MSYS", "去重 {items}")
        P.load_prompts(f)
        check(P.get_all()["creation"]["writer"]["user"] == "重写 {chapter_no}",
              "创作·保存后落盘，重新加载改动仍在")
        check(P.get_all()["distill"]["merge"]["user"] == "去重 {items}",
              "蒸馏·保存后落盘，重新加载改动仍在")

        # 只落盘「被改过的环节」：没改过的不该写进文件，否则以后优化出厂提示词用户享用不到
        disk = json.loads(f.read_text(encoding="utf-8"))
        check("distill" in disk and "extract" in disk["distill"], "磁盘只记录被改过的蒸馏环节")
        check(sorted(disk["creation"].keys()) == ["writer"],
              f"磁盘只记录被改过的创作环节（实际 {sorted(disk['creation'].keys())}）")

        # 单环节回退默认（按组，不会把另一组的改动一起回退掉）
        P.reset("creation", "writer")
        check(P.get_all()["creation"]["writer"]["overridden"] is False, "单环节回退默认")
        check(P.system("writer", "creation") == P.DEFAULTS["creation"]["writer"]["system"],
              "回退后内容等同出厂默认")
        check(P.get_all()["distill"]["merge"]["overridden"] is True,
              "回退创作组不影响蒸馏组的改动")

        # 整组回退
        P.save("creation", "polisher", "X", "Y")
        P.reset("creation")
        check(P.get_all()["creation"]["polisher"]["overridden"] is False, "整组回退生效")
        check(P.get_all()["distill"]["merge"]["overridden"] is True, "整组回退不波及其它组")

        # 全部回退
        P.save("distill", "overview", "X", "Y")
        P.reset()
        check(P.get_all()["distill"]["overview"]["overridden"] is False, "全部回退生效")

        # ---------- 4. 兼容旧格式：早期只有创作一组，是扁平结构 ----------
        f2 = tmp / "old.json"
        f2.write_text(json.dumps({"polisher": {"system": "OLD", "user": "U"}}), encoding="utf-8")
        P.load_prompts(f2)
        check(P.get_all()["creation"]["polisher"]["system"] == "OLD",
              "兼容旧版扁平 prompts.json（自动归入创作组）")

        # ---------- 5. 文件损坏 / 内容非法时不能让服务起不来 ----------
        for bad in ("{不是 JSON", "[]", "null", "{\"creation\": \"字符串\"}"):
            f3 = tmp / "bad.json"
            f3.write_text(bad, encoding="utf-8")
            P.load_prompts(f3)
            check(P.system("polisher", "creation") == P.DEFAULTS["creation"]["polisher"]["system"],
                  f"提示词文件损坏时回退默认（{bad[:12]}）")

        # 写入非法环节 / 分组要报错，不能静默写坏 store
        try:
            P.save("creation", "不存在的环节", "a", "b")
            check(False, "保存未知环节应抛 KeyError")
        except KeyError:
            check(True, "保存未知环节抛 KeyError")
        try:
            P.save("不存在的分组", "writer", "a", "b")
            check(False, "保存未知分组应抛 KeyError")
        except KeyError:
            check(True, "保存未知分组抛 KeyError")

    # 还原全局 store（指向真实配置文件，通常不存在 → 回退默认），避免影响其它测试
    from src import config as _cfg
    P.load_prompts(_cfg.PROMPTS_FILE)


async def test_prompts_take_effect() -> None:
    """光有「能存能取」不够 —— 改完必须真的发到模型手里。

    这是整个提示词功能最容易做假的地方：API 返回 200、页面显示已保存，
    但引擎里如果还留着一行 prompts.XXX_SYSTEM 的硬编码，用户改了半天
    等于白改。所以这里拿假 LLM 把真正发出去的 messages 抓下来比对。
    """
    print("\n【18】改完提示词，引擎真的会用（创作 + 蒸馏，抓实际请求）")
    from src import prompt_store as P
    from src import config as _cfg
    from src.distill.engine import DistillJob

    try:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            P.load_prompts(tmp / "prompts.json")

            # ================= 创作：润色环节 =================
            P.save("creation", "polisher", "自定义润色系统提示词XYZ",
                   "请润色第 {chapter_no} 章：{draft}")
            wf = make_wf(tmp / "wf", FakeLLM(["正文"]))
            wf.chapter_outline = "## 第 1 章\n内容"
            wf.chapters[1] = {"no": 1, "draft": "草稿原文ABC", "polished": "", "memory_updated": False}
            wf.continuity = ""
            wf.background = "背景"
            await wf.step_chapter(1)

            sent = "\n".join(wf.llm.prompts)
            check("自定义润色系统提示词XYZ" in sent, "创作：改过的润色 system 提示词真的发给了模型")
            check("请润色第 1 章：草稿原文ABC" in sent, "创作：改过的 user 模板变量已按章号/草稿替换")
            check("你是一位严格的小说编辑" not in sent, "创作：出厂润色提示词已被替换，没有两份并存")

            # 占位符漏写时不该让整章崩掉
            P.save("creation", "polisher", "润色 {chapter_no} 章，这里故意写个 {不存在的变量}",
                   "草稿：{draft}")
            wf2 = make_wf(tmp / "wf2", FakeLLM(["正文"]))
            wf2.chapter_outline = "## 第 1 章\n内容"
            wf2.chapters[1] = {"no": 1, "draft": "D2", "polished": "", "memory_updated": False}
            wf2.continuity = ""
            wf2.background = "背景"
            try:
                await wf2.step_chapter(1)
            except Exception as exc:
                check(False, f"提示词里写了未知占位符不该中断创作（{exc}）")
            else:
                check("{不存在的变量}" in "\n".join(wf2.llm.prompts),
                      "创作：未知占位符原样保留，创作没有中断")

            # ================= 蒸馏：抽取 / 合并 =================
            captured: list[tuple] = []

            class StubLLM:
                async def chat(self, cfg, messages, json_mode=False, role=None, **kw):
                    captured.append((role, json_mode, messages))
                    return json.dumps({
                        "characters": [{"name": "张三"}, {"name": "李四"}, {"name": "王五"}],
                        "events": [{"summary": "事件一", "characters": [], "significance": "", "marker": "第1章"}],
                        "world": ["设定"], "themes": ["主题"],
                    }, ensure_ascii=False)

                async def close(self):
                    pass

            P.save("distill", "extract", "自定义抽取系统提示词QQQ",
                   "抽取《{title}》的 {marker}，深度 {depth}")
            job = DistillJob("job1", "测试书", "第一章 内容。" * 60, "low",
                             {"default": {"api_key": "x", "base_url": "http://127.0.0.1:1", "model": "m"}},
                             tmp / "dist")
            job.llm = StubLLM()
            await job._extract_chunk("第1章", "原文内容")

            check(bool(captured), "蒸馏：抽取环节确实调用了模型")
            check(captured[0][2][0]["content"] == "自定义抽取系统提示词QQQ",
                  "蒸馏：改过的抽取 system 提示词真的发给了模型")
            check(captured[0][2][1]["content"] == "抽取《测试书》的 第1章，深度 low",
                  "蒸馏：改过的 user 模板变量已替换（书名/位置/深度）")
            check(captured[0][0] == "distiller" and captured[0][1] is True,
                  "蒸馏：抽取仍按 distiller 角色、json_mode 发送（改提示词不影响调用方式）")

            # 合并（实体去重）：2026-12-10 起只让模型回「编号→编号」，不再让它誊写整份状态。
            # 这里同样要抓实际发出去的提示词——否则「改了提示词不生效」这种问题看不出来。
            P.save("distill", "merge", "自定义合并系统提示词MMM",
                   "去重 {n_items} 条：{items} / {candidates}")
            # 必须先有一条旧人物：没有候选时按设计不发请求（省一次调用），那样就抓不到提示词了
            job.state.characters = {"张三": {"name": "张三", "role": "主角",
                                             "traits": ["冷静"], "events": []}}

            class StubMerge:
                async def chat(self, cfg, messages, json_mode=False, role=None, **kw):
                    captured.append((role, json_mode, messages))
                    return '{"matches": [{"id": 0, "candidate": "c0"}]}'

                async def chat_stream(self, cfg, messages, **kwargs):
                    yield await self.chat(cfg, messages, **kwargs)

                async def close(self):
                    pass

            job.llm = StubMerge()
            await job._llm_merge([{"characters": [{"name": "张三丰", "role": "",
                                                   "traits": ["飘逸"], "events": []}],
                                   "events": [], "world": [], "themes": []}])
            check(captured[-1][2][0]["content"] == "自定义合并系统提示词MMM",
                  "蒸馏：改过的合并 system 提示词真的发给了模型")
            merge_user = captured[-1][2][1]["content"]
            check(merge_user.startswith("去重 1 条：") and "张三丰" in merge_user and "c0" in merge_user,
                  "蒸馏：合并 user 模板拿到了 items / candidates 实际内容")
            check("张三丰" not in job.state.characters and "张三" in job.state.characters,
                  "蒸馏：模型回的编号被真的执行了（新写法并进旧条目）")

            # 两组互不串味：改创作不该影响蒸馏发出去的内容
            check("自定义润色系统提示词XYZ" not in "\n".join(m["content"] for m in captured[-1][2]),
                  "改创作组的提示词不会串到蒸馏的请求里")
    finally:
        # 复原全局 store，别把自定义提示词留给后面的测试
        P.load_prompts(_cfg.PROMPTS_FILE)


def test_connection_test_inherits() -> None:
    """配置页的「测试连接」必须测运行时真正会用的配置，不能测一份残缺的。

    配置页只回传该角色的显式覆盖。用户给主笔单独换个模型时只填 model，
    base_url 留空靠继承 —— 以前后端直接拿这份残缺配置去建 LLMConfig，
    缺的 base_url 回落成 api.openai.com，测试就报 401；而真实创作走的是
    合并后的配置、完全正常。测试按钮把一个好模型报成坏的，比不测还糟。
    """
    print("\n【19】测试连接：按运行时规则补齐配置（不会误报坏模型）")
    import src.main as M
    from src import config as _cfg
    from src.llm_client import LLMConfig

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        saved = (_cfg.CONFIG_DIR, _cfg.SETTINGS_FILE)
        _cfg.CONFIG_DIR = tmp / ".config"
        _cfg.SETTINGS_FILE = _cfg.CONFIG_DIR / "settings.json"
        _cfg.CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        try:
            _cfg.SETTINGS_FILE.write_text(json.dumps({
                "default": {"api_key": "sk-main-0001", "base_url": "https://gw.example.com/v1",
                            "model": "m-default", "timeout": 300},
                # 只写了 model：其余靠继承（用户给主笔换模型时的典型填法）
                "writer": {"model": "m-writer"},
                "polisher": {"api_key": "sk-polish-0002", "model": "m-polisher"},
            }, ensure_ascii=False), encoding="utf-8")
            M._settings_cache = None   # 换盘了，缓存必须失效

            # ---------- 1. 只填 model 的角色：base_url / api_key 必须继承 ----------
            merged = M._merge_test_config("writer", {"model": "m-writer"})
            cfg = LLMConfig.from_dict(merged)
            check(cfg.base_url == "https://gw.example.com/v1",
                  f"只填 model 时 base_url 继承 default（实际 {cfg.base_url}）")
            check(cfg.api_key == "sk-main-0001", "只填 model 时 api_key 继承 default")
            check(cfg.model == "m-writer", "model 用角色自己的覆盖值")
            check(cfg.timeout == 300, "timeout 之类的其它字段也一并继承")

            # ---------- 2. 填了部分字段的角色：已填的优先，没填的继承 ----------
            cfg2 = LLMConfig.from_dict(M._merge_test_config(
                "polisher", {"api_key": "sk-polish-0002", "model": "m-polisher"}))
            check(cfg2.api_key == "sk-polish-0002", "角色自己的 api_key 不被 default 盖掉")
            check(cfg2.base_url == "https://gw.example.com/v1", "角色的 base_url 仍继承 default")

            # ---------- 3. 空串表示「没填」，不能盖掉有效值 ----------
            cfg3 = LLMConfig.from_dict(M._merge_test_config(
                "writer", {"model": "m-writer", "base_url": ""}))
            check(cfg3.base_url == "https://gw.example.com/v1", "回传空 base_url 视作未填，仍继承")

            # ---------- 4. 掩码 Key 的还原 ----------
            cfg4 = LLMConfig.from_dict(M._merge_test_config(
                "writer", {"api_key": "sk-ma****001", "model": "m-writer"}))
            check(cfg4.api_key == "sk-main-0001", "掩码 Key 被还原成真实值（继承来的那份）")

            # ---------- 5. 备用端点：用自己的 base_url，Key 没单独配才回落 ----------
            _cfg.SETTINGS_FILE.write_text(json.dumps({
                "default": {"api_key": "sk-main-0001", "base_url": "https://gw.example.com/v1",
                            "model": "m-default",
                            "fallback": {"base_url": "https://fb.example.com/v1", "model": "m-fb"}},
            }, ensure_ascii=False), encoding="utf-8")
            M._settings_cache = None
            cfg5 = LLMConfig.from_dict(M._merge_test_config(
                "default（备用）", {"base_url": "https://fb.example.com/v1", "model": "m-fb"}))
            check(cfg5.base_url == "https://fb.example.com/v1", "测备用时用备用自己的 URL")
            check(cfg5.api_key == "sk-main-0001", "备用没单独配 Key 时回落到主端点的")
        finally:
            _cfg.CONFIG_DIR, _cfg.SETTINGS_FILE = saved
            M._settings_cache = None


def _drain(q) -> list[dict]:
    out = []
    while True:
        try:
            out.append(q.get_nowait())
        except Exception:
            return out


async def main() -> None:
    print("NovelForge 修复回归测试".center(60, "="))
    await test_bus_multi_subscriber()
    await test_sse_aggregation()
    await test_partial_on_failure()
    await test_resume_from_partial()
    await test_version_history()
    await test_max_tokens_auto()
    await test_reference_injection()
    await test_lazy_restore()
    await test_job_eviction()
    test_continuity_parse()
    test_continuity_merge()
    test_continuity_select()
    await test_continuity_e2e()
    test_restart_modes()
    test_restart_api()
    test_fallback_config()
    test_prompt_store()
    await test_prompts_take_effect()
    test_connection_test_inherits()
    ok = sum(_results)
    print("\n" + "=" * 60)
    print(f"结果：{ok}/{len(_results)} 项通过")
    if ok != len(_results):
        sys.exit(1)


if __name__ == "__main__":
    asyncio.run(main())
