#!/usr/bin/env python3
"""A7 封面单测：尺寸口径、提示词构造、Key 解析、API 尺寸档位（不真调网）。"""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

_spec = importlib.util.spec_from_file_location("cover", Path(__file__).parent / "cover.py")
cv = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cv)

PASS = 0


def ok(cond: bool, name: str) -> None:
    global PASS
    if not cond:
        raise AssertionError(name)
    PASS += 1
    print(f"  ✅ {name}")


def main() -> None:
    print("== A7 封面 ==")
    # 1) 平台尺寸口径（与 src/platforms.py 一致）
    from src.platforms import PLATFORMS
    ok(cv.PLATFORM_SIZE["fanqie"] == (600, 800), "番茄 600×800")
    ok(cv.PLATFORM_SIZE["jjwxc"] == (200, 280), "晋江 200×280")
    for pid, info in PLATFORMS.items():
        if pid in cv.PLATFORM_SIZE:
            ok(tuple(info["cover"]) == cv.PLATFORM_SIZE[pid], f"{pid} 与 platforms.py 一致")

    # 2) API 档位映射
    ok(cv.API_SIZES["600x800"] == "1024x1536" and cv.API_SIZES["200x280"] == "1024x1536",
       "两种目标尺寸都映射到 1024x1536")

    # 3) 提示词模板变量齐全（format 不抛）
    text = cv.PROMPT_USER.format(title="拾骨人", genre="都市悬疑", width=600, height=800,
                                 ratio="600:800", bible="设定摘要")
    ok("拾骨人" in text and "600:800" in text, "提示词变量填充")
    ok("不要出现任何文字" in cv.PROMPT_SYSTEM and "尺寸建议" in cv.PROMPT_SYSTEM,
       "系统提示词含禁文字与尺寸要求")

    # 4) Key 解析：providers.json 第一家带 Key 的
    tmp = Path(tempfile.mkdtemp())
    prov = tmp / "providers.json"
    prov.write_text(json.dumps([
        {"base_url": "https://a.example.com/v1", "api_key": ""},
        {"base_url": "https://b.example.com/v1/", "api_key": "sk-b"},
    ]), encoding="utf-8")
    orig = cv.CONFIG_DIR
    cv.CONFIG_DIR = tmp
    try:
        url, key = cv._load_provider_key()
        ok(url == "https://b.example.com/v1" and key == "sk-b", "跳过无 Key 的供应商，尾部斜杠去掉")
        prov.write_text('{"oops": 1}', encoding="utf-8")
        ok(cv._load_provider_key() == ("", ""), "非列表结构返回空（不炸）")
        prov.unlink()
        ok(cv._load_provider_key() == ("", ""), "文件缺失返回空")
    finally:
        cv.CONFIG_DIR = orig

    # 5) 出图响应解析：b64 落盘（monkeypatch httpx）
    import httpx

    class FakeResp:
        def __init__(self, payload): self._p = payload
        def raise_for_status(self): pass
        def json(self): return self._p
        @property
        def content(self): return b"IMG"

    class FakeClient:
        def __init__(self, payload, rec): self.payload, self.rec = payload, rec
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def post(self, url, json=None, headers=None):
            self.rec.append({"url": url, "json": json, "headers": headers})
            return FakeResp(self.payload)
        def get(self, url):
            self.rec.append({"get": url})
            return FakeResp({})

    import base64
    rec: list = []
    target = tmp / "cover.png"
    cv.httpx = type("m", (), {"Client": lambda *a, **k: FakeClient(
        {"data": [{"b64_json": base64.b64encode(b"PNGDATA").decode()}]}, rec)})
    cv.gen_image("https://x.example.com/v1/", "sk-x", "gpt-image-1", "提示词", "1024x1536", target)
    ok(target.read_bytes() == b"PNGDATA", "b64_json 正确落盘")
    ok(rec[0]["url"] == "https://x.example.com/v1/images/generations", "端点拼接正确")
    ok(rec[0]["json"]["size"] == "1024x1536" and rec[0]["json"]["n"] == 1, "请求体 size/n")
    ok(rec[0]["headers"]["Authorization"] == "Bearer sk-x", "Authorization 头")

    # url 形态
    rec.clear()
    cv.httpx = type("m", (), {"Client": lambda *a, **k: FakeClient(
        {"data": [{"url": "https://img.example.com/a.png"}]}, rec)})
    cv.gen_image("https://x.example.com/v1", "sk-x", "m", "p", "1024x1536", tmp / "c2.png")
    ok((tmp / "c2.png").read_bytes() == b"IMG" and any("get" in r for r in rec), "url 形态下载落盘")

    print(f"\n结果：{PASS}/{PASS} 项通过")


if __name__ == "__main__":
    main()
