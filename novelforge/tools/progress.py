#!/usr/bin/env python3
"""看一眼进度：写了多少章、指标掉没掉、还差多久。

    python tools/progress.py                      # 《拾骨人》正本，目标 68 章
    python tools/progress.py --project "data/小说创作/拾骨人-重写" --target 11
    python tools/progress.py --watch 30           # 每 30 秒刷新一次，Ctrl-C 停
    python tools/progress.py --json               # 给别的程序吃

只读文件，不改任何东西：可以一边写一边看。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(APP_DIR))

from src import skill_router as skills  # noqa: E402

BAR_W = 28


def _bar(done: int, total: int) -> str:
    total = max(total, 1)
    filled = min(BAR_W, int(BAR_W * done / total))
    return "█" * filled + "·" * (BAR_W - filled)


def _fmt(n: float, unit: str = "") -> str:
    return f"{n:.1f}{unit}"


def _running() -> int:
    """还有几个 gen_headless 在跑。ps 比锁文件可靠。"""
    try:
        out = subprocess.run(["pgrep", "-f", "gen_headless.py"], capture_output=True, text=True, timeout=5)
        return len([x for x in out.stdout.split() if x.strip()])
    except Exception:  # noqa: BLE001
        return 0


def _title(project: Path) -> str:
    """书名优先取 project.json 里的，目录名只是文件夹名。"""
    pj = project / "project.json"
    try:
        d = json.loads(pj.read_text(encoding="utf-8"))
        # project.json 有两种历史形态：裸 NovelInput，或 {"input": NovelInput}
        return (d.get("input") or d).get("title") or project.name
    except Exception:  # noqa: BLE001
        return project.name


def collect(project: Path, target: int) -> dict:
    state_file = project / "state.json"
    state = json.loads(state_file.read_text(encoding="utf-8")) if state_file.exists() else {}
    chapters_dir = project / "chapters"
    receipts = project / "receipts"

    rows: list[dict] = []
    for f in sorted(chapters_dir.glob("*-polished.md")):
        try:
            no = int(f.stem.split("-")[0])
        except ValueError:
            continue
        text = f.read_text(encoding="utf-8", errors="ignore")
        m = skills.lint(text)
        issues = skills.gate(m)
        rec = {}
        rp = receipts / f"{no:03d}.json"
        if rp.exists():
            try:
                rec = json.loads(rp.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                rec = {}
        rows.append({
            "no": no,
            "title": text.strip().split("\n", 1)[0][:22],
            "words": m["chars"],
            "avg": m["avg_sentence_len"],
            "dlg": m["dialogue_ratio"],
            "run": m["dialogue_run"],
            "qa": m["dialogue_qa_run"],
            "issues": issues,
            "hook": rec.get("hook_type") or "",
            "mtime": f.stat().st_mtime,
        })

    done = len(rows)
    nxt = int(state.get("current_chapter") or 0)
    # 速度：取最近三章的落盘间隔（一章 = 细纲 + 主笔 + 润色 + 记忆，通常 3–5 分钟）
    # 只取「连贯的」章节间隔：中途停过（比如去重写前 11 章）会留下几小时的假间隔，
    # 混进来就会算出 27 分钟/章 这种鬼数字。
    gaps = [rows[i]["mtime"] - rows[i - 1]["mtime"] for i in range(1, len(rows))]
    gaps = sorted(g for g in gaps if 60 <= g <= 900)
    per_chapter = gaps[len(gaps) // 2] if gaps else 0
    remain = max(target - done, 0)
    eta = per_chapter * remain if per_chapter else 0

    return {
        "project": str(project),
        "title": _title(project),
        "target": target,
        "state": {k: state.get(k) for k in ("current_chapter", "current_volume", "status", "error_message")},
        "done": done,
        "next": nxt,
        "words": sum(r["words"] for r in rows),
        "failed": sum(1 for r in rows if r["issues"]),
        "avg": round(sum(r["avg"] for r in rows) / done, 1) if done else 0,
        "dlg": round(sum(r["dlg"] for r in rows) / done, 3) if done else 0,
        "per_chapter": per_chapter,
        "eta_seconds": eta,
        "rows": rows,
        "running": _running(),
    }


def render(d: dict, tail: int = 6) -> str:
    lines: list[str] = []
    pct = d["done"] / max(d["target"], 1) * 100
    lines.append(f"《{d.get('title') or Path(d['project']).name}》  {_bar(d['done'], d['target'])}  {d['done']}/{d['target']} 章（{pct:.0f}%）")
    lines.append(f"字数 {d['words']:,}   均句长 {d['avg']}   均对话 {d['dlg']:.1%}   闸门未过 {d['failed']} 章")
    st = d["state"]
    lines.append(f"状态 {st.get('status') or '-'}   下一章 {d['next'] or '-'}   第 {st.get('current_volume') or '-'} 卷"
                 f"   进程 {'在跑 ×' + str(d['running']) if d['running'] else '没在跑'}")
    if d["per_chapter"] and d["eta_seconds"]:
        eta = time.localtime(time.time() + d["eta_seconds"])
        lines.append(f"节奏 {d['per_chapter'] / 60:.1f} 分钟/章   剩 {d['eta_seconds'] / 3600:.1f} 小时"
                     f"   预计 {time.strftime('%H:%M', eta)} 收尾")
    if st.get("error_message"):
        lines.append(f"上次错误：{st['error_message'][:80]}")

    lines.append("")
    lines.append("章  字数   句长  对话   问答  钩子      体检")
    for r in d["rows"][-tail:]:
        mark = "✅" if not r["issues"] else "⚠️ " + r["issues"][0][:26]
        lines.append(f"{r['no']:>3} {r['words']:>5} {r['avg']:>5} {r['dlg']:>5.1%} {r['qa']:>4}  "
                     f"{(r['hook'] or '-'):<8} {mark}")
    if d["failed"]:
        bad = [r["no"] for r in d["rows"] if r["issues"]]
        lines.append("")
        lines.append(f"体检有问题的章：{bad[:12]}{' …' if len(bad) > 12 else ''}")
    return "\n".join(lines)


def render_md(d: dict) -> str:
    """同一份数据写成 Markdown：手机、Obsidian、git diff 都能看。"""
    st = d["state"]
    pct = d["done"] / max(d["target"], 1) * 100
    out = [f"# 《{d.get('title') or Path(d['project']).name}》进度  {time.strftime('%m-%d %H:%M')}", ""]
    out.append(f"- 进度：**{d['done']} / {d['target']} 章**（{pct:.0f}%）｜第 {st.get('current_volume') or '-'} 卷")
    out.append(f"- 字数：{d['words']:,}｜均句长 {d['avg']}｜均对话 {d['dlg']:.1%}｜闸门未过 {d['failed']} 章")
    out.append(f"- 状态：{st.get('status') or '-'}｜下一章 {d['next'] or '-'}｜"
               f"进程 {'在跑' if d['running'] else '没在跑'}")
    if d["per_chapter"] and d["eta_seconds"]:
        eta = time.localtime(time.time() + d["eta_seconds"])
        out.append(f"- 节奏：{d['per_chapter'] / 60:.1f} 分钟/章｜剩 {d['eta_seconds'] / 3600:.1f} 小时｜"
                   f"预计 {time.strftime('%H:%M', eta)} 收尾")
    out += ["", "| 章 | 字数 | 句长 | 对话 | 问答链 | 钩子 | 体检 |", "|---|---|---|---|---|---|---|"]
    for r in d["rows"][-12:]:
        out.append(f"| {r['no']} | {r['words']} | {r['avg']} | {r['dlg']:.1%} | {r['qa']} | "
                   f"{r['hook'] or '-'} | {'✅' if not r['issues'] else '⚠️ ' + r['issues'][0][:24]} |")
    bad = [r["no"] for r in d["rows"] if r["issues"]]
    if bad:
        out += ["", f"体检待修：{bad}"]
    return "\n".join(out) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", default=str(APP_DIR / "data/小说创作/拾骨人-demo"))
    ap.add_argument("--target", type=int, default=68, help="目标章数（默认第 2 卷末 68）")
    ap.add_argument("--watch", type=int, default=0, help="每 N 秒刷新，0 = 只打印一次")
    ap.add_argument("--tail", type=int, default=6, help="列最近几章")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--md", default="", help="同时把一版 Markdown 进度写到这个路径（给 Obsidian / 手机看）")
    a = ap.parse_args()
    proj = Path(a.project)
    if not proj.is_absolute():
        proj = APP_DIR / proj

    while True:
        d = collect(proj, a.target)
        if a.md:
            Path(a.md).write_text(render_md(d), encoding="utf-8")
        if a.json:
            print(json.dumps({k: v for k, v in d.items() if k != "rows"}, ensure_ascii=False, indent=2))
        else:
            text = render(d, a.tail)
            if a.watch:
                print("\033[2J\033[H" + text, flush=True)     # 清屏重画
            else:
                print(text)
        if not a.watch:
            return 0
        try:
            time.sleep(a.watch)
        except KeyboardInterrupt:
            return 0


if __name__ == "__main__":
    raise SystemExit(main())