"""番茄小说「章节正文」抓取（含 PUA 字体解码）。

为什么单独一个模块
------------------
`market_scan` 只关心书目元信息（书名/简介/字数/榜位），扫榜时**不该把正文拖下来** ——
一轮扫几百本，正文能把内存和磁盘撑爆，而且扫榜要的是「选什么题材」，不是「读内容」。

但选完题材之后要读内容。所以正文单独走这条路：给一个 `bookId`，拿前 N 章明文。
两边的 PUA 解码共用 `fanqie_font.decode`，不重复造表。

免费边界（2026-12 实测，很重要）
--------------------------------
番茄未登录状态只开放**前 10 章全文**（每章 2000~2800 字）。
第 11 章起接口照样返回 200，但正文只有开头一两百字（试读片段）。
所以 `is_preview` 标的是「这段不是全文」，不是「抓失败了」。
要全书得登录态，或者换源 —— 那是另一条路，不在本模块职责内。

用法
----
    from src.fanqie_chapter import fetch_free_chapters
    data = await fetch_free_chapters("7077516958534470656", n=10)

命令行：

    python3 -m src.fanqie_chapter 7077516958534470656 10 out.txt
"""
from __future__ import annotations

import asyncio
import re
import sys
import time
from typing import Any

import httpx

from .fanqie_font import decode, has_pua
from .market_scan import TIMEOUT, UA

# 同一本书反复点开是很常见的动作（看完这章回头看那章），命中缓存直接秒开。
# 只存内存不落盘：正文两万字一本，扫榜一次几百本，落盘会把磁盘吃光。
_CACHE: dict[tuple[str, int], tuple[float, dict[str, Any]]] = {}
_CACHE_TTL = 900.0        # 15 分钟，够一次选题会话用
_CACHE_MAX = 24           # 最多留 24 本，约 50 万字

DIRECTORY_URL = "https://fanqienovel.com/api/reader/directory/detail"
READER_URL = "https://fanqienovel.com/reader/{item_id}"

# 未登录可见的完整章节数。超过这个数字拿到的就是试读片段。
FREE_CHAPTERS = 10

# 少于这个字数基本可以判定是试读，不是正文（真章节都在 2000 字以上）
PREVIEW_MAX_CHARS = 400

# 正文容器。番茄换版式时这里会先失效，报「该章抓不到正文」，不会静默出错。
_CONTENT_RE = re.compile(r'<div class="muye-reader-content[^"]*"[^>]*>(.*?)</div>', re.S)
_H1_RE = re.compile(r"<h1[^>]*>(.*?)</h1>", re.S)
_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"[ \t\u3000]+")


def _plain(html: str) -> str:
    """去标签 + 解 PUA + 收拢空白，保留换行段落。"""
    text = _TAG_RE.sub("", html or "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _WS_RE.sub("", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return decode(text).strip()


async def fetch_directory(client: httpx.AsyncClient, book_id: str | int) -> list[str]:
    """拿全书章节 id 列表（含未解锁章节，顺序即章序）。"""
    r = await client.get(DIRECTORY_URL, params={"bookId": str(book_id)})
    if r.status_code != 200:
        raise RuntimeError(f"番茄目录接口不可达（HTTP {r.status_code}）")
    try:
        data = r.json().get("data") or {}
    except ValueError as exc:
        raise RuntimeError("番茄目录接口返回的不是 JSON（可能被拦截）") from exc
    return [str(x) for x in (data.get("allItemIds") or [])]


async def fetch_chapter(client: httpx.AsyncClient, item_id: str) -> dict[str, Any] | None:
    """抓一章。拿不到正文容器就返回 None，让调用方标成失败而不是塞空字符串。"""
    r = await client.get(READER_URL.format(item_id=item_id))
    if r.status_code != 200:
        return None
    m = _CONTENT_RE.search(r.text)
    if not m:
        return None
    content = _plain(m.group(1))
    # 页面上有两个 h1：第一个是书名，第二个才是章名（「第11章 赠药方，许太平得伐髓汤」）
    title = ""
    for raw_h1 in _H1_RE.findall(r.text):
        cand = _plain(raw_h1)
        if cand and "第" in cand:
            title = cand
            break
    chars = len(content)
    return {
        "item_id": str(item_id),
        "title": title,
        "chars": chars,
        "is_preview": chars <= PREVIEW_MAX_CHARS,
        "unresolved": has_pua(content),
        "content": content,
    }


async def fetch_free_chapters(
    book_id: str | int,
    n: int = FREE_CHAPTERS,
    include_content: bool = True,
) -> dict[str, Any]:
    """抓一本书的前 n 章。

    `include_content=False` 时只返回章名/字数/是否试读，正文留空 —— 给「先看目录再决定要不要读」
    的场景用，省带宽也省 AI 上下文。
    """
    book_id = str(book_id)
    n = max(1, min(int(n or FREE_CHAPTERS), FREE_CHAPTERS * 3))

    key = (book_id, n if include_content else -n)
    hit = _CACHE.get(key)
    if hit and (time.time() - hit[0]) < _CACHE_TTL:
        return hit[1]

    async with httpx.AsyncClient(
        timeout=TIMEOUT, follow_redirects=True, headers={"user-agent": UA}
    ) as client:
        items = await fetch_directory(client, book_id)
        if not items:
            return {"book_id": book_id, "total": 0, "chapters": [], "note": "目录为空"}

        # 并发 3 路：串行抓 10 章要 7 秒，并发 3 路 2 秒出头。
        # 上限压到 3 是为了别把番茄打急了被 RST（实测 5 路以上开始偶发断连）。
        sem = asyncio.Semaphore(3)

        async def one(index: int, item_id: str) -> dict[str, Any]:
            async with sem:
                ch = await fetch_chapter(client, item_id)
                await asyncio.sleep(0.2)
            if ch is None:
                return {
                    "index": index, "item_id": item_id, "title": f"第{index}章",
                    "chars": 0, "is_preview": False, "unresolved": False,
                    "content": "", "error": "抓取失败",
                }
            ch["index"] = index
            ch["title"] = ch["title"] or f"第{index}章"
            if not include_content:
                ch.pop("content", None)
            return ch

        chapters = list(await asyncio.gather(
            *(one(i, iid) for i, iid in enumerate(items[:n], 1))))

        full = sum(1 for c in chapters if not c["is_preview"] and c["chars"])
        result = {
            "book_id": book_id,
            "total": len(items),
            "free_chapters": FREE_CHAPTERS,
            "full_chapters": full,
            "chars_total": sum(c["chars"] for c in chapters),
            "chapters": chapters,
        }
        _CACHE[key] = (time.time(), result)
        while len(_CACHE) > _CACHE_MAX:
            _CACHE.pop(min(_CACHE, key=lambda k: _CACHE[k][0]))
        return result


def render_text(data: dict[str, Any]) -> str:
    """把抓取结果拼成一段可直接喂给 AI 的纯文本。"""
    lines = [f"《{data.get('book_id')}》共 {data.get('total', 0)} 章，"
             f"下方 {len(data.get('chapters') or [])} 章，其中完整 {data.get('full_chapters', 0)} 章"]
    for ch in data.get("chapters") or []:
        flag = "（试读片段）" if ch.get("is_preview") else ""
        lines.append(f"\n\n{ch.get('title')}　{ch.get('chars')}字{flag}\n{ch.get('content') or ''}")
    return "".join(lines)


def main() -> None:
    if len(sys.argv) < 2:
        print("用法: python3 -m src.fanqie_chapter <bookId> [章数=10] [输出文件]")
        raise SystemExit(1)
    book_id = sys.argv[1]
    n = int(sys.argv[2]) if len(sys.argv) > 2 else FREE_CHAPTERS
    out = sys.argv[3] if len(sys.argv) > 3 else ""
    data = asyncio.run(fetch_free_chapters(book_id, n=n))
    for ch in data["chapters"]:
        print(f"  第{ch['index']:>2}章  {ch['chars']:>5} 字  "
              f"{'试读' if ch['is_preview'] else '完整'}  {ch['title'][:24]}")
    text = render_text(data)
    if out:
        with open(out, "w", encoding="utf-8") as fh:
            fh.write(text)
        print(f"已写入 {out}（{len(text)} 字符）")
    else:
        print(text[:600])


if __name__ == "__main__":
    main()
