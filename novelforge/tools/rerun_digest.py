"""只重跑「全书总纲」这一步，用来验证总纲拆成两篇后是否完整。

为什么单独做这个脚本：整本书蒸馏要十几分钟 + 几十次调用，改一句提示词就重跑
一遍太贵。总纲的输入是 distillation.json 里已经存好的 state，所以可以只跑这一步。

用法：
    python3 tools/rerun_digest.py <蒸馏目录>
    # 例如 python3 tools/rerun_digest.py ~/Desktop/novelforge/蒸馏/端到端验证-前6章-025r8i

产物直接覆盖该目录下的 全书总纲.md（旧的先备份成 全书总纲.bak.md）。
"""
from __future__ import annotations

import asyncio
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src import config                                  # noqa: E402
from src.distill.engine import DistillJob, DistillState  # noqa: E402


def load_settings() -> dict[str, dict]:
    """和 main.py 的 _build_settings 同口径：默认值打底，角色覆盖合并。"""
    settings: dict[str, dict] = {}
    for role in config.ROLES:
        settings[role] = {}
    settings["default"] = dict(config.DEFAULT_SETTINGS["default"])
    f = config.SETTINGS_FILE
    if f.exists():
        try:
            raw = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            raw = {}
        for role, cfg in raw.items():
            if isinstance(cfg, dict):
                settings.setdefault(role, {}).update(cfg)
    base = settings.get("default", {})
    for role in list(settings):
        merged = dict(base)
        merged.update(settings.get(role, {}))
        settings[role] = merged
    return settings


async def _print_event(payload: dict) -> None:
    """把进度/告警打到终端。没有这个，失败原因会被 _emit 静默丢掉。"""
    ev = payload.get("event")
    msg = (payload.get("data") or {}).get("message")
    if msg and ev in ("warn", "error", "file"):
        print(f"  [{ev}] {msg}")


async def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    outdir = Path(sys.argv[1]).expanduser().resolve()
    state_file = outdir / "distillation.json"
    if not state_file.exists():
        print(f"找不到 {state_file}")
        return 2

    raw = json.loads(state_file.read_text(encoding="utf-8"))
    state = DistillState.from_dict(raw.get("state") or raw)
    meta = json.loads((outdir / "meta.json").read_text(encoding="utf-8")) \
        if (outdir / "meta.json").exists() else {}

    old = outdir / "全书总纲.md"
    if old.exists():
        shutil.copy2(old, outdir / "全书总纲.bak.md")

    job = DistillJob(
        job_id=meta.get("id", "rerun-digest"),
        title=meta.get("title", outdir.name),
        text="",                       # 只跑总纲，不需要正文
        depth=meta.get("depth", "medium"),
        settings=load_settings(),
        output_dir=outdir,
        on_event=_print_event,         # 否则 warn 会被静默吞掉，看不到为什么失败
        outline_grain=meta.get("outline_grain", 1),
    )
    job.state = state
    job.total_chunks = meta.get("total_chunks", 0)
    job.processed_chunks = job.total_chunks

    print(f"人物 {len(state.characters)} 位 / 世界观 {len(state.world)} 条 / 情节 {len(state.events)} 个")
    await job._run_digest()                       # noqa: SLF001

    p = outdir / "全书总纲.md"
    if not p.exists():
        print("❌ 没生成 全书总纲.md")
        return 1
    body = p.read_text(encoding="utf-8")
    print(f"\n=== {p.name} {len(body.encode('utf-8'))} 字节 ===")
    for line in body.splitlines():
        if line.startswith("#"):
            print(line)
    need = DistillJob.DIGEST_CAST_SECTIONS + DistillJob.DIGEST_WORLD_SECTIONS
    miss = job._missing_sections(body, need)      # noqa: SLF001
    print("\n缺节：", "、".join(miss) if miss else "无 ✅")
    return 0 if not miss else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
