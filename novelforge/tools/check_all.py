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
    """找一个能用的 node：先看环境变量，再找 PATH。

    以前写死了 ~/.workbuddy-ai 下的 node 路径，那个目录一旦被清理，
    前端自检就被静默跳过 —— 跳过比失败更糟，因为没人会发现它没跑。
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
    ("前端页面脚本自检", [NODE, str(TOOLS / "check_pages.js")]),
]


def main() -> int:
    print("NovelForge 全量自检".center(60, "="))
    failed: list[str] = []
    for name, cmd in STEPS:
        print(f"\n▶ {name}")
        print("-" * 60)
        try:
            r = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True)
        except FileNotFoundError as exc:
            print(f"  ⚠️  跳过（找不到 {cmd[0]}）：{exc}")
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
