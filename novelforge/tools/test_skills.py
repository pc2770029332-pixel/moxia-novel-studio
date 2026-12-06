"""skill 路由层与文风体检的回归测试（纯本地，不调模型、不吃 token）。

运行：
    /Users/pengzhi/NovelFlow/.venv312/bin/python tools/test_skills.py

覆盖：
    1. 未配置的环节不注入
    2. 各环节注入量在预算内，且带「纪律」抬头
    3. 风格卡只进主笔 / 润色，不进细纲
    4. NOVELFORGE_SKILLS=0 全关
    5. skill 文件缺失时降级为空串（不抛异常）
    6. 体检：AI 腔文本必然命中，干净文本过检
    7. 章末总结句判定
    8. 改写提示词只在有命中时生成
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src import skill_router as skills  # noqa: E402

FAILED: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    if cond:
        print(f"  ✅ {name}")
    else:
        FAILED.append(name)
        print(f"  ❌ {name} {detail}")


AI_ISH = (
    "夜色深沉，万籁俱寂。他缓缓地站起身来，心里涌起一阵愤怒，仿佛被火焰灼烧。"
    "这一刻，他终于明白了，自己再也回不去了。他不是害怕，而是不甘。"
    "空气仿佛凝固了，所有人都沉默了。他知道，命运的齿轮已经开始转动，而这一切，才刚刚开始。"
)

CLEAN = (
    "他把杯子放下，杯底磕在桌沿，磕出一个缺口。手还在抖。\n\n"
    "“你三天没回消息。”她把碗推过来，“吃。”\n\n"
    "他没接。碗沿上有一道旧的豁口，是他去年摔的那只。"
)


async def _integration() -> None:
    """用假 LLM 跑一章：不花 token，验证注入链路与回执落盘。"""
    import asyncio  # noqa: F401
    import json
    import tempfile

    from src.creation.engine import NovelInput, NovelWorkflow
    from src.main import EventBus

    class FakeLLM:
        def __init__(self) -> None:
            self.prompts: list[str] = []

        async def chat_stream(self, cfg, messages, role=None, **kw):
            self.prompts.append("\n".join(m.get("content", "") for m in messages))
            for c in ("他把杯子放下，杯底磕在桌沿。手还在抖。\n\n"
                      "“你三天没回消息。”她把碗推过来，“吃。”"):
                yield c

        async def close(self):
            pass

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "style-card.md").write_text("【本书风格卡】平均句长 12 字；对话占 40%。", encoding="utf-8")
        inp = NovelInput.from_dict({"title": "测试小说", "words_per_chapter": 2000, "total_words": 10000})
        wf = NovelWorkflow("testskill", inp, {"default": {"api_key": "x", "model": "m"}},
                           root, event_queue=EventBus())
        llm = FakeLLM()
        wf.llm = llm

        check("主笔 system 带纪律", "【写作纪律" in wf._system("writer"))
        check("主笔 system 带风格卡", "【本书风格卡" in wf._system("writer"))
        check("润色 system 带章末钩子", "章末钩子" in wf._system("polisher"))
        check("细纲 system 不带风格卡", "【本书风格卡" not in wf._system("chapter_outline"))

        (root / "outline" / "chapters").mkdir(parents=True, exist_ok=True)
        (root / "outline/chapters/001.md").write_text(
            "## 第 1 章 测试\n拍 1：他想要回那张单子｜拦着：对方不认签收｜留钩：单子背面有别人的字\n\n"
            "钩子类型：代价显现", encoding="utf-8")
        await wf.step_chapter(1)
        check("LLM 首轮收到纪律", bool(llm.prompts) and "【写作纪律" in llm.prompts[0],
              f"prompt 长度 {len(llm.prompts[0]) if llm.prompts else 0}")
        receipt = root / "receipts" / "001.json"
        data = json.loads(receipt.read_text(encoding="utf-8")) if receipt.exists() else {}
        check("回执记录 skill 清单", bool(data.get("skills", {}).get("files")), str(data.get("skills", {}))[:80])
        check("回执记录风格卡字数", int(data.get("skills", {}).get("style_card") or 0) > 0)
        check("体检回执已落盘", (root / "receipts" / "001-lint.json").exists())
        check("主笔收到钩子类型硬约束", bool(llm.prompts) and "【本章钩子类型：代价显现】" in llm.prompts[0],
              "prompt 尾部没有钩子标注")
        check("主笔收到对话配额", bool(llm.prompts) and "【本章对话配额】" in llm.prompts[0],
              "prompt 尾部没有对话配额")
        check("回执记录钩子类型", data.get("hook_type") == "代价显现", str(data.get("hook_type")))


def main() -> int:
    print("skill 路由层与文风体检".center(60, "="))

    # 1 / 2：路由与预算
    check("未配置环节不注入", skills.suffix("continuity") == "" and skills.suffix("archiver") == "")
    for step in ("background", "outline", "chapter_outline", "writer", "polisher"):
        txt = skills.suffix(step)
        budget = int(skills.ROUTES[step]["budget"])
        check(f"{step} 注入非空且带纪律抬头", "【写作纪律" in txt, f"len={len(txt)}")
        check(f"{step} 注入在预算内", len(txt) <= budget + 400, f"len={len(txt)} budget={budget}")

    # 3：风格卡只对落笔两步生效
    card = "【本书风格卡】平均句长 12 字；对话占 40%。"
    check("主笔吃到风格卡", "本书风格卡" in skills.suffix("writer", style_card=card))
    check("润色吃到风格卡", "本书风格卡" in skills.suffix("polisher", style_card=card))
    check("细纲不吃风格卡", "本书风格卡" not in skills.suffix("chapter_outline", style_card=card))

    # 4：总开关
    old = os.environ.get("NOVELFORGE_SKILLS")
    os.environ["NOVELFORGE_SKILLS"] = "0"
    check("开关关闭后全空", skills.suffix("writer", style_card=card) == "" and not skills.enabled())
    os.environ["NOVELFORGE_SKILLS"] = "1"
    check("开关恢复后可用", "【写作纪律" in skills.suffix("writer"))
    if old is None:
        os.environ.pop("NOVELFORGE_SKILLS", None)
    else:
        os.environ["NOVELFORGE_SKILLS"] = old

    # 5：文件缺失降级（临时改 SKILL_ROOT）
    keep = skills.SKILL_ROOT
    skills.SKILL_ROOT = Path("/nonexistent-skills-dir")
    skills._cache.clear()
    check("文件缺失降级为空", skills.suffix("writer") == "")
    check("文件缺失时 manifest 仍可用", skills.manifest("writer")["files"] == [])
    skills.SKILL_ROOT = keep
    skills._cache.clear()

    # 6 / 7：体检
    m_ai = skills.lint(AI_ISH)
    check("AI 腔文本命中超标", m_ai["banned_per_1k"] > skills.BANNED_PER_1K_MAX, str(m_ai["banned_per_1k"]))
    check("AI 腔文本有「不是而是」", "不是…而是…句式" in m_ai["banned_hits"])
    check("AI 腔文本判定章末总结", m_ai["tail_is_summary"] is True)

    m_ok = skills.lint(CLEAN)
    check("干净文本无 AI 腔命中", m_ok["banned_per_1k"] == 0, str(m_ok["banned_hits"]))
    check("干净文本不判总结", m_ok["tail_is_summary"] is False, m_ok["tail"])
    check("短文本只报 AI 腔（不报节奏）", skills.gate(m_ok) == [], str(skills.gate(m_ok)))

    # 8：改写提示词
    check("无命中不生成改写提示词", skills.rewrite_prompt(m_ok) == "")
    rp = skills.rewrite_prompt(m_ai, tail=m_ai["tail"])
    check("有命中生成改写提示词", "句子级修订" in rp and "章末最后一段" in rp)

    # 长文本：节奏类判定（构造 700+ 字全是长句、无对话）
    # 刻意不留句号：整段一个长句，才能稳定触发「平均句长」这条判定
    long_bad = "他沿着河岸一直往前走并且不时回头看一眼身后的那条路是否还有人跟着他" * 30 + "。"
    m_long = skills.lint(long_bad)
    issues = skills.gate(m_long)
    check("长文本判出平均句长超标", any("平均句长" in x for x in issues), str(issues[:2]))
    check("长文本判出对话占比不足", any("对话占比" in x for x in issues), str(issues[:3]))

    # 9：端到端——真的走一遍 step_chapter，确认纪律进了 LLM 的 system、回执留档
    import asyncio
    asyncio.run(_integration())


    # 10：网关在流里塞错误事件时必须抛出可重试错误，而不是「静默空响应」
    from src.llm_client import LLMClient, RetryableError

    check("SSE 错误事件被识别",
          LLMClient._parse_sse_line('data: {"error":{"message":"Upstream HTTP/2 stream failed"}}')
          == [("error", "Upstream HTTP/2 stream failed")])
    check("正常增量不被误判",
          LLMClient._parse_sse_line('data: {"choices":[{"delta":{"content":"他"}}]}') == [("content", "他")])

    # 10.5：对话配额 —— 一问一答连排必须被算出来并拦住
    wall = "\n\n".join('"你上哪儿去了？我找了你一上午，工地上的人都说没看见你。"'
                        + "\n\n" + '"胡同口。买烟。"' for _ in range(24))
    m = skills.lint(wall)
    check("连续对话段被计数", int(m["dialogue_run"]) >= 5, f"run={m.get('dialogue_run')}")
    check("问答链被计数", int(m["dialogue_qa_run"]) >= 4, f"qa={m.get('dialogue_qa_run')}")
    check("问答连排被拦", any("轮问答" in x for x in skills.gate(m)), str(skills.gate(m))[:120])
    talky = "\n\n".join('"' + "他说完这句话就把手里的单据翻了过去，指节压在纸上没动。" * 2 + '"'
                        for _ in range(12))
    m2 = skills.lint(talky)
    check("高占比被拦", any("像笔录" in x for x in skills.gate(m2)), f"ratio={m2['dialogue_ratio']}")
    # 短句交错不算「一问一答」：连续五句都不带问号的短台词应当放行
    terse = "\n\n".join('"' + "手续缺的那一格不能替他们填，我再说一遍，章要盖在纸上。" + '"' for _ in range(10))
    m3 = skills.lint(terse + "\n\n" + "他把笔放下。" * 1)
    check("短句交错不误伤", not any("轮问答" in x for x in skills.gate(m3)), str(skills.gate(m3))[:120])

    # 11：细纲里的钩子类型要能被机器认出来（认不出就等于没约束）
    from src.creation.engine import HOOK_KINDS, _parse_hook_type

    check("钩子类型取最后一处标注",
          _parse_hook_type("拍 1：…\n钩子类型：悬念揭示\n改：\n钩子类型：代价显现") == "代价显现")
    check("钩子类型容忍全角冒号与后缀",
          _parse_hook_type("留钩：他把灯关了\n钩子类型: 信息反转（读者判断被推翻）") == "信息反转")
    check("认不出就返回空串", _parse_hook_type("钩子类型：综合") == "")
    check("六类齐全", len(HOOK_KINDS) == 6 and _parse_hook_type("钩子类型：危机逼近") in HOOK_KINDS)

    # 12：章末软钩判定 —— 软钩是「读者觉得故事讲完了」，只能机器判，模型自己察觉不了
    soft_cases = {
        "总结顿悟": "他把门带上。\n\n这一刻他明白了，有些事注定回不去了。",
        "心理独白": "雨还在下。\n\n她心里清楚，那个人不会再出现在这条巷子里了。",
        "情绪直报": "灯灭了。\n\n他心里涌起一阵恐惧，久久没有散。",
        "旁白感慨": "船开走了，码头空了。\n\n命运的齿轮从此开始转动。",
        "长句拖沓": "灯灭了。\n\n" + "他把最后一份材料按顺序摊在桌面上又收起来重新叠好放进抽屉里然后坐回椅子看着窗外那盏唯一亮着的灯。",
    }
    for label, text in soft_cases.items():
        t = skills.classify_tail(text)
        check(f"软钩识别：{label}", t["kind"] == "soft", f"got={t['kind']}/{t['shape']} {t['reasons']}")
    hard_cases = {
        "台词收尾": "他把碗推回去。\n\n“你三天没回消息。”",
        "问句悬念": "他把碗推回去。\n\n“三天没回消息，是不是？”",
        "动作收尾": "他把碗推回去，碗底磕在桌沿，磕出一个缺口。",
    }
    for label, text in hard_cases.items():
        t = skills.classify_tail(text)
        check(f"合格钩子放行：{label}", t["kind"] == "hard", f"got={t['kind']} {t['reasons']}")
    m = skills.lint(soft_cases["旁白感慨"] * 12)
    check("软钩进体检指标", m["hook_kind"] == "soft" and bool(m["hook_reasons"]), str(m["hook_shape"]))
    check("软钩进人话清单", any("软钩" in x for x in skills.gate(m)), str(skills.gate(m))[:120])
    m_hard = skills.lint(hard_cases["台词收尾"] * 12)
    check("合格钩子不报到软钩上", not any("软钩" in x for x in skills.gate(m_hard)), str(skills.gate(m_hard))[:120])

    # 13：钩子形状轮换 —— 每章单看都合格，连着三章一样的收尾是在复读
    import tools.skill_lint as lint_tool

    rows = [{"chapter": i + 1, "hook_kind": "hard", "hook_shape": "台词收尾"} for i in range(4)]
    rows += [{"chapter": 5, "hook_kind": "hard", "hook_shape": "问句悬念"}]
    runs = lint_tool._hook_runs(rows, limit=2)
    check("同形状连用被发现", any(r[0] == "台词收尾" and r[3] == 4 for r in runs), str(runs))
    check("形状换了就断开", not any(r[0] == "问句悬念" and r[3] > 1 for r in runs), str(runs))
    soft_rows = [{"chapter": i + 1, "hook_kind": "soft", "hook_shape": "软钩"} for i in range(4)]
    check("软钩不进轮换统计", lint_tool._hook_runs(soft_rows, limit=2) == [])
    check("软钩计入均值区", lint_tool._agg(soft_rows)["soft_hook"] == 4)

    print("\n" + "=" * 60)
    if FAILED:
        print(f"❌ {len(FAILED)} 项失败：" + "、".join(FAILED))
        return 1
    print("✅ 全部通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())