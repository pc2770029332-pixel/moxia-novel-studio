"""无界面跑书：按配置直接推进工作流，生成前 N 章。

用途：不想开界面盯着，先跑一批正文看效果；也用于 A/B 对照（关/开 skill 各跑一段）。

用法：
    python tools/gen_headless.py --config novel.json --chapters 10
    python tools/gen_headless.py --config novel.json --dir data/小说创作/我的书 --chapters 3

配置（JSON）就是界面「新建项目」那套字段，另可带 cards：
    {
      "title": "...", "genre": "...", "premise": "...", "style": "...",
      "words_per_chapter": 3000, "total_words": 600000, "batch_size": 10,
      "cards": [{"kind": "character", "title": "沈砚", "body": "..."}]
    }
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import random
import sys
import time
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent.parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from src import config                      # noqa: E402
from src.creation.engine import NovelInput, NovelWorkflow, StepState   # noqa: E402


def _settings() -> dict:
    path = Path(config.SETTINGS_FILE)
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


async def run(cfg: dict, out_dir: Path, chapters: int, fresh: bool = False) -> None:
    cards = cfg.pop("cards", []) or []
    inp = NovelInput.from_dict(cfg)
    if chapters < 1:
        chapters = min(inp.chapters, inp.batch_size)
    out_dir.mkdir(parents=True, exist_ok=True)
    settings = _settings()
    on_event = lambda kind, data: _log(kind, data)          # noqa: E731
    if not fresh and (out_dir / "state.json").exists():
        # 续写必须用 restore：连续性记忆（人物状态、伏笔、时间线）在 memory/state.json 里，
        # 新建一个空 workflow 会把前 11 章的记忆全丢掉，第 12 章就会开始「不认识」老周。
        wf = NovelWorkflow.restore(out_dir, settings, event_queue=asyncio.Queue())
        wf.on_event = on_event
        wf.status = "running"
        # 设定口径以这次配置为准（比如刚把对话配额收紧了），记忆沿用旧的
        for field in ("style", "extra", "genre", "taboo", "pov", "audience", "reference", "premise", "theme"):
            if cfg.get(field):
                setattr(wf.input, field, cfg[field])
    else:
        wf = NovelWorkflow(f"headless{int(time.time())}", inp, settings, out_dir,
                           event_queue=asyncio.Queue(), on_event=on_event)
    for card in cards:
        wf.add_card(str(card.get("kind", "character")), str(card.get("title", "")), str(card.get("body", "")))

    # 续跑：已有成果直接接管，不在同一个项目上重复烧钱
    bible = out_dir / "bible.md"
    if bible.exists() and bible.stat().st_size > 500:
        wf.background = bible.read_text(encoding="utf-8")
        wf.steps["background"].status = "done"
        print(f"  续用已有背景设定 {len(wf.background)} 字", flush=True)
    vplan = out_dir / f"volumes/{wf.current_volume:03d}/volume-plan.md"
    if vplan.exists() and vplan.stat().st_size > 500:
        wf.volume_plan = vplan.read_text(encoding="utf-8")
        wf.steps["outline"].status = "done"
        print(f"  续用已有卷规划 {len(wf.volume_plan)} 字", flush=True)

    print(f"项目：{inp.title}｜{out_dir}", flush=True)
    if wf.steps["background"].status != "done" or not wf.background:
        t = time.time(); await wf.step_background()
        print(f"  背景设定 {len(wf.background)} 字（{time.time()-t:.0f}s）", flush=True)
    await wf._step("background_review", "done", "无界面模式自动通过")

    if wf.steps["outline"].status != "done" or not wf.volume_plan:
        t = time.time(); await wf.step_volume_plan()
        print(f"  本卷规划 {len(wf.volume_plan)} 字（{time.time()-t:.0f}s）", flush=True)
    await wf._step("review", "done", "无界面模式自动通过")

    if wf.steps["chapter_outline"].status != "done" or not wf.chapter_outline:
        t = time.time(); await wf.step_chapter_outline()
        print(f"  细纲 {len(wf.chapter_outline)} 字（{time.time()-t:.0f}s）", flush=True)
    await wf._step("chapter_review", "done", "无界面模式自动通过")

    start = wf.current_chapter
    stop = min(start + chapters - 1, inp.chapters)
    total = 0
    while wf.current_chapter <= stop:
        wf.batch_end = min(wf.current_chapter + inp.batch_size - 1, stop)
        if not wf.chapter_outline:
            await _retry(wf.step_chapter_outline, "细纲")
            # engine 会把 batch_end 顶到「整批」的末尾（10+3-1=12），越过本轮的 stop；
            # 不夹回来就会多写两章 —— 这是花过钱才知道的坑
            wf.batch_end = min(wf.current_chapter + inp.batch_size - 1, stop)
            print(f"  细纲（第 {wf.current_chapter}–{wf.batch_end} 章）{len(wf.chapter_outline)} 字", flush=True)
        for no in range(wf.current_chapter, min(wf.batch_end, stop) + 1):
            wf.current_chapter = no
            t = time.time()
            await _retry(lambda n=no: wf.step_chapter(n), f"第 {no} 章")
            body = (wf.chapters.get(no) or {}).get("polished") or ""
            total += 1
            print(f"  第 {no} 章 {len(body)} 字（{time.time()-t:.0f}s）", flush=True)
        wf.current_chapter = min(wf.batch_end, stop) + 1
        wf.chapter_outline = ""
        wf._reset_batch_steps()
        # 卷末交班：run() 里有这段，手动驱动必须自己补，否则第 35 章还在照第 1 卷的规划写
        per_volume = max(1, math.ceil(wf.input.volume_words / wf.input.words_per_chapter))
        volume_end = min(wf.current_volume * per_volume, wf.input.chapters)
        if wf.current_chapter > volume_end and wf.current_chapter <= wf.input.chapters:
            handoff = "# 第 %d 卷交接信息\n\n%s" % (wf.current_volume, wf.continuity)
            wf._write(f"volumes/{wf.current_volume:03d}/handoff.md", handoff)
            print(f"  第 {wf.current_volume} 卷交班已写", flush=True)
            wf.current_volume += 1
            wf.volume_plan = ""
            wf.steps["outline"] = StepState("outline", "本卷规划")
            wf.steps["review"] = StepState("review", "卷规划审核")
        wf._write("state.json", json.dumps(wf.to_dict(False), ensure_ascii=False, indent=2))

    wf.status = "paused"
    wf._write("state.json", json.dumps(wf.to_dict(False), ensure_ascii=False, indent=2))
    await wf.llm.close()
    print(f"完成：{total} 章（{start}–{stop}），落盘 {out_dir}", flush=True)



async def _retry(fn, label: str, tries: int = 6):
    """上游断流是常态：同一步重跑，已生成的正文/细纲不会重复写。

    网关「temporarily unavailable」会连着来几分钟，4 次×30s 撑不过去
    （第 15 章就是这么停的），改成 20s 起步翻倍、封顶 120s。
    """
    for i in range(1, tries + 1):
        try:
            return await fn()
        except Exception as exc:                      # noqa: BLE001
            if i == tries:
                raise
            wait = min(20 * 2 ** (i - 1), 120) + random.randint(0, 5)
            print(f"  [{label}] 第 {i} 次失败：{type(exc).__name__}: {str(exc)[:120]} → {wait}s 后重试", flush=True)
            await asyncio.sleep(wait)


def _log(kind: str, data: dict) -> None:
    if kind in {"warn", "error"}:
        print(f"  [{kind}] {data.get('message', '')}", flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True, help="项目配置 JSON")
    ap.add_argument("--dir", help="输出目录（默认 data/小说创作/<书名>）")
    ap.add_argument("--chapters", type=int, default=0, help="本批生成章数（默认=一个细纲批次）")
    ap.add_argument("--fresh", action="store_true", help="忽略 state.json，按 start_chapter 重新起笔（整段重写用）")
    a = ap.parse_args()
    cfg = json.loads(Path(a.config).read_text(encoding="utf-8"))
    out = Path(a.dir) if a.dir else Path(config.CREATION_DIR) / str(cfg.get("title", "未命名"))
    asyncio.run(run(cfg, out, a.chapters, fresh=a.fresh))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())