"""项目素材箱测试（`src/creation/material.py`）。

这个模块的核心承诺只有一条：**一本书的素材绝不会跑到另一本书里**。
所以下面每一节都在验「隔离」，而不是验功能是否齐全。

另外要验「复制而非引用」：删掉蒸馏任务之后，正在写的书不能断粮。
"""
from __future__ import annotations

import json
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.creation import material as M  # noqa: E402
from src.distill import parts as P      # noqa: E402

_fail = 0
# 真蒸馏样本：优先用仓库内的 fixtures（不随旧目录搬走），旧路径留作兜底
_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "distill-sample"
SRC = _FIXTURE if _FIXTURE.exists() else Path.home() / "Desktop/novelforge/蒸馏/端到端验证-前6章-025r8i"


def check(cond: bool, msg: str) -> None:
    global _fail
    print(("    ✅ " if cond else "    ❌ ") + msg)
    if not cond:
        _fail += 1


def _needs_src() -> bool:
    if not SRC.exists():
        print("    ⏭  缺少真蒸馏目录，跳过")
        return False
    return True


# ---------------------------------------------------------------- 1. 挂载
def test_mount(td: Path) -> Path:
    print("【1】挂载：文件落盘 + 清单正确")
    proj = td / "小说创作/书A"
    idx = M.mount(proj, SRC, job_id="job-1", title="端到端验证-前6章")

    files = {p.name for p in (proj / "素材").iterdir()}
    check(files == {"index.json", "setting.md", "cast.md", "structure.md",
                    "skin.md", "outline.md", "outline.json", "style.md", "style.json"},
          f"八份文件齐全（实际 {sorted(files)}）")
    check(set(idx["blocks"]) == set(P.BLOCK_KEYS), "清单六块齐全")
    check(idx["source"]["title"] == "端到端验证-前6章", "来源书名记下了")
    check(idx["source"]["job_id"] == "job-1", "来源任务 id 记下了")
    check(idx["blocks"]["outline"]["rows"] == 6, "细纲条数记在清单里")
    check(not idx["overwritten"], "首次挂载没有「覆盖手改」告警")

    # 头部说明不能进正文比对口径，否则永远显示「被改过」
    check(all(not s["edited"] for s in M.status(proj)), "刚挂完：六块都显示未手改")
    check(all(s["mounted"] for s in M.status(proj)), "刚挂完：六块都显示已挂载")
    return proj


# ---------------------------------------------------------------- 2. 隔离
def test_isolation(td: Path, proj_a: Path) -> None:
    print("【2】隔离：B 书拿不到 A 书的任何素材")
    proj_b = td / "小说创作/书B"
    proj_b.mkdir(parents=True)

    for step in ("background", "outline", "chapter_outline", "writer", "polisher"):
        check(M.block_for_step(proj_b, step) == "",
              f"B 书的 {step} 环节拿不到任何参考素材")
    check(M.all_blocks_for_adapt(proj_b) == "", "B 书的改编环节也拿不到")
    check(M.reference_outline_block(proj_b, 1) == "", "B 书取第 1 章参考细纲得到空")
    check(M.outline_rows(proj_b) == [], "B 书没有细纲数据")
    check(all(not s["mounted"] for s in M.status(proj_b)), "B 书六块全部未挂载")

    # A 书的内容绝不能出现在 B 书的提示词里
    a_text = M.block_for_step(proj_a, "background")
    key_phrase = "渡边彻"
    check(key_phrase in a_text, "A 书素材里确实有原文人名（用于对照）")
    check(key_phrase not in M.block_for_step(proj_b, "background"), "B 书提示词里没有人名")

    # 往 B 书挂一份不同的素材，A 书不受影响
    before_a = M.block_for_step(proj_a, "writer")
    M.mount(proj_b, SRC, keys=["style"], title="另一本")
    check(M.block_for_step(proj_a, "writer") == before_a, "给 B 挂素材后 A 的素材没变")
    check(M.block_for_step(proj_b, "writer") != "", "B 挂上文风后 writer 有素材了")
    check(M.block_for_step(proj_b, "background") == "",
          "B 只挂了文风，background 仍拿不到设定（按块隔离，不是整包共享）")


# ---------------------------------------------------------------- 3. 复制而非引用
def test_copy_not_reference(td: Path) -> None:
    print("【3】复制而非引用：删掉蒸馏任务后书不能断粮")
    tmp_src = td / "蒸馏/临时书"
    shutil.copytree(SRC, tmp_src)
    proj = td / "小说创作/书C"
    M.mount(proj, tmp_src, title="临时书")
    before = M.block_for_step(proj, "background")
    check(before != "", "挂载后能取到素材")

    shutil.rmtree(tmp_src)
    after = M.block_for_step(proj, "background")
    check(after == before, "蒸馏目录删掉后，素材一字不差还在")
    check(M.outline_for_chapter(proj, 1) is not None,
          "细纲数据也留在项目里（不靠蒸馏目录）")
    check(json.loads((proj / "素材/index.json").read_text("utf-8"))["source"]["dir"]
          == str(tmp_src), "清单里记着原始路径（只是记录，不用于读取）")


# ---------------------------------------------------------------- 4. 手改
def test_edited(td: Path) -> None:
    print("【4】手改检测 + 重挂覆盖告警")
    proj = td / "小说创作/书D"
    M.mount(proj, SRC, title="原书")
    f = proj / "素材/setting.md"
    f.write_text(f.read_text(encoding="utf-8") + "\n\n## 我加的设定\n主角改成女性。\n",
                 encoding="utf-8")

    st = {s["key"]: s for s in M.status(proj)}
    check(st["setting"]["edited"] is True, "手改过的块被标出来")
    check(st["cast"]["edited"] is False, "没改的块不受影响")
    check("主角改成女性" in M.block_for_step(proj, "background"),
          "手改的内容真的进了提示词（不是只改文件）")

    idx = M.mount(proj, SRC, title="原书")
    check("setting" in idx["overwritten"], "重挂时明确告警「会覆盖你的手改」")
    st2 = {s["key"]: s for s in M.status(proj)}
    check(st2["setting"]["edited"] is False, "重挂后恢复成蒸馏原样")


# ---------------------------------------------------------------- 5. 部分挂 / 摘除
def test_partial_and_unmount(td: Path) -> None:
    print("【5】按块挂载 / 摘除")
    proj = td / "小说创作/书E"
    M.mount(proj, SRC, keys=["style", "cast"], title="只挂两块")
    check((proj / "素材/style.md").exists() and (proj / "素材/cast.md").exists(),
          "勾选的两块落盘了")
    check(not (proj / "素材/setting.md").exists(), "没勾的块不落盘")
    check(M.block_for_step(proj, "writer") != "", "文风可用 → 主笔有素材")
    check(M.block_for_step(proj, "outline") == "", "结构没挂 → 大纲环节拿不到")

    # merge：只补挂一块，别的块必须原样活着（曾经这里把整箱连坐删掉，损失一整次改编）
    M.mount(proj, SRC, keys=["cast", "setting"], title="补齐", merge=True)
    st = {x["key"]: x for x in M.status(proj)}
    check(st["style"]["mounted"] and st["setting"]["mounted"] and st["cast"]["mounted"],
          "merge 挂载只动点名的块，style 没被连坐删掉")
    check(M.block_for_step(proj, "background") != "", "merge 之后 background 仍能取到素材")
    M.unmount(proj, "cast"); M.unmount(proj, "setting")

    idx = M.mount(proj, SRC, keys=["nope", "style"], title="脏值")
    check(idx["ignored"] == ["nope"], "未知块名被忽略并记录，不抛异常")
    check("cast" not in idx["blocks"] and not (proj / "素材/cast.md").exists(),
          "这次没勾 cast，上次的 cast 被清掉（避免界面没勾但提示词还在用）")

    M.unmount(proj, "style")
    check(not (proj / "素材/style.md").exists(), "摘除后文件没了")
    check(M.block_for_step(proj, "writer") == "", "摘除后主笔拿不到文风")

    M.clear(proj)
    left = {f.name for f in (proj / "素材").iterdir()}
    check(left == {"index.json"}, f"清空后只剩清单本身（实际 {sorted(left)}）")
    check(M.status(proj) and all(not s["mounted"] for s in M.status(proj)),
          "清空后仍返回六块状态（界面不崩）")


# ---------------------------------------------------------------- 6. 预算
def test_budget(td: Path) -> None:
    print("【6】提示词预算：每章都塞的块必须小")
    proj = td / "小说创作/书F"
    M.mount(proj, SRC, title="预算")
    sizes = {s: len(M.block_for_step(proj, s))
             for s in ("background", "outline", "chapter_outline", "writer", "polisher")}
    check(sizes["writer"] <= 8000, f"主笔块 ≤8000 字（实际 {sizes['writer']}）")
    check(sizes["writer"] == sizes["polisher"], "主笔和润色吃同一份文风（口径一致）")
    check(sizes["chapter_outline"] <= 9000, f"细纲块 ≤9000 字（实际 {sizes['chapter_outline']}）")
    check(sizes["outline"] <= 30000, f"大纲块 ≤30000 字（实际 {sizes['outline']}）")

    ref = M.reference_outline_block(proj, 1)
    check("软骨架" in ref and "表层" in ref, "逐章参考细纲把软骨架/表层分开标了")
    check(M.reference_outline_block(proj, 999) == "", "没有的章号返回空串，不崩")


# ---------------------------------------------------------------- 7. 文风体检
def test_style_check(td: Path) -> None:
    print("【7】文风体检：把「差在哪」算出来，而不是再说一遍规则")
    proj = td / "小说创作/书H"
    M.mount(proj, SRC, title="体检")
    tg = M.style_targets(proj)
    check(tg and "对白占比%" in tg, "挂载时把参考书的量化目标存下来了")

    # 对白占比远低于原文（原文 23.7%，下限 16.6%）→ 必须报出来
    narration = "他走进教室，看见窗外的树，坐下，翻开书，又合上。\n\n" * 40
    msg = M.style_check(proj, narration)
    check("对白占比" in msg, "对白太少被体检抓到")
    check("下限" in msg and "16.6" in msg, "报出下限的具体数字（可核对，不是「偏少」这种空话）")

    # 长句狂堆 → 长句占比超上界
    long_sent = ("这是一个非常非常长的句子，" * 12) + "。"
    msg2 = M.style_check(proj, long_sent * 40)
    check("长句占比" in msg2, "长句太多被体检抓到")
    check("上限" in msg2, "报的是上限而不是下限（方向不能反）")

    check(M.style_check(proj, "") == "", "空正文不体检，返回空串")
    empty_proj = td / "小说创作/书I"
    empty_proj.mkdir(parents=True)
    check(M.style_check(empty_proj, narration) == "",
          "没挂文风块时返回空串（不瞎猜一个标准去要求模型）")

    # 与提示词里的硬约束必须同源：两边数字对不上就是自相矛盾
    from src.distill.style_stats import build_style_brief, style_bands
    brief = "\n".join(build_style_brief(tg))
    bands = {b["key"]: b for b in style_bands(tg)}
    check(f"不低于 {bands['对白占比%']['lo']}%" in brief,
          f"提示词里的对白下限与体检用的是同一个数（{bands['对白占比%']['lo']}%）")
    check(f"不得超过 {bands['长句占比%(>=50字)']['hi']}%" in brief,
          f"提示词里的长句上限与体检同源（{bands['长句占比%(>=50字)']['hi']}%）")


# ---------------------------------------------------------------- 8. 脏数据
def test_dirty(td: Path) -> None:
    print("【8】脏数据不崩")
    proj = td / "小说创作/书G"
    (proj / "素材").mkdir(parents=True)
    (proj / "素材/index.json").write_text("{这不是 json", encoding="utf-8")
    check(M.load_index(proj)["blocks"] == {}, "坏 index.json 当成空清单")
    check(M.block_for_step(proj, "writer") == "", "坏清单下拼装返回空，不抛异常")
    check(len(M.status(proj)) == len(P.BLOCK_KEYS), "坏清单下状态仍有六项")

    (proj / "素材/index.json").write_text("[]", encoding="utf-8")
    check(M.load_index(proj)["blocks"] == {}, "清单是数组（类型错）也不崩")

    (proj / "素材/outline.json").write_text("坏", encoding="utf-8")
    check(M.outline_rows(proj) == [], "坏 outline.json 返回空列表")
    check(M.outline_for_chapter(proj, 1) is None, "坏 outline.json 取章返回 None")


def main() -> int:
    if not _needs_src():
        return 0
    with tempfile.TemporaryDirectory() as td:
        root = Path(td)
        proj_a = test_mount(root)
        test_isolation(root, proj_a)
        test_copy_not_reference(root)
        test_edited(root)
        test_partial_and_unmount(root)
        test_budget(root)
        test_style_check(root)
        test_dirty(root)
    print("=" * 60)
    if _fail:
        print(f"❌ {_fail} 项失败")
        return 1
    print("✅ 全部通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
