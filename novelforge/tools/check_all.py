"""一键跑完所有检查：路由 → 单元测试 → 前端脚本自检。

改完代码后跑一次，比手点页面快得多，也能挡住「页面返回 200 但脚本全瘫」
这类 HTTP 状态码看不出来的问题。

用法：
    /Users/pengzhi/NovelFlow/.venv312/bin/python tools/check_all.py
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOOLS = Path(__file__).resolve().parent
PY = sys.executable
def _find_node() -> str:
    """找一个能用的 node：环境变量 → PATH → 常见安装路径 → WorkBuddy 托管目录。

    以前写死了 ~/.workbuddy-ai 下的具体版本号（22.22.2），托管 node 一升级
    （实际已到 22.23.4）就找不到，而主循环又把「找不到」当「跳过」——
    前端自检被静默跳过，跑完还显示全绿。这种「看起来通过了其实没跑」
    比直接失败更危险，所以现在找不到算失败。
    """
    import os
    import shutil

    env = os.environ.get("NOVELFORGE_NODE")
    if env and Path(env).exists():
        return env
    found = shutil.which("node")
    if found:
        return found
    for cand in ("/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"):
        if Path(cand).exists():
            return cand
    base = Path.home() / ".workbuddy-ai/binaries/node/versions"
    if base.exists():
        cands = sorted((d / "bin/node" for d in base.iterdir() if (d / "bin/node").exists()),
                       key=lambda x: x.parent.parent.name, reverse=True)
        if cands:
            return str(cands[0])
    return ""


NODE = _find_node()

STEPS = [
    ("路由与请求体模型顺序", [PY, str(TOOLS / "check_routes.py")]),
    ("修复回归测试", [PY, str(TOOLS / "test_fixes.py")]),
    ("历史管理测试", [PY, str(TOOLS / "test_history.py")]),
    ("skill 路由与文风体检", [PY, str(TOOLS / "test_skills.py")]),
    ("伏笔对账与 facts 归档测试", [PY, str(TOOLS / "test_promises.py")]),
    ("黄金三章与平台口径测试", [PY, str(TOOLS / "test_golden3.py")]),
    ("机器审稿测试", [PY, str(TOOLS / "test_review.py")]),
    ("扫榜解析测试", [PY, str(TOOLS / "test_market_scan.py")]),
    ("中途接手测试", [PY, str(TOOLS / "test_import_book.py")]),
    ("封面测试", [PY, str(TOOLS / "test_cover.py")]),
    ("文风统计单元测试", [PY, str(TOOLS / "test_style_stats.py")]),
    ("素材块拆分测试", [PY, str(TOOLS / "test_parts.py")]),
    ("项目素材箱测试", [PY, str(TOOLS / "test_material.py")]),
    ("项目隔离测试（抓提示词）", [PY, str(TOOLS / "test_isolation.py")]),
    ("改编环节测试", [PY, str(TOOLS / "test_adapt.py")]),
    ("蒸馏→创作接线测试（含 HTTP 层）", [PY, str(TOOLS / "test_bridge.py")]),
    ("实体去重测试（请求体积不随历史增长）", [PY, str(TOOLS / "test_dedupe.py")]),
    ("合并截断与同批去重回归", [PY, str(TOOLS / "test_merge_regressions.py")]),
    ("改编后台任务与状态恢复", [PY, str(TOOLS / "test_adapt_jobs.py")]),
    ("改编逐环执行与核对（HTTP应用到正文）", [PY, str(TOOLS / "test_adapt_contract.py")]),
    ("输出预算、截断接续与524恢复", [PY, str(TOOLS / "test_stream_budget.py")]),
    ("多卷恢复与运行时完整性", [PY, str(TOOLS / "test_runtime.py")]),
    ("前端页面脚本自检", [NODE, str(TOOLS / "check_pages.js")]),
]


def main() -> int:
    print("NovelForge 全量自检".center(60, "="))
    failed: list[str] = []
    for name, cmd in STEPS:
        print(f"\n▶ {name}")
        print("-" * 60)
        if not cmd[0]:
            failed.append(name)
            print("  ❌ 找不到 node，前端自检没能跑（按失败计，不再静默跳过）")
            continue
        try:
            r = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True)
        except FileNotFoundError as exc:
            failed.append(name)
            print(f"  ❌ 找不到 {cmd[0]}，这一项没能跑（按失败计）：{exc}")
            continue
        out = (r.stdout or "") + (r.stderr or "")
        if r.returncode != 0:
            failed.append(name)
            print(out.rstrip()[:4000])
            print(f"  ❌ {name} 未通过（exit {r.returncode}）")
        else:
            # 只回显结果行，保持输出可读
            tail = [l for l in out.splitlines() if l.strip()][-6:]
            print("\n".join("  " + l for l in tail))
            print(f"  ✅ {name} 通过")

    print("\n" + "=" * 60)
    if failed:
        print(f"❌ {len(failed)} 项未通过：" + "、".join(failed))
        return 1
    print(f"✅ 全部 {len(STEPS)} 项检查通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
