"""蒸馏 → 创作 这条链的「接线」测试。

## 为什么单独一个文件

这条链的两端各自都有测试：`test_parts.py` 测「产物能拆成几块」，
`test_material.py` 测「素材箱存取」，`test_isolation.py` 测「A 书不串到 B 书」。
但**中间那一层没人测**——界面传什么标识、后端认不认、缺料时提示什么。

2026-12-09 发现的 404 就是这么漏掉的：
    前端取材下拉的 option value 是**目录名**（`凡骨-扫榜联调测试-smjzxb`），
    后端 `_resolve_distill_folder` 只比 `meta.json` 里的 **id**（`12fcc3d0d956`），
    于是「读取素材」「挂到这本书」两个按钮全部 404「蒸馏任务不存在」。
    所有单测都是直接传路径，全绿 —— 功能是死的，测试是绿的。

所以这里必须走 HTTP 层，不能只调函数。

## 覆盖

  【1】目录解析：目录名 / id / 路径穿越 / 不存在
  【2】产物列表：完整、半成品（缺文风）、空壳（只有原文）各怎么显示
  【3】HTTP：用目录名调 /parts 必须 200（回归 404 那个 bug）
  【4】细纲环节：没挂细纲块时，提示词里必须明确说「本次没有参考」
  【5】前端：preparedId 必须落在 localStorage（刷新不丢）
"""
from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src import config  # noqa: E402
from src.creation import material as MAT  # noqa: E402
from src.creation.engine import NovelInput, NovelWorkflow  # noqa: E402
import src.main as MAIN  # noqa: E402

_fail = 0
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "distill-sample"


def check(cond: bool, msg: str) -> None:
    global _fail
    print(("  ✅ " if cond else "  ❌ ") + msg)
    if not cond:
        _fail += 1


# ---------------------------------------------------------------- 造样本
def _make_distill(tmp: Path) -> Path:
    """在临时目录里造三份蒸馏产物：完整 / 半成品 / 空壳。"""
    root = tmp / "蒸馏"
    root.mkdir(parents=True, exist_ok=True)

    full = root / "完整的书-aaaaaa"
    full.mkdir()
    (full / "meta.json").write_text(json.dumps(
        {"id": "aaa111", "title": "完整的书", "outline_grain": 1}, ensure_ascii=False), encoding="utf-8")
    for n in ("全书总纲.md", "人物卡.md", "世界观设定.md", "情节脉络.md", "章节细纲.md", "文风档案.md"):
        (full / n).write_text(f"# {n}\n\n## 一、故事内核\n占位\n", encoding="utf-8")
    (full / "distillation.json").write_text(json.dumps(
        {"characters": {"甲": {}}, "events": [{}], "world": [], "themes": [],
         "chapter_outlines": [{"no": 1}]}, ensure_ascii=False), encoding="utf-8")

    half = root / "半成品的书-bbbbbb"
    half.mkdir()
    (half / "meta.json").write_text(json.dumps(
        {"id": "bbb222", "title": "半成品的书", "outline_grain": 0}, ensure_ascii=False), encoding="utf-8")
    (half / "全书总纲.md").write_text("# 半成品\n\n## 一、故事内核\n占位\n", encoding="utf-8")
    (half / "人物卡.md").write_text("# 人物卡\n\n## 人物详表\n", encoding="utf-8")

    empty = root / "空壳-cccccc"
    empty.mkdir()
    (empty / "meta.json").write_text(json.dumps(
        {"id": "ccc333", "title": "空壳"}, ensure_ascii=False), encoding="utf-8")
    (empty / "source.md").write_text("只有原文，还没抽出来\n", encoding="utf-8")
    return root


# ---------------------------------------------------------------- 【1】
def test_resolve(tmp: Path) -> None:
    print("【1】目录解析：界面传目录名，后端必须认")
    old = config.DISTILL_DIR
    config.DISTILL_DIR = _make_distill(tmp)
    try:
        d = MAIN._resolve_distill_folder("完整的书-aaaaaa")
        check(d is not None and d.name == "完整的书-aaaaaa", "传目录名能定位到目录")
        d = MAIN._resolve_distill_folder("aaa111")
        check(d is not None and d.name == "完整的书-aaaaaa", "传 meta 里的 id 也能定位")
        check(MAIN._resolve_distill_folder("../config") is None, "带 ../ 的请求被拒（防路径穿越）")
        check(MAIN._resolve_distill_folder("a/b") is None, "带斜杠的请求被拒")
        check(MAIN._resolve_distill_folder("") is None, "空串返回 None，不瞎猜")
        check(MAIN._resolve_distill_folder("不存在的书") is None, "不存在的名字返回 None")
    finally:
        config.DISTILL_DIR = old


# ---------------------------------------------------------------- 【2】
def test_refs(tmp: Path) -> None:
    print("【2】产物列表：半成品也要列出来，但要标清楚缺什么")
    old = config.DISTILL_DIR
    config.DISTILL_DIR = _make_distill(tmp)
    try:
        body = json.loads(MAIN.list_distill_refs().body)
        by_name = {x["name"]: x for x in body["refs"]}

        check("完整的书" in by_name, "完整的书出现在列表里")
        f = by_name.get("完整的书") or {}
        check(f.get("ready") is True, "完整的书 ready=True")
        check(f.get("missing") == [], "完整的书不报缺")
        check(f.get("id") == "aaa111", "列表带 id（蒸馏页跳转要用它匹配）")
        check(f.get("path"), "完整的书有 distillation.json 路径（旧挂载方式要用）")

        check("半成品的书" in by_name, "半成品出现在列表里（跑到一半崩了也能用）")
        h = by_name.get("半成品的书") or {}
        check(h.get("ready") is False, "半成品 ready=False，界面据此标「半成品」")
        check("文风档案" in (h.get("missing") or []), "半成品点名缺「文风档案」")
        check("章节细纲" not in (h.get("missing") or []),
              "用户本来就没要细纲（outline_grain=0）时，不误报「缺细纲」")
        check(not h.get("path"), "半成品没有 json 路径（旧挂载方式不列它）")

        check("空壳" not in by_name, "只有原文的空壳不出现（没东西可给）")
    finally:
        config.DISTILL_DIR = old


# ---------------------------------------------------------------- 【3】
def test_http_parts(tmp: Path) -> None:
    print("【3】HTTP 层：用目录名调 /parts 必须 200（回归 2026-12-09 的 404）")
    old = config.DISTILL_DIR
    config.DISTILL_DIR = _make_distill(tmp)
    try:
        from fastapi.testclient import TestClient
        client = TestClient(MAIN.app)          # 不进 with，不触发 lifespan 全量恢复
        r = client.get("/api/distill/完整的书-aaaaaa/parts")
        check(r.status_code == 200, f"目录名调 /parts 返回 200（实际 {r.status_code}）")
        if r.status_code == 200:
            keys = [b["key"] for b in r.json().get("blocks", [])]
            check("setting" in keys and "cast" in keys, "返回了设定块和人物块")

        r2 = client.get("/api/distill/aaa111/parts")
        check(r2.status_code == 200, "用 id 调 /parts 同样 200（两条路都通）")

        r3 = client.get("/api/distill/不存在的书/parts")
        check(r3.status_code == 404, "不存在的书仍然 404，没把错误吞掉")
    finally:
        config.DISTILL_DIR = old


# ---------------------------------------------------------------- 【4】
def test_outline_fallback(tmp: Path) -> None:
    print("【4】细纲环节：没挂细纲块时必须明说「本次没有参考」")
    if not FIXTURE.exists():
        check(False, f"缺少真蒸馏样本：{FIXTURE}")
        return
    proj = tmp / "接线测试书"
    wf = NovelWorkflow("bridgetest01", NovelInput.from_dict(
        {"title": "接线测试书", "chapters": 3, "words_per_chapter": 2000}), {}, proj)

    # 只挂文风，不挂细纲
    MAT.mount(wf.output_dir, FIXTURE, keys=["style"], title="参考书")
    text = wf._reference_outlines_for(1, 2)
    check("参考细纲：本次没有" in text, "没细纲块时，提示词里明确写「本次没有」")
    check("自己设计" in text, "并且告诉模型照卷规划自己编，别假装有骨架")

    # 补挂细纲（merge=True，只动点名块，不把文风连坐删掉）
    MAT.mount(wf.output_dir, FIXTURE, keys=["outline"], title="参考书", merge=True)
    text2 = wf._reference_outlines_for(1, 2)
    check("参考细纲：《参考书》" in text2, "挂上细纲块后，提示词里出现参考细纲")
    check("本次没有" not in text2, "有参考时不再说「本次没有」")
    check("文风块" in "".join(b["name"] for b in MAT.status(wf.output_dir) if b["mounted"])
          or MAT.block_for_step(wf.output_dir, "writer") != "",
          "merge 挂细纲没把文风块连坐删掉")

    # 参考书只有 6 章，问第 7 章 → 要明确说这一章取不到，且与「完全没挂」区分开
    text3 = wf._reference_outlines_for(7, 7)
    check("第 7–7 章没有" in text3, "参考书章数不够时，点名说这一章取不到")
    check("本次没有" not in text3, "挂了细纲块但缺章，不能说成「本次没有」（两种缺法提示要分开）")


# ---------------------------------------------------------------- 【5】
def test_frontend_state() -> None:
    print("【5】前端：项目壳子 id 必须落 localStorage（刷新不丢）")
    html = (ROOT / "src" / "static" / "create.html").read_text(encoding="utf-8")
    check('localStorage.setItem(PREPARED_KEY' in html, "建壳子时写入 localStorage")
    check('localStorage.getItem(PREPARED_KEY)' in html, "页面加载时读回")
    check('localStorage.removeItem(PREPARED_KEY)' in html, "开跑 / 壳子失效时清掉")
    check("?source=" in html or 'get("source")' in html, "支持从蒸馏页带 source 参数跳过来")


def main() -> int:
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        test_resolve(tmp / "a")
        test_refs(tmp / "b")
        test_http_parts(tmp / "c")
        test_outline_fallback(tmp / "d")
        test_frontend_state()
    print("=" * 60)
    if _fail:
        print(f"❌ {_fail} 项失败")
        return 1
    print("✅ 全部通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
