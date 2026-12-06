#!/usr/bin/env python3
"""封面生成（A7）：为已有作品产出封面提示词，可选调用图像 API 出图。

用法：
  # 只出提示词（写进 作品目录/cover/prompt.md）
  python tools/cover.py --project data/小说创作/某书-xxxxx

  # 指定平台（决定尺寸口径；默认读 project.json 里的 platform，再退 600×800）
  python tools/cover.py --project ... --platform jjwxc

  # 出图：OpenAI 兼容 /images/generations 端点（Key 取 providers.json 第一家，或 --api-key）
  python tools/cover.py --project ... --image --image-url https://api.xxx.com/v1 --image-model gpt-image-1

尺寸口径（与 src/platforms.py 一致）：
  番茄/起点/七猫/刺猬猫 → 600×800（3:4）；晋江 → 200×280（5:7）。
  多数图像 API 只给固定档位（1024×1024 / 1024×1536），3:4 出图后需按目标尺寸裁剪。
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import sys
import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from src.config import CONFIG_DIR, CREATION_DIR  # noqa: E402
import httpx  # noqa: E402
from src.llm_client import LLMClient  # noqa: E402

PLATFORM_SIZE = {"fanqie": (600, 800), "qidian": (600, 800), "qimao": (600, 800),
                 "ciweimao": (600, 800), "jjwxc": (200, 280)}
API_SIZES = {"600x800": "1024x1536", "200x280": "1024x1536"}  # 档位近似，出图后裁

PROMPT_SYSTEM = """你是网文封面策划。根据书名、题材与背景设定，产出一份可直接投给图像模型的中文封面提示词。
要求：
1. 主体一句话说清（人物/物件/场景 + 动势），风格词具体（赛璐璐/厚涂/水墨/写实CG…），色调给主色与情绪。
2. 构图注明主体位置与视线方向；预留顶部 1/5 放书名，画面里不要出现任何文字。
3. 最后单独一行输出：尺寸建议：W×H（W/H 按给定目标尺寸写）。
只输出提示词正文，不要标题，不要解释。"""

PROMPT_USER = """书名：{title}
题材：{genre}
目标尺寸：{width}×{height}（比例 {ratio}）
背景设定摘要：
{bible}"""


def _load_provider_key() -> tuple[str, str]:
    """providers.json 第一家带 api_key 的：返回 (base_url, key)。"""
    p = CONFIG_DIR / "providers.json"
    if not p.exists():
        return "", ""
    rows = json.loads(p.read_text(encoding="utf-8"))
    for row in rows if isinstance(rows, list) else []:
        if (row.get("api_key") or "").strip():
            return (row.get("base_url") or "").rstrip("/"), row["api_key"].strip()
    return "", ""


async def build_prompt(cfg_text_settings: dict, title: str, genre: str, width: int, height: int,
                       bible: str) -> str:
    llm = LLMClient()
    cfg = (cfg_text_settings.get("background") or cfg_text_settings.get("default") or {})
    messages = [
        {"role": "system", "content": PROMPT_SYSTEM},
        {"role": "user", "content": PROMPT_USER.format(
            title=title, genre=genre, width=width, height=height,
            ratio=f"{width}:{height}",
            bible=(bible or "（无）")[:1200])},
    ]
    return await llm.chat(cfg, messages, role="background")


def gen_image(api_url: str, api_key: str, model: str, prompt: str, size: str,
              out_path: Path) -> Path:
    """OpenAI 兼容 /images/generations；b64 或 url 二选一落盘。"""
    url = api_url.rstrip("/") + "/images/generations"
    payload = {"model": model, "prompt": prompt, "size": size, "n": 1}
    headers = {"Authorization": f"Bearer {api_key}"}
    with httpx.Client(timeout=300) as client:
        r = client.post(url, json=payload, headers=headers)
        r.raise_for_status()
        data = r.json()
    item = (data.get("data") or [{}])[0]
    b64 = item.get("b64_json")
    if b64:
        out_path.write_bytes(base64.b64decode(b64))
    elif item.get("url"):
        with httpx.Client(timeout=120, follow_redirects=True) as client:
            img = client.get(item["url"])
            img.raise_for_status()
            out_path.write_bytes(img.content)
    else:
        raise ValueError(f"图像响应里既没有 b64_json 也没有 url：{list(item.keys())}")
    return out_path


def main() -> None:
    from src.config import SETTINGS_FILE

    ap = argparse.ArgumentParser(description="封面：提示词 + 可选出图")
    ap.add_argument("--project", required=True, help="作品目录（含 project.json / bible.md）")
    ap.add_argument("--platform", default="", help="fanqie/qidian/qimao/jjwxc/ciweimao")
    ap.add_argument("--image", action="store_true", help="调图像 API 出图")
    ap.add_argument("--image-url", default="", help="OpenAI 兼容根地址（默认取 providers.json）")
    ap.add_argument("--api-key", default="")
    ap.add_argument("--image-model", default="gpt-image-1")
    args = ap.parse_args()

    proj = Path(args.project)
    pj = json.loads((proj / "project.json").read_text(encoding="utf-8"))
    title, genre = pj.get("title", ""), pj.get("genre", "")
    platform = args.platform or (pj.get("platform") or "").strip() or "fanqie"
    width, height = PLATFORM_SIZE.get(platform, (600, 800))
    bible = ""
    bp = proj / "bible.md"
    if bp.exists():
        bible = bp.read_text(encoding="utf-8", errors="ignore")[:1200]

    settings = json.loads(SETTINGS_FILE.read_text(encoding="utf-8")) if SETTINGS_FILE.exists() else {}
    cover_dir = proj / "cover"
    cover_dir.mkdir(exist_ok=True)

    print(f"生成提示词（{title} · {width}×{height} · {platform}）…")
    prompt = asyncio.run(build_prompt(settings, title, genre, width, height, bible))
    (cover_dir / "prompt.md").write_text(
        f"# 封面提示词 · {title}\n\n> 平台 {platform} · 目标尺寸 {width}×{height} · 生成于 "
        f"{datetime.datetime.now():%Y-%m-%d %H:%M}\n\n{prompt}\n", encoding="utf-8")
    print(f"✅ 提示词已写入 {cover_dir / 'prompt.md'}")

    if not args.image:
        print("（未开 --image，到此为止。确认提示词后再跑一次加 --image 出图。）")
        return

    api_url = args.image_url or _load_provider_key()[0]
    api_key = args.api_key or _load_provider_key()[1]
    if not (api_url and api_key):
        print("缺图像端点或 Key：用 --image-url/--api-key，或在设置页配置至少一家带 Key 的供应商。")
        sys.exit(1)
    api_size = API_SIZES.get(f"{width}x{height}", "1024x1536")
    print(f"出图（{args.image_model} · {api_size}）…")
    out = gen_image(api_url, api_key, args.image_model, prompt, api_size,
                    cover_dir / "cover.png")
    print(f"✅ 封面已保存 {out}")
    print(f"提醒：API 档位 {api_size}，发布前请裁到 {width}×{height}。")


if __name__ == "__main__":
    main()
