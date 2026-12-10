"""改编环节测试（`src/creation/adapt.py`）。

改编是整条链里最贵的一步（三次模型调用），也是最容易出错的一步：
它要同时改「素材」和「基本信息表」，任何一处漏了，后面跑出来的书就是半新半旧。

这里用假模型把三种典型情况都过一遍：
  1. 正常路径：方案 → 落地 → 素材和表单都换了；
  2. 模型漏节：必须自动补请求一次，补不回来要如实报缺；
  3. 前置条件不满足：没写意见 / 没挂素材，必须报人能看懂的错误，而不是 500。
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.creation import adapt, material as MAT  # noqa: E402
from src.creation.engine import NovelInput, NovelWorkflow  # noqa: E402

_fail = 0
# 真蒸馏样本：优先用仓库内的 fixtures（不随旧目录搬走），旧路径留作兜底
_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "distill-sample"
SRC = _FIXTURE if _FIXTURE.exists() else Path.home() / "Desktop/novelforge/蒸馏/端到端验证-前6章-025r8i"

GOOD_PLAN = {
    "title": "我在东京当恋爱顾问",
    "genre": "都市异能",
    "theme": "用交易换真心的代价",
    "premise": "系统只认女方真心，主角却想用钱买，第一次交易就撞上能看穿谎言的人。",
    "audience": "男频 · 校园日常读者",
    "style": "短句为主，对白密，少形容词，心理描写只用动作暗示",
    "pov": "第三人称限知，跟住主角",
    "taboo": "不写血腥、不写未成年恋爱描写",
    "chapters": 24,
    "words_per_chapter": 2500,
    "changes": [
        {"kind": "背景", "from": "东京重点高中", "to": "江城一所艺术高中",
         "why": "用户要求换成国内背景", "impact": "所有地名、校规、货币单位要重写"},
        {"kind": "人物", "from": "清野凛能看穿谎言", "to": "改成能听见心声，但有次数限制",
         "why": "用户觉得测谎太强，想削弱", "impact": "第 2、7 章的试探戏要重写"},
        {"kind": "情节", "from": "原书第 4 章预算表", "to": "改成一次当众被拆穿的社死",
         "why": "用户说算账太枯燥", "impact": "第 4–6 章节奏整体加快"},
    ],
    "cut": ["砍掉原书三校联合活动线"],
}

GOOD_SETTING = """## 一、故事内核

- **一句话**：系统只认真心，主角却想用钱买。
- **题材 / 标签**：都市异能 · 校园日常
- **读者拿到的是什么情绪**：爽感里带一点窘迫

## 二、主要人物（8–15 位）

- **陆时（高二学生）**：想靠系统换钱 → 致命弱点是怕被当众拆穿 → 弧光：从「交易」走到「认输」
- **江照（艺术生）**：想守住自己的秘密 → 弱点是不敢开口 → 与主角的关系里最锋利的一处是互相试探

## 三、世界观

- 时代与地点：江城，当代
- 规则体系：系统只能兑换能力，积分只认真心
- 势力版图：学校社团 vs 校外培训机构
- 读者需要提前知道：积分不能转让，也不能退款
"""

GOOD_STRUCTURE = """## 四、主线结构

### 开端｜第 1–4 章
系统迟到，主角撞上第一个能听见心声的人，第一次交易失败。

### 第一转折｜第 5–8 章
他发现自己被当众拆穿，社死之后决定改打法。

### 中点｜第 9–13 章
他靠真心换来第一次成功，却开始怀疑自己要的到底是什么。

### 第二转折｜第 14–17 章
对手用同样的手段对付他。

### 高潮｜第 18–21 章
他放弃交易，用最笨的办法赢回信任。

### 结局｜第 22–24 章
系统消失，他留下的是人。

## 五、核心冲突

- 主角要什么：用最小的代价拿到积分
- 谁挡着：一个能听见心声的人，交易在她面前无效
- 代价是什么：被拆穿一次就再也没人信他

## 六、情绪供给清单

- 装逼失败：第 4 章首次
- 反杀：第 13 章首次
- 甜：第 16 章首次
"""


def check(cond: bool, msg: str) -> None:
    global _fail
    print(("  ✅ " if cond else "  ❌ ") + msg)
    if not cond:
        _fail += 1


class FakeLLM:
    """按 role 分派脚本化回复。不联网。"""

    def __init__(self, *, plan: dict | None = None, setting: str | None = None,
                 structure: str | None = None):
        self.plan = json.dumps(plan if plan is not None else GOOD_PLAN, ensure_ascii=False)
        self.setting = setting if setting is not None else GOOD_SETTING
        self.structure = structure if structure is not None else GOOD_STRUCTURE
        self.calls: list[str] = []
        self.prompts: dict[str, list[str]] = {}

    def reply_for(self, role: str) -> str:
        if role == "adapt_plan":
            return self.plan
        if role == "adapt_setting":
            return self.setting
        if role == "adapt_structure":
            return self.structure
        return "（未预期的角色）"

    async def chat(self, cfg, messages, *, json_mode=False, role=""):
        self.calls.append(role)
        self.prompts.setdefault(role, []).append(
            "\n".join(m.get("content", "") for m in messages))
        return self.reply_for(role)

    async def chat_stream(self, cfg, messages, role=None, **kw):
        # 改编现在走流式（非流式会撞网关 120 秒 Proxy Read Timeout，见 adapt._chat），
        # 替身必须跟着按 role 分片产出，否则测的就不是真实调用路径了。
        self.calls.append(role or "")
        self.prompts.setdefault(role or "", []).append(
            "\n".join(m.get("content", "") for m in messages))
        yield self.reply_for(role or "")

    async def close(self):
        pass


def make_wf(parent: Path, title: str, wf_id: str) -> NovelWorkflow:
    d = parent / title
    d.mkdir(parents=True, exist_ok=True)
    inp = NovelInput.from_dict({
        "title": title, "genre": "测试", "chapters": 10, "words_per_chapter": 2000,
        "volume_words": 20000, "start_chapter": 1, "batch_size": 3,
    })
    wf = NovelWorkflow(wf_id, inp, {"default": {"api_key": "x", "model": "m"}}, d)
    wf.status = "pending"
    wf._save_state()
    return wf


# ---------------------------------------------------------------- 1. 正常路径
async def test_happy(tmp: Path) -> None:
    print("【1】正常路径：方案 → 落地 → 素材与表单都换了")
    proj = make_wf(tmp, "新书A", "wf-adapt-a")
    MAT.mount(proj.output_dir, SRC, title="端到端验证-前6章")
    old_setting = MAT.read_block(proj.output_dir, "setting")
    old_style = MAT.read_block(proj.output_dir, "style")

    fake = FakeLLM()
    proj.llm = fake
    plan = await adapt.run_adapt(proj, "背景换成国内高中，女主能力削弱，别算账", 24, 2500)

    check(fake.calls == ["adapt_plan", "adapt_setting", "adapt_structure"],
          f"按顺序调了三次（实际 {fake.calls}）")
    check(plan["title"] == "我在东京当恋爱顾问", "书名来自方案")
    check(plan["chapters"] == 24 and plan["words_per_chapter"] == 2500,
          "章数/字数以用户填的为准")
    check(len(plan["changes"]) == 3, "改动清单 3 条")
    check(plan["missing_sections"] == [], "没有缺节")
    check(plan["source_title"] == "端到端验证-前6章", "记下了改编来源")

    # 方案落盘
    f = proj.output_dir / "改编/改编方案.json"
    check(f.exists(), "改编方案.json 落盘了")
    check((proj.output_dir / "改编/改编方案.md").exists(), "人看的 md 也落盘了")
    md = (proj.output_dir / "改编/改编方案.md").read_text(encoding="utf-8")
    check("原来" in md and "现在" in md, "md 里每条改动都有「原来 / 现在」对照")
    check("江城一所艺术高中" in md, "md 里能看到具体改成什么")

    # 落地
    res = adapt.apply_plan(proj)
    check(set(res["replaced"]) == {"setting", "cast", "structure"},
          f"三块素材被替换（实际 {res['replaced']}）")
    new_setting = MAT.read_block(proj.output_dir, "setting")
    check("陆时" in new_setting and new_setting != old_setting, "设定块真的换成了新书内容")
    check("渡边彻" not in new_setting, "原书人名从设定块里消失了")
    check(MAT.read_block(proj.output_dir, "style") == old_style,
          "文风块没被改编动过（新书要继承原书文风，这是设计）")
    check(MAT.outline_rows(proj.output_dir), "细纲块还在（细纲环节要靠它换皮）")

    # 基本信息
    check(proj.input.title == "我在东京当恋爱顾问", "书名自动填了")
    check(proj.input.genre == "都市异能", "题材自动填了")
    check(proj.input.style.startswith("短句为主"), "文风要求自动填了")
    check(proj.input.chapters == 24 and proj.input.words_per_chapter == 2500, "章数/字数自动填了")
    check(proj.input.total_words == 24 * 2500, "总字数跟着重算了")

    # 提示词里已经是新书
    bg = MAT.block_for_step(proj.output_dir, "background")
    check("陆时" in bg and "渡边彻" not in bg, "背景环节的素材已经是新书的")
    check(any("江城" in p for p in fake.prompts["adapt_setting"]),
          "改编请求里带了用户原话")

    # 再读一次方案：applied 标记写进去了
    again = adapt.load_plan(proj.output_dir)
    check(again and again.get("applied") is True, "方案标记为已落地")


# ---------------------------------------------------------------- 2. 漏节
async def test_missing_sections(tmp: Path) -> None:
    print("【2】模型漏节：自动补请求一次，补不回来要如实报缺")
    proj = make_wf(tmp, "新书B", "wf-adapt-b")
    MAT.mount(proj.output_dir, SRC, title="原书")

    bad = "## 一、故事内核\n\n只有一个节。\n"
    fake = FakeLLM(setting=bad)
    proj.llm = fake
    plan = await adapt.run_adapt(proj, "随便改改", 20, 2000)
    check(fake.calls.count("adapt_setting") == 2, "设定这一步重试了一次")
    check("主要人物" in plan["missing_sections"] and "世界观" in plan["missing_sections"],
          f"仍缺的节如实报出来（实际 {plan['missing_sections']}）")
    check(plan["new_setting"].strip() != "", "有总比没有强：残缺内容也保存了")

    # 重试版更全 → 用重试版
    class BetterLLM(FakeLLM):
        async def chat_stream(self, cfg, messages, role=None, **kw):
            self.calls.append(role or "")
            self.prompts.setdefault(role or "", []).append(
                "\n".join(m.get("content", "") for m in messages))
            if role == "adapt_setting":
                # 第一次给残缺版，第二次给完整版
                if self.calls.count("adapt_setting") == 1:
                    yield bad
                    return
                yield GOOD_SETTING
                return
            yield self.reply_for(role or "")

    fake2 = BetterLLM()
    proj.llm = fake2
    plan2 = await adapt.run_adapt(proj, "再改一次", 20, 2000)
    check(plan2["missing_sections"] == [], "重试版完整时不留缺节")
    check("陆时" in plan2["new_setting"], "采用的是完整的那一版")


# ---------------------------------------------------------------- 3. 前置条件
async def test_preconditions(tmp: Path) -> None:
    print("【3】前置条件：报人能看懂的错误")
    proj = make_wf(tmp, "新书C", "wf-adapt-c")

    try:
        await adapt.run_adapt(proj, "", 20, 2000)
        check(False, "空意见应该报错")
    except ValueError as exc:
        check("想怎么改" in str(exc), f"空意见报错清楚（{exc}）")

    try:
        await adapt.run_adapt(proj, "改背景", 20, 2000)
        check(False, "没挂素材应该报错")
    except ValueError as exc:
        check("取材" in str(exc) and "设定块" in str(exc),
              f"没挂素材时告诉他去「取材」（{exc}）")

    MAT.mount(proj.output_dir, SRC, keys=["style"], title="只挂文风")
    try:
        await adapt.run_adapt(proj, "改背景", 20, 2000)
        check(False, "只挂文风应该报错")
    except ValueError as exc:
        check("设定块" in str(exc), "只挂文风时明确说缺设定块")

    try:
        adapt.apply_plan(proj)
        check(False, "没有方案时落地应该报错")
    except ValueError as exc:
        check("先生成" in str(exc), "没方案就落地，报错清楚")

    # 脏 JSON 不能崩成 500
    MAT.mount(proj.output_dir, SRC, title="补齐")

    class BadJsonLLM(FakeLLM):
        async def chat_stream(self, cfg, messages, role=None, **kw):
            self.calls.append(role or "")
            yield "抱歉，我无法完成这个请求。"

    proj.llm = BadJsonLLM()
    try:
        await adapt.run_adapt(proj, "改背景", 20, 2000)
        check(False, "非 JSON 应该报错")
    except ValueError as exc:
        check("JSON" in str(exc), f"非 JSON 报错清楚（{exc}）")


# ---------------------------------------------------------------- 4. 隔离
async def test_isolation(tmp: Path) -> None:
    print("【4】改编不会污染别的书")
    a = make_wf(tmp, "书X", "wf-adapt-x")
    b = make_wf(tmp, "书Y", "wf-adapt-y")
    MAT.mount(a.output_dir, SRC, title="原书")
    before_b_title = b.input.title

    a.llm = FakeLLM()
    await adapt.run_adapt(a, "换背景", 20, 2000)
    adapt.apply_plan(a)

    check(b.input.title == before_b_title, "B 的基本信息没被动过")
    check(not (b.output_dir / "改编").exists(), "B 目录里没有改编方案")
    check(MAT.block_for_step(b.output_dir, "background") == "", "B 仍然拿不到任何素材")
    check("陆时" in MAT.block_for_step(a.output_dir, "background"), "A 用的是自己的新素材")


async def main_async(tmp: Path) -> None:
    await test_happy(tmp)
    await test_missing_sections(tmp)
    await test_preconditions(tmp)
    await test_isolation(tmp)


def main() -> int:
    if not SRC.exists():
        print(f"缺少真蒸馏目录：{SRC}")
        return 2
    with tempfile.TemporaryDirectory() as td:
        asyncio.run(main_async(Path(td)))
    print("=" * 60)
    if _fail:
        print(f"❌ {_fail} 项失败")
        return 1
    print("✅ 全部通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
