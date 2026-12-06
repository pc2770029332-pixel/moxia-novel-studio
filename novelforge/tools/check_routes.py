"""路由与请求体模型的静态检查。

这两个坑在本项目里各踩过一次，都是「跑起来才发现接口 404 / 422」：

1. 路由顺序：FastAPI 按注册顺序匹配，动态段 `/api/distill/{job_id}` 会
   把后面注册的静态段 `/api/distill/refs` 当成 job_id="refs" 吃掉（404）。
2. 模型定义顺序：本文件有 `from __future__ import annotations`，注解是延迟
   求值的字符串。模型若定义在使用它的路由之后，FastAPI 注册时解析不到类型，
   会把整个模型退化成 query 参数，接口永远返回 422 missing query payload。

两者都是纯静态可判定的，没必要等到手点页面才发现。
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MAIN = ROOT / "src" / "main.py"


def parse() -> tuple[list[tuple[int, str, str]], dict[str, int]]:
    lines = MAIN.read_text(encoding="utf-8").split("\n")
    routes: list[tuple[int, str, str]] = []
    models: dict[str, int] = {}
    for i, line in enumerate(lines, 1):
        m = re.match(r'@app\.(get|post|put|patch|delete)\("([^"]+)"', line)
        if m:
            routes.append((i, m.group(1).upper(), m.group(2)))
        m = re.match(r"class\s+(\w+)\(BaseModel\):", line)
        if m:
            models[m.group(1)] = i
    return routes, models


def segments(path: str) -> list[str]:
    return [s for s in path.strip("/").split("/") if s]


def check_route_order(routes) -> list[str]:
    """后注册的静态段，是否已经被先注册的动态段吞掉。"""
    problems = []
    seen: list[list[str]] = []
    for lineno, method, path in routes:
        segs = segments(path)
        for prev_segs, prev_path, prev_method in seen:
            if len(prev_segs) != len(segs):
                continue
            if prev_method != method:
                continue
            # 只比「字面段完全一致、动态段位置相同」的路径。
            # 以前这里不做字面比对，导致 /api/providers/{id} 会误报成
            # 吃掉了 /api/distill/jobs —— 前缀根本不同的两条路由。
            if any(not a.startswith("{") and a != b
                   for a, b in zip(prev_segs, segs)):
                continue
            for a, b in zip(prev_segs, segs):
                if a.startswith("{") and not b.startswith("{"):
                    problems.append(
                        f"第 {lineno} 行 {method} {path} 永远匹配不到："
                        f"前面第 {prev_path[0]} 行的 {method} {prev_path[1]} "
                        f"会把 '{b}' 当成 {a} 吃掉")
                    break
        seen.append((segs, (lineno, path), method))
    return problems


def check_model_order(routes, models, lines) -> list[str]:
    """请求体模型是否定义在使用它的路由之前。"""
    problems = []
    for lineno, method, path in routes:
        if method not in ("POST", "PUT", "PATCH"):
            continue
        # 装饰器往下找函数签名（通常紧跟着，最多容忍 4 行装饰器/空行）
        for j in range(lineno, min(lineno + 6, len(lines) + 1)):
            hit = None
            for name, defline in models.items():
                if re.search(rf"\b{name}\b", lines[j - 1]):
                    hit = (name, defline)
                    break
            if hit:
                name, defline = hit
                if defline > lineno:
                    problems.append(
                        f"第 {lineno} 行 {method} {path} 用了 {name}，"
                        f"但它定义在第 {defline} 行（在路由之后）→ 该接口会返回 422")
                break
    return problems


def main() -> None:
    print("路由与模型顺序检查".center(56, "="))
    if not MAIN.exists():
        print(f"找不到 {MAIN}")
        sys.exit(1)
    lines = MAIN.read_text(encoding="utf-8").split("\n")
    routes, models = parse()
    print(f"\n共 {len(routes)} 条路由、{len(models)} 个请求体模型\n")

    problems = check_route_order(routes) + check_model_order(routes, models, lines)
    if problems:
        for p in problems:
            print("❌ " + p)
        print(f"\n发现 {len(problems)} 处问题")
        sys.exit(1)
    print("✅ 路由顺序无冲突")
    print("✅ 请求体模型都定义在路由之前")
    print("\n路由清单：")
    for lineno, method, path in routes:
        print(f"   {lineno:>4}  {method:<6} {path}")


if __name__ == "__main__":
    main()
