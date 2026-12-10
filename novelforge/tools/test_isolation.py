"""项目隔离测试：**抓实际提示词**断言，而不是只看目录里有没有文件。

为什么必须抓提示词：文件分开放好，不等于提示词里没串。真正决定 AI 写出什么的
是那一段拼好的 user prompt。只要拼接逻辑里有一处读了全局变量、或者读错了目录，
文件层面完全看不出来，稿子却已经串了。

这个文件同时验两件事：
  A. HTTP 层：素材挂载 / 摘除 / 读取 / 拆分预览这些路由真的通了；
  B. 提示词层：B 书的提示词里**一个字**都不能来自 A 书。

做法：给工作流换一个假模型（FakeLLM），它把收到的提示词原样存下来，
不联网、不花钱、跑完就能逐字比对。
"""
from __future__ import annotations

import asyncio
import json
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

import src.main as M                                  # noqa: E402
from src import config                                # noqa: E402
from src.creation import material as MAT               # noqa: E402
from src.creation.engine import NovelInput, NovelWorkflow  # noqa: E402

_fail = 0
# 真蒸馏样本：优先用仓库内的 fixtures（不随旧目录搬走），旧路径留作兜底
_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "distill-sample"
REAL_SRC = _FIXTURE if _FIXTURE.exists() else Path.home() / "Desktop/novelforge/蒸馏/端到端验证-前6章-025r8i"

# A 书素材里的独有标记（真书原文，B 书绝不该出现）
MARK_PERSON = "渡边彻"
MARK_STYLE = "长句（≥50 字）占比不得超过"        # 素材块原文里的句子（查「挂上了没有」）
MARK_CARD = "对白占比≥"                          # 压成文风卡之后的标记（查「进提示词了没有」）
MARK_SKIN = "不能动的内核"


def check(cond: bool, msg: str) -> None:
    global _fail
    print(("  ✅ " if cond else "  ❌ ") + msg)
    if not cond:
        _fail += 1


class FakeLLM:
    """把所有收到的提示词存下来，返回一段固定文本。不联网。"""

    def __init__(self, reply: str = "假正文。" * 50):
        self.reply = reply
        self.prompts: list[str] = []
        # 按环节名分开存：原来只存合集，断言「文风进了提示词」时
        # 分不清是主笔还是润色，等于只验了一半。
        self.by_role: dict[str, list[str]] = {}

    async def chat_stream(self, cfg, messages, role=None, **kw):
        text = "\n".join(m.get("content", "") for m in messages)
        self.prompts.append(text)
        self.by_role.setdefault(role or "", []).append(text)
        yield self.reply

    async def close(self):
        pass

    def last(self) -> str:
        return self.prompts[-1] if self.prompts else ""

    def role_text(self, role: str) -> str:
        return "\n\n".join(self.by_role.get(role) or [])

    def all_text(self) -> str:
        return "\n\n".join(self.prompts)


def make_wf(parent: Path, title: str, wf_id: str) -> NovelWorkflow:
    d = parent / title
    d.mkdir(parents=True, exist_ok=True)
    inp = NovelInput.from_dict({
        "title": title, "genre": "测试", "chapters": 6, "words_per_chapter": 2000,
        "volume_words": 12000, "start_chapter": 1, "batch_size": 3,
    })
    wf = NovelWorkflow(wf_id, inp, {"default": {"api_key": "x", "model": "m"}}, d)
    wf.status = "pending"
    wf._save_state()
    return wf


# ---------------------------------------------------------------- A. HTTP 层
def test_api(tmp: Path, src: Path) -> tuple[NovelWorkflow, NovelWorkflow]:
    print("【1】HTTP 层：挂载 / 状态 / 读取 / 摘除 / 拆分预览")
    proj_root = tmp / "小说创作"
    proj_root.mkdir(parents=True, exist_ok=True)
    a = make_wf(proj_root, "书A", "wf-a")
    b = make_wf(proj_root, "书B", "wf-b")
    M._workflows[a.id] = a
    M._workflows[b.id] = b
    client = TestClient(M.app)

    # 拆分预览：一份蒸馏能拆出哪几块
    r = client.get(f"/api/distill/{src.name}/parts")
    check(r.status_code == 200, f"拆分预览返回 200（实际 {r.status_code}）")
    blocks = r.json().get("blocks", []) if r.status_code == 200 else []
    check(len(blocks) == 6, f"拆出 6 块（实际 {len(blocks)}）")
    check(all(x["ok"] for x in blocks), "六块都有内容")

    # 给 A 挂全量素材
    r = client.post(f"/api/workflows/{a.id}/material",
                    json={"job_id": src.name, "title": "端到端验证-前6章"})
    check(r.status_code == 200, f"挂载返回 200（实际 {r.status_code} {r.text[:120]}）")
    check(len(r.json().get("blocks", [])) == 6, "挂载后返回六块状态")

    # B 的状态必须是全空
    r = client.get(f"/api/workflows/{b.id}/material")
    st = r.json().get("blocks", []) if r.status_code == 200 else []
    check(r.status_code == 200 and len(st) == 6, "B 也能查到六块状态")
    check(all(not x["mounted"] for x in st), "B 一块都没挂")

    # 读单块
    r = client.get(f"/api/workflows/{a.id}/material/style")
    check(r.status_code == 200 and MARK_STYLE in r.json().get("content", ""),
          "A 能读到文风块，且里面有硬约束")
    r = client.get(f"/api/workflows/{b.id}/material/style")
    check(r.status_code == 404, "B 读文风块返回 404（没挂就是没有）")

    # 只挂两块
    r = client.post(f"/api/workflows/{b.id}/material",
                    json={"job_id": src.name, "keys": ["style"], "title": "另一本"})
    check(r.status_code == 200, "B 单独挂文风返回 200")
    st = {x["key"]: x for x in r.json()["blocks"]}
    check(st["style"]["mounted"] and not st["setting"]["mounted"],
          "B 只挂了文风，设定仍未挂")

    # 脏值不 500
    r = client.post(f"/api/workflows/{b.id}/material",
                    json={"job_id": "不存在的任务", "keys": ["style"]})
    check(r.status_code == 404, f"任务不存在返回 404（实际 {r.status_code}）")
    r = client.post(f"/api/workflows/{b.id}/material", json={"job_id": ""})
    check(r.status_code == 400, f"空 job_id 返回 400（实际 {r.status_code}）")

    # 摘除 + 清空
    r = client.delete(f"/api/workflows/{b.id}/material/style")
    check(r.status_code == 200 and all(not x["mounted"] for x in r.json()["blocks"]),
          "摘除文风后 B 全部未挂载")
    r = client.delete(f"/api/workflows/{a.id}/material")
    check(r.status_code == 200 and all(not x["mounted"] for x in r.json()["blocks"]),
          "清空 A 的素材箱")

    # 恢复 A（后面提示词测试要用）
    client.post(f"/api/workflows/{a.id}/material",
                json={"job_id": src.name, "title": "端到端验证-前6章"})
    return a, b


# ---------------------------------------------------------------- B. 提示词层
async def test_prompt_isolation(a: NovelWorkflow, b: NovelWorkflow) -> None:
    print("【2】提示词层：B 书一个字都不能来自 A 书")

    # --- B 没挂素材：所有环节的提示词都不许出现 A 的标记
    fake_b = FakeLLM()
    b.llm = fake_b
    await b.step_background()
    await b.step_volume_plan()
    await b.step_chapter_outline()
    await b.step_chapter(1)

    text_b = fake_b.all_text()
    check(text_b.strip() != "", "B 确实调了模型（提示词抓到了）")
    check(MARK_PERSON not in text_b, f"B 的提示词里没有 A 书人名「{MARK_PERSON}」")
    check(MARK_STYLE not in text_b, "B 的提示词里没有 A 书的文风硬约束")
    check(MARK_SKIN not in text_b, "B 的提示词里没有 A 书的换皮指南")
    check("参考素材" not in text_b, "B 的提示词里根本没有「参考素材」这一段")

    # --- A 挂了素材：对应环节必须真的吃到
    fake_a = FakeLLM()
    a.llm = fake_a
    await a.step_background()
    bg = fake_a.last()
    check("参考素材 · 设定块" in bg, "A 的背景环节吃到了设定块")
    check("参考素材 · 人物块" in bg, "A 的背景环节吃到了人物块")
    check(MARK_SKIN not in bg, "A 的背景环节**不该**吃换皮指南（按块分，不是整包）")

    await a.step_volume_plan()
    vp = fake_a.last()
    check("参考素材 · 结构块" in vp, "A 的大纲环节吃到了结构块")
    check("第1章" in vp or "第 1 章" in vp, "A 的大纲环节吃到了细纲骨架表")

    await a.step_chapter_outline()
    co = fake_a.last()
    check("参考细纲" in co, "A 的细纲环节吃到了参考书对应章的细纲")
    check("软骨架" in co, "参考细纲里软骨架/表层分开标了")
    check("参考素材 · 人物块" in co, "A 的细纲环节吃到了人物块（防串名）")

    await a.step_chapter(1)
    # 主笔和润色**分别**验：原来只看合集，等于「其中一份进了就算过」，
    # 另一半悄悄丢了也发现不了。
    check(MARK_CARD in fake_a.role_text("writer"), "主笔的提示词里吃到了文风卡")
    check(MARK_CARD in fake_a.role_text("polisher"), "润色的提示词里也吃到了文风卡")
    check([p for p in fake_a.prompts if "假正文" not in p], "抓到了正文阶段的提示词")

    # --- 反过来：给 B 挂上文风后，A 的素材不能被顶掉
    MAT.mount(b.output_dir, REAL_SRC, keys=["style"], title="另一本")
    fake_a2 = FakeLLM()
    a.llm = fake_a2
    await a.step_background()
    # 背景环节吃的是设定块 + 人物块（换皮指南只给改编环节），所以这里验设定块
    check("参考素材 · 设定块" in fake_a2.last(),
          "B 挂素材后 A 的设定块仍在 A 自己的提示词里")
    check("另一本" not in fake_a2.last(), "A 的提示词里没有 B 挂的那份素材的来源名")


# ---------------------------------------------------------------- B2. 文风体检进提示词
async def test_style_check_in_prompt(tmp: Path) -> None:
    """初稿偏离参考区间时，「差在哪」必须真的出现在润色提示词里。

    为什么单独验这个：体检函数自己返回对了不算数，它得**拼进 prompt** 才有用。
    这一环以前没有任何测试覆盖，改坏了不会有人发现 —— 只会表现为「文风还是不对」。
    """
    print("【2.5】文风体检确实进了润色提示词")
    proj = make_wf(tmp / "小说创作", "书体检", "wf-style")
    MAT.mount(proj.output_dir, REAL_SRC, keys=["style"], title="原书", merge=True)
    check(bool(MAT.style_targets(proj.output_dir)), "量化目标已就位")

    # 纯叙述、没有一句对白 —— 对白占比必然是 0%，铁定低于下限
    narration = "他走进教室，看见窗外的树，坐下，翻开书，又合上。\n\n" * 60
    proj.chapters[1] = {"no": 1, "draft": narration, "polished": "", "memory_updated": False}
    proj.chapter_outline = "## 第 1 章 测试\n- 内容"
    proj.background = "背景"
    proj.continuity = ""
    proj.llm = FakeLLM("润色后的正文。" * 60)

    await proj.step_chapter(1)
    polisher_prompts = [p for p in proj.llm.prompts if "文风体检" in p]
    check(bool(polisher_prompts), "润色提示词里带了「文风体检」这一段")
    if polisher_prompts:
        body = polisher_prompts[0]
        check("对白占比" in body, "体检点名了对白占比")
        check("下限" in body, "给了下限的具体数字")
        check("只能改写法" in body, "同时约束「不能改剧情」，防止它借机重写")

    # 反过来：正文完全达标时不该塞这段噪音
    proj2 = make_wf(tmp / "小说创作", "书达标", "wf-style-ok")
    MAT.mount(proj2.output_dir, REAL_SRC, keys=["style"], title="原书", merge=True)
    # 用参考书自己的原文当「达标样本」：它的统计天然落在自己的区间里，
    # 手搓一段对白密集的假样本反而会踩到「段长中位数」的下限。
    good = (REAL_SRC / "source.md").read_text(encoding="utf-8")[:6000]
    check(MAT.style_check(proj2.output_dir, good) == "",
          "参考书原文喂进去，体检不报任何问题（口径自洽）")


# ---------------------------------------------------------------- C. 采用参考细纲
async def test_adopt(a: NovelWorkflow) -> None:
    print("【3】「直接用参考细纲」分支")
    a.input.outline_mode = "adopt"
    fake = FakeLLM()
    a.llm = fake
    await a.step_chapter_outline()
    out = a.chapter_outline
    check(out.strip() != "", "采用模式下细纲不是空的")
    check("## 第 1 章" in out, "细纲里有「## 第 1 章」这种可解析的标题")
    check("采用参考细纲" in out, "文件头写明了这是采用模式")
    check(MARK_PERSON in out, "采用模式确实搬了原书内容（这正是它的用途）")
    check(not fake.prompts, "采用模式一次模型都没调（省钱是它的第二个用途）")
    check(a.doc_text("chapter_outline", 1).strip() != "", "单章细纲也落盘了，主笔能取到")

    # 没挂细纲块时必须退回 AI 模式，不能静默产出空细纲
    a.input.outline_mode = "adopt"
    MAT.unmount(a.output_dir, "outline")
    fake2 = FakeLLM("AI 自己写的细纲。")
    a.llm = fake2
    a.current_chapter, a.chapter_outline = 1, ""
    await a.step_chapter_outline()
    check(bool(fake2.prompts), "没有细纲块时改回调模型，而不是产出空细纲")
    a.input.outline_mode = "ai"


def main() -> int:
    if not REAL_SRC.exists():
        print(f"缺少真蒸馏目录：{REAL_SRC}")
        return 2

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        # 造一份「蒸馏目录」并让 _resolve_distill_folder 能扫到
        distill_root = tmp / "蒸馏"
        distill_root.mkdir(parents=True)
        src = distill_root / REAL_SRC.name
        shutil.copytree(REAL_SRC, src)
        meta = json.loads((src / "meta.json").read_text(encoding="utf-8"))
        meta["id"] = src.name
        (src / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")

        old_distill = config.DISTILL_DIR
        config.DISTILL_DIR = distill_root
        try:
            a, b = test_api(tmp, src)
            asyncio.run(test_prompt_isolation(a, b))
            asyncio.run(test_style_check_in_prompt(tmp))
            asyncio.run(test_adopt(a))
        finally:
            config.DISTILL_DIR = old_distill
            M._workflows.pop("wf-a", None)
            M._workflows.pop("wf-b", None)

    print("=" * 60)
    if _fail:
        print(f"❌ {_fail} 项失败")
        return 1
    print("✅ 全部通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
