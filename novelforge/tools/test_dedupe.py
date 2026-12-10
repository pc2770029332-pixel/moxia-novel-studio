"""实体去重测试：验证「只判断、不誊写」这条路真的把请求体积压住了。

★ 这个文件存在的理由（2026-12-10）
    旧实现让模型输出「合并后的完整状态」，跑到 200 章时输入输出都是 60 万字，
    每次合并必失败，而且**失败是静默的**——只发一条 warn，产物照出，
    没人会发现人物卡其实从没合并过。这种「功能死了、测试还绿」的坑，
    必须用「请求体积」这种可量化的东西盯住，光测「跑通了」没用。

所以这里除了正确性，还有一条硬断言：
    同一批新增，历史从 20 条涨到 800 条，发给模型的提示词长度**不能跟着涨**。
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.distill import dedupe                      # noqa: E402
from src.distill.engine import DistillJob           # noqa: E402
from src import prompt_store                        # noqa: E402

_fail = 0


def check(cond: bool, msg: str) -> None:
    global _fail
    print(("  ✅ " if cond else "  ❌ ") + msg)
    if not cond:
        _fail += 1


class FakeLLM:
    """按提示词里的编号回一个固定的 matches，不联网、不花钱。

    reply 可以直接给，也可以给一个函数（拿提示词算答案）。
    """

    def __init__(self, reply):
        self.reply = reply
        self.prompts: list[str] = []

    async def chat(self, cfg, messages, json_mode=False, role="", **kw):
        text = "\n".join(m.get("content", "") for m in messages)
        self.prompts.append(text)
        return self.reply(text) if callable(self.reply) else self.reply

    async def chat_stream(self, cfg, messages, role="", **kw):
        yield await self.chat(cfg, messages, role=role)

    async def close(self):
        pass


def make_job(tmp: Path) -> DistillJob:
    settings = {"distiller": {"api_key": "x", "base_url": "https://example.com/v1",
                              "model": "m", "max_tokens": 269980, "retries": 0}}
    return DistillJob("t1", "测试书", "正文", "medium", settings, tmp / "out")


def test_similarity() -> None:
    print("\n▶ 相似度")
    check(dedupe.similarity("李云飞", "李云飞。") == 1.0, "只差标点 → 1.0")
    s = dedupe.similarity("李云", "李云飞")
    check(0.7 <= s < 1.0, f"子串关系 → 0.7~1.0（实得 {s:.2f}）")
    s = dedupe.similarity("1183号地下城位于地表500米", "人联1183号地下城位于地球地表500米深处")
    check(s >= 0.45, f"同一句话的两种写法 → 过候选门槛（实得 {s:.2f}）")
    check(dedupe.similarity("张三", "李四") == 0.0, "完全无关 → 0")
    check(dedupe.similarity("", "张三") == 0.0, "空串 → 0")


def test_candidates() -> None:
    print("\n▶ 候选挑选")
    pool = ["李云", "李云飞", "王五", "张三", "人联1183号地下城位于地球地表500米深处"]
    idx = dedupe.CandidateIndex(pool)
    picks = idx.pick("李云飞")
    check(picks and picks[0].text == "李云飞", "完全同名排第一")
    check(len(picks) <= 5, "候选数不超过 k")
    picks = idx.pick("1183号地下城位于地表500米")
    check(any("1183" in p.text for p in picks), "长句能靠二元组找到候选")
    check(idx.pick("完全不相干的一句话") == [], "无相似项时返回空（省一次调用）")


def test_merge_helpers() -> None:
    print("\n▶ 合并动作")
    chars = {
        "李云": {"name": "李云", "role": "男主", "traits": ["冷静"], "events": ["开场救人"]},
        "李云飞": {"name": "李云飞", "role": "", "traits": ["冷静", "狠辣"], "events": ["斩妖"]},
    }
    ok = dedupe.merge_character(chars, keep="李云", drop="李云飞")
    check(ok and "李云飞" not in chars, "合并后旧键被删掉")
    check(chars["李云"]["traits"] == ["冷静", "狠辣"], "特征并集去重")
    check(chars["李云"]["events"] == ["开场救人", "斩妖"], "事迹并集")
    check(chars["李云"]["role"] == "男主", "身份保留已有的")
    check(dedupe.merge_character(chars, keep="李云", drop="不存在") is False, "不存在的键不报错、返回 False")

    items = ["地下城位于地表500米", "人联1183号地下城位于地球地表500米深处", "太阳氦闪倒计时"]
    out = dedupe.merge_text_list(items, keep="地下城位于地表500米",
                                 drop="人联1183号地下城位于地球地表500米深处")
    check(len(out) == 2 and "人联1183号地下城位于地球地表500米深处" in out, "留信息更全的那条")


def test_prompt_size_is_bounded() -> None:
    """★ 核心回归：历史变大，请求不能跟着变大。"""
    print("\n▶ 请求体积不随历史增长")

    def run(pool_size: int) -> int:
        async def go() -> int:
            with tempfile.TemporaryDirectory() as td:
                job = make_job(Path(td))
                job.state.characters = {
                    f"旧人物{i}": {"name": f"旧人物{i}", "role": "配角",
                                   "traits": ["沉默"], "events": ["做过一件事"]}
                    for i in range(pool_size)
                }
                job.state.characters["李云"] = {"name": "李云", "role": "男主",
                                                "traits": ["冷静"], "events": ["开场救人"]}
                fake = FakeLLM('{"matches": [{"id": 0, "candidate": "c0"}]}')
                job.llm = fake
                batch = [{"characters": [{"name": "李云飞", "role": "", "traits": ["狠辣"],
                                          "events": ["斩妖"]}]}]
                await job._llm_merge(batch)
                return len(fake.prompts[0]) if fake.prompts else -1
        return asyncio.run(go())

    small = run(20)
    big = run(800)
    check(small > 0 and big > 0, f"两次都发出了请求（{small} / {big} 字符）")
    check(big < 20000, f"历史 800 条时请求仍 < 20000 字符（实得 {big}）")
    check(big <= small * 2, f"历史涨 40 倍，请求长度基本不变（{small} → {big}）")


def test_merge_applies() -> None:
    print("\n▶ 端到端：模型回编号，脚本真合并")

    async def go() -> tuple[DistillJob, FakeLLM]:
        with tempfile.TemporaryDirectory() as td:
            job = make_job(Path(td))
            job.state.characters = {"李云": {"name": "李云", "role": "男主",
                                             "traits": ["冷静"], "events": ["开场救人"]}}
            job.state.world = ["地下城位于地表500米"]
            # 模型：第 0 条（李云飞）命中 c0（李云），第 1 条（王五）不命中
            fake = FakeLLM(json.dumps({"matches": [
                {"id": 0, "candidate": "c0"},
                {"id": 1, "candidate": None},
            ]}, ensure_ascii=False))
            job.llm = fake
            await job._llm_merge([{"characters": [
                {"name": "李云飞", "role": "", "traits": ["狠辣"], "events": ["斩妖"]},
                {"name": "王五", "role": "反派", "traits": ["阴"], "events": []},
            ]}])
            return job, fake

    job, fake = asyncio.run(go())
    names = set(job.state.characters)
    check("李云飞" not in names, "被判定为同一人的新写法已并入旧条目")
    check("王五" in names, "没命中的照常保留")
    check(job.state.characters["李云"]["traits"] == ["冷静", "狠辣"], "特征合并成功")
    check("所有端点" not in fake.prompts[0] and len(fake.prompts) == 1, "只调了一次模型")


def test_failure_keeps_data() -> None:
    print("\n▶ 模型挂了不丢数据")

    async def go() -> DistillJob:
        with tempfile.TemporaryDirectory() as td:
            job = make_job(Path(td))
            job.state.characters = {"李云": {"name": "李云", "role": "", "traits": [], "events": []}}

            class Boom(FakeLLM):
                async def chat(self, *a, **kw):
                    raise RuntimeError("所有端点均失败: 502")

            job.llm = Boom("")
            await job._llm_merge([{"characters": [{"name": "李云飞", "traits": ["狠辣"]}]}])
            return job

    job = asyncio.run(go())
    check("李云飞" in job.state.characters, "去重失败时新条目照样在（确定性合并保底）")


def test_retry_and_token_cap() -> None:
    print("\n▶ 临时失败重试与输出上限")

    async def go() -> tuple[DistillJob, FakeLLM]:
        with tempfile.TemporaryDirectory() as td:
            job = make_job(Path(td))
            job.state.characters = {"李云": {"name": "李云", "role": "男主",
                                             "traits": ["冷静"], "events": []}}

            class Flaky(FakeLLM):
                def __init__(self):
                    super().__init__('{"matches": [{"id": 0, "candidate": "c0"}]}')
                    self.calls = []

                async def chat(self, cfg, messages, json_mode=False, role="", **kw):
                    self.calls.append((cfg.max_tokens, role))
                    if len(self.calls) == 1:
                        raise RuntimeError("502 temporary")
                    return await super().chat(cfg, messages, json_mode, role, **kw)

            fake = Flaky()
            job.llm = fake
            batch = [{"characters": [{"name": "李云飞", "role": "", "traits": ["狠辣"], "events": []}]}]
            with patch("src.distill.engine.asyncio.sleep", new=AsyncMock()):
                await job._llm_merge(batch)
            return job, fake

    from unittest.mock import AsyncMock, patch
    job, fake = asyncio.run(go())
    check(len(fake.calls) == 2, "瞬时 502 失败后重新调用成功")
    check(all(tokens <= 8192 for tokens, _ in fake.calls), "高输出配置被限制到合并所需范围")
    check("李云飞" not in job.state.characters, "重试成功后合并决定生效")


def test_legacy_prompt_migration() -> None:
    print("\n▶ 旧版自定义提示词迁移")
    with tempfile.TemporaryDirectory() as td:
        path = Path(td) / "prompts.json"
        path.write_text(json.dumps({"distill": {"merge": {
            "system": "旧版完整状态合并 system",
            "user": "合并 {state} 和 {batch}",
        }}}, ensure_ascii=False), encoding="utf-8")
        old_path = prompt_store._store_path
        try:
            prompt_store.load_prompts(path)
            current = prompt_store.get_all("distill")["merge"]
            check(current["user"] == current["default_user"],
                  "过时的 state/batch 模板回退到新版实体去重契约")
            check(current["system"] == current["default_system"],
                  "与旧模板绑定的 system 指令也一并回退")
        finally:
            prompt_store._store_path = old_path
            prompt_store.reset()


def main() -> int:
    test_similarity()
    test_candidates()
    test_merge_helpers()
    test_prompt_size_is_bounded()
    test_merge_applies()
    test_failure_keeps_data()
    test_retry_and_token_cap()
    test_legacy_prompt_migration()
    print("\n" + "=" * 60)
    if _fail:
        print(f"❌ 失败 {_fail} 项")
    else:
        print("✅ 全部通过")
    return 1 if _fail else 0


if __name__ == "__main__":
    sys.exit(main())
