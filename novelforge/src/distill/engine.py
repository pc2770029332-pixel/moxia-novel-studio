"""知识蒸馏引擎：一本书（长文本）→ 结构化知识卡片 + 全书总纲 + 章节细纲 + 文风档案。

流程（七步，每步落一份文档，前一步失败不影响后一步尽量出东西）：
    1. 分块（优先按章，否则滑窗）
    2. 逐块抽取结构化信息（LLM, json_mode）
    3. 滚动合并（去重/整合，low 档走确定性合并，medium/high 走 LLM 合并）
    4. 卡片：世界观设定.md / 人物卡.md / 情节脉络.md
    5. 全书总纲.md —— 把零散卡片压成主干（主要人物/世界观/主线结构/换皮指南）
    6. 章节细纲.md —— 逐章「软骨架 + 表层」两摞，供换皮改写
    7. 文风档案.md —— 先跑量化统计（0 token），再让模型做 12 维分析（必须附原文例句）
另外出两份确定性产物（不调模型）：黄金三章体检.md / 节奏与情绪模块.md
全部产物写入 <数据目录>/蒸馏/<书名>/。

★ 两个「分步」的用意（改之前先读）：
  - 每完成一份文档就 ``_emit("file")``，前端立刻能看到，不必等整本书跑完；
  - 章节细纲按批落盘，跑到一半崩了，已生成的那几十章还在文件里。
"""
from __future__ import annotations

import asyncio
import json
import re
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

from ..llm_client import LLMClient, LLMConfig
# 同 creation/engine.py：常量在 ./prompts.py，运行时统一走 prompt_store
# （用户在提示词页改过的内容在那儿，改完即时生效）。
from .. import prompt_store as prompts
from . import dedupe, style_stats
from ..storage import write_text

_CHAPTER_RE = re.compile(
    r"(?m)^[ \t]*(?:#{1,3}[ \t]*)?(?:第\s*[一二三四五六七八九十百千0-9]+\s*[章卷部篇集回]|"
    r"Chapter\s*\d+|CHAPTER\s*\d+)"
)
# ★ 末尾原来有个 `\b`，2026-12-09 删掉（踩过，代价很大）：
#   `\b` 是「\w 与 \W 之间」的边界，而中文在 Python 正则里也算 \w。
#   「第1章氦闪」里「章」和「氦」两个 \w 相邻 → 没有边界 → **匹配失败**。
#   实测《灾变时代：我能点亮科技树》（233 万字、722 章）：
#       书里 722 个「第N章」行 → 现正则只认出 51 个（只有标题以引号/空格开头的那批）。
#   剩下 671 章全部粘成一块，最大的块 69 万字，模型抽不动，
#   表现是「跑了十几分钟进度还是 0 块」，用户以为卡死。
#   去掉 \b 后 722 个全认出。`^` 已锚行首，误匹配风险很低。
# 另外：`第\d+章` 那个分支是多余的（[0-9] 已覆盖），一并去掉。

# 网文 txt 常见的第二种章节格式：「1.标题」「12、标题」（数字 + 点/顿号 + 短标题）。
# 2026-12-06 加：拿《我加载了恋爱游戏》实测，358 章全是这个格式，
# 上面那条正则一个都没命中，于是整本走 6000 字滑窗（328 块）——
# 章节边界全丢，人物/情节被从中间切断，「黄金三章体检」也拿不到真正的第 1~3 章。
_CHAPTER_RE_NUM = re.compile(r"(?m)^[ \t]*(\d{1,4})[\.、][ \t]*([^\r\n]{1,40})[ \t]*\r?$")


def _numbered_chapter_matches(text: str) -> list[re.Match]:
    """「1.标题」式的编号章节。

    只在**编号基本连续递增**时才认 —— 正文里随手写的「3.」不能被当成章节。
    判定：至少 5 个候选、第一个编号 ≤5、八成以上是递增的。
    """
    cand = list(_CHAPTER_RE_NUM.finditer(text))
    if len(cand) < 5:
        return []
    nums = [int(m.group(1)) for m in cand]
    if nums[0] > 5:
        return []
    rising = sum(1 for a, b in zip(nums, nums[1:]) if b > a)
    if rising < len(nums) * 0.8:
        return []
    return cand
_WORD_RE = re.compile(r"[一-鿿A-Za-z0-9]+")


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


# 抽取阶段的并发上限：块与块之间无依赖，串行跑 300 章就是 300 次顺序等待
EXTRACT_CONCURRENCY = 6

# 实体去重的三个旋钮（2026-12-10 加）。改之前先看 src/distill/dedupe.py 顶部注释。
#   PLAN_CANDIDATES 每条新增最多带几个候选——给多了模型容易乱点，给少了会漏
#   PLAN_FLOOR      候选的相似度门槛——宁宽勿严，判定交给模型
#   PLAN_MAX_ITEMS  单次请求最多带几条新增——把**输入**也封顶（旧版输入无上限，
#                   一批 12 章能抽出一百多条世界观，累积到几十万字）
PLAN_MAX_ITEMS = 12
PLAN_CANDIDATES = 5
PLAN_FLOOR = 0.45
MERGE_RETRY_DELAYS = (0, 2, 6)
MERGE_MAX_TOKENS = 8192
MERGE_SINGLE_TOKENS = 32768
MERGE_MAX_CHARS = 14000


def _loads_loose(raw: str) -> Any:
    """容错解析模型 JSON：去代码围栏 → 整段 parse → 大括号截取 parse。"""
    text = (raw or "").strip()
    if not text:
        raise ValueError("模型返回为空")
    try:
        return json.loads(text)
    except Exception:
        pass
    fenced = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
    if fenced:
        try:
            return json.loads(fenced.group(1).strip())
        except Exception:
            pass
    start, end = text.find("{"), text.rfind("}")
    if start >= 0 and end > start:
        try:
            return json.loads(text[start:end + 1])
        except Exception:
            pass
    raise ValueError("模型输出不是合法 JSON")


_MAX_CHUNK_CHARS = 15000


def _split_oversized(marker: str, body: str) -> list[tuple[str, str]]:
    """单块超过上限就再切成几块。

    ★ 为什么需要（2026-12-09 加）：章节正则一旦漏识别（格式不认识、`\\b` 那种坑），
    几十万字会粘成一块 —— 实测出现过 69 万字一块。这种块模型抽不动，
    表现不是报错，而是**十几分钟进度一直是 0**，用户只会以为卡死了。
    有这一层兜底，就算正则再漏，块也不会大过 1.5 万字。

    1.5 万字 ≈ 1.5 万 token 输入，加上输出留足余量，主流 32K 模型吃得下。
    """
    if len(body) <= _MAX_CHUNK_CHARS:
        return [(marker, body)]
    size, overlap = 6000, 500
    step = size - overlap
    out: list[tuple[str, str]] = []
    for i in range(0, len(body), step):
        seg = body[i: i + size].strip()
        if seg:
            out.append((f"{marker}·{i // step + 1}", seg))
        if i + size >= len(body):
            break
    return out


def _split_chapters(text: str) -> list[tuple[str, str]]:
    """返回 [(marker, content), ...]。优先按章切，否则滑窗。"""
    matches = list(_CHAPTER_RE.finditer(text))
    if len(matches) < 2:
        matches = _numbered_chapter_matches(text)
    if len(matches) >= 2:
        out: list[tuple[str, str]] = []
        for i, m in enumerate(matches):
            start = m.start()
            end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
            marker = text[m.start(): m.start() + 24].strip().splitlines()[0][:24]
            body = text[start:end].strip()
            if body:
                out.extend(_split_oversized(marker, body))   # 超大章再切，别让一块上几十万字
        return out
    # 滑窗：6000 字一块，500 字重叠。
    # 注意 step 必须是 size - overlap —— 旧版写成 step == size，overlap 声明后
    # 从未使用，实际零重叠，跨块的人物/伏笔线索会被从中间切断。
    size, overlap = 6000, 500
    step = size - overlap
    chunks: list[tuple[str, str]] = []
    for i in range(0, max(1, len(text)), step):
        seg = text[i: i + size].strip()
        if seg:
            chunks.append((f"片段{i // step + 1}", seg))
        if i + size >= len(text):
            break
    return chunks


def _dedupe_str(items: list[str]) -> list[str]:
    seen, out = set(), []
    for it in items:
        k = it.strip()
        if not k or k in seen:
            continue
        seen.add(k)
        out.append(it)
    return out


@dataclass
class DistillState:
    characters: dict[str, dict[str, Any]] = field(default_factory=dict)
    events: list[dict[str, Any]] = field(default_factory=list)
    world: list[str] = field(default_factory=list)
    themes: list[str] = field(default_factory=list)
    # 章节细纲与文风档案不参与「逐块合并」——它们各自有独立的生成阶段，
    # 放在同一个 state 里只是为了最后一起写进 distillation.json（方便后续创作端读取）。
    chapter_outlines: list[dict[str, Any]] = field(default_factory=list)
    style_profile: dict[str, Any] = field(default_factory=dict)

    def merge_extract(self, ex: dict[str, Any]) -> None:
        """确定性合并单块抽取结果（low 档与 LLM 合并失败时的兜底）。"""
        for c in ex.get("characters", []) or []:
            name = (c.get("name") or "").strip()
            if not name:
                continue
            cur = self.characters.setdefault(name, {"name": name, "role": "", "traits": [], "events": [], "arc": [], "relationships": []})
            if not cur["role"] and c.get("role"):
                cur["role"] = c["role"]
            cur["traits"] = _dedupe_str(cur["traits"] + (c.get("traits") or []))
            cur["events"] = _dedupe_str(cur["events"] + (c.get("events") or []))
        for e in ex.get("events", []) or []:
            if isinstance(e, dict) and (e.get("summary") or "").strip():
                self.events.append(e)
        self.world = _dedupe_str(self.world + (ex.get("world") or []))
        self.themes = _dedupe_str(self.themes + (ex.get("themes") or []))

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "DistillState":
        return cls(
            characters={k: v for k, v in (d.get("characters") or {}).items()},
            events=list(d.get("events") or []),
            world=list(d.get("world") or []),
            themes=list(d.get("themes") or []),
            # 老版本的 distillation.json 没有这两个键，必须给默认值，
            # 否则「LLM 合并」那一步会拿空 list 覆盖掉已经生成的细纲。
            chapter_outlines=list(d.get("chapter_outlines") or []),
            style_profile=dict(d.get("style_profile") or {}),
        )


class DistillJob:
    def __init__(self, job_id: str, title: str, text: str, depth: str,
                 settings: dict[str, dict[str, Any]], output_dir: Path,
                 event_queue: asyncio.Queue | None = None, on_event: Callable | None = None,
                 outline_grain: int = 1) -> None:
        self.id = job_id
        self.title = title
        self.text = text
        self.depth = depth if depth in ("low", "medium", "high") else "medium"
        # 细纲粒度：1 = 每章一条，3 = 三章合一条，0 = 不生成。
        # 只接受这三个值，别的值一律按 1 处理（前端传错字符串不该让整本书白跑）。
        self.outline_grain = outline_grain if outline_grain in (0, 1, 3) else 1
        self.settings = settings
        self.output_dir = Path(output_dir)
        self.event_queue = event_queue
        self.on_event = on_event
        self.llm = LLMClient()
        self.status = "pending"
        self.error_message = ""
        self.created_at = _now()
        self.finished_at = ""
        self.total_chunks = 0
        self.processed_chunks = 0
        self.current_phase = "待启动"
        self.files: list[dict[str, Any]] = []
        self.state = DistillState()
        self._sem = asyncio.Semaphore(EXTRACT_CONCURRENCY)
        self._split_cache: list[tuple[str, str]] = []   # R3：分块缓存（黄金三章/节奏模块复用）
        self._prepare_dirs()
        self._save_meta()

    # ---------- 配置与 IO ----------
    def _cfg(self) -> LLMConfig:
        return LLMConfig.from_dict(self.settings.get("distiller") or self.settings.get("default"))

    def _prepare_dirs(self) -> None:
        self.output_dir.mkdir(parents=True, exist_ok=True)

    def _write(self, name: str, content: str) -> dict[str, Any]:
        path = self.output_dir / name
        write_text(path, content)
        info = {"name": name, "rel": name, "size": path.stat().st_size}
        # 同名文件重写（章节细纲分批落盘会重复写）时更新而不是重复追加
        for i, f in enumerate(self.files):
            if f["name"] == name:
                self.files[i] = info
                break
        else:
            self.files.append(info)
        return info

    async def _write_and_notify(self, name: str, content: str) -> dict[str, Any]:
        """写文件 + 立刻通知前端刷新产物区。

        为什么单独包一层：跑一本 300 章的书要十几分钟，如果只在 done 时刷新，
        用户全程只看到一条进度条，不知道已经出了什么。每份文档落地就推一次，
        他能边跑边看，发现不对可以立刻取消，省掉后面十几分钟的钱。
        """
        info = self._write(name, content)
        self._save_meta()
        await self._emit("file", {**info, "message": f"已产出 {name}"})
        return info

    def _save_meta(self) -> None:
        # 字段要和 _rebuild_distill_job 读取的保持一致，否则历史列表里
        # 出错原因 / 完成时间 / 进度永远为空。
        meta = {
            "id": self.id, "title": self.title, "depth": self.depth,
            "outline_grain": self.outline_grain,
            "created_at": self.created_at, "finished_at": self.finished_at,
            "status": self.status, "error_message": self.error_message,
            "total_chunks": self.total_chunks, "processed_chunks": self.processed_chunks,
            "current_phase": self.current_phase, "files": self.files,
        }
        write_text(self.output_dir / "meta.json", json.dumps(meta, ensure_ascii=False, indent=2))

    async def _emit(self, event: str, data: dict[str, Any]) -> None:
        if event == "progress":
            self.current_phase = data.get("phase") or self.current_phase
            self._save_meta()
            data = {**self.to_dict(), **data}
        payload = {"event": event, "data": data, "job_id": self.id, "ts": _now()}
        if self.event_queue is not None:
            try:
                self.event_queue.put_nowait(payload)
            except asyncio.QueueFull:
                try:
                    self.event_queue.get_nowait()
                    self.event_queue.put_nowait(payload)
                except Exception:
                    pass
        if self.on_event:
            try:
                await self.on_event(payload)
            except Exception:
                pass

    def release_text(self) -> None:
        """释放常驻内存的整本书正文。

        原文已落在 source.md，跑完就没必要再占着几 MB（旧实现 _distill_jobs
        永不淘汰，多跑几本书内存只涨不降）。
        """
        self.text = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id, "title": self.title, "depth": self.depth, "status": self.status,
            "outline_grain": self.outline_grain,
            "error_message": self.error_message, "created_at": self.created_at, "finished_at": self.finished_at,
            "total_chunks": self.total_chunks, "processed_chunks": self.processed_chunks,
            "current_phase": self.current_phase, "files": self.files,
            "output_dir": str(self.output_dir),
            "stats": {"characters": len(self.state.characters), "events": len(self.state.events),
                      "world": len(self.state.world), "themes": len(self.state.themes),
                      "chapter_outlines": len(self.state.chapter_outlines),
                      "style": 1 if self.state.style_profile else 0},
        }

    # ---------- 抽取 ----------
    async def _extract_chunk(self, marker: str, chunk: str) -> dict[str, Any]:
        messages = [
            {"role": "system", "content": prompts.system("extract", "distill")},
            {"role": "user", "content": prompts.user("extract", "distill",
                                                    title=self.title, depth=self.depth,
                                                    marker=marker, chunk=chunk)},
        ]
        async with self._sem:
            # 不少第三方代理不支持 response_format=json_object：一旦不支持，
            # 旧版只发一条 warn 就返回 {}，整块内容被静默丢弃。这里降级为
            # 不带 json_mode 再试一次，并配合容错解析。
            last_err: Exception | None = None
            for use_json in (True, False):
                try:
                    raw = await self.llm.chat(self._cfg(), messages, json_mode=use_json, role="distiller")
                    data = _loads_loose(raw)
                    if isinstance(data, dict) and data:
                        return data
                    last_err = ValueError("模型返回内容为空或不是对象")
                except Exception as exc:
                    last_err = exc
            await self._emit("warn", {"message": f"{marker} 抽取失败，已跳过该块：{last_err}"})
            return {}

    async def _llm_merge(self, batch: list[dict[str, Any]]) -> None:
        """先做确定性合并保底，再做「候选去重」——只让模型判断，不让它誊写。

        ★ 2026-12-10 重写（旧版是这次事故的根源，别改回去）：
          旧版把「当前累计的全部状态」塞进提示词，要求模型输出「合并后的
          **完整**状态 JSON」。跑到 200 章时输入约 60 万字，还要求它把 60 万字
          原样吐回来——任何模型的单次输出上限都只有 8k~32k token，于是每次
          合并都失败（中转站等不到结果回 502，或输出截断后过不了完整度检查），
          状态退化成纯追加：同一个人好几种写法，世界观条目从不合并。
          现在的输出只有「编号 → 编号」几十行，规模恒定。详见 src/distill/dedupe.py。
        """
        before_chars = list(self.state.characters)
        before_world = list(self.state.world)
        before_themes = list(self.state.themes)

        for ex in batch:
            self.state.merge_extract(ex)

        seen = set(before_chars)
        new_chars = [k for k in self.state.characters if k not in seen]
        seen_w = set(before_world)
        new_world = [w for w in self.state.world if w not in seen_w]
        seen_t = set(before_themes)
        new_themes = [t for t in self.state.themes if t not in seen_t]

        # 三类分开调用：一类失败不连累另外两类（人物最重要，通常也最先跑）
        errors: list[str] = []
        for kind, new_items, pool, label in (
            ("characters", new_chars, before_chars, "人物"),
            ("world", new_world, before_world, "世界观"),
            ("themes", new_themes, before_themes, "主题"),
        ):
            if not new_items:
                continue
            try:
                await self._dedupe_category(kind, new_items, pool)
            except Exception as exc:
                errors.append(f"{label}：{exc}")
        if errors:
            await self._emit("warn", {"message":
                "部分素材未完成语义去重（" + "；".join(errors) + "），原条目已保留，可能仍有重复。"})

    async def _dedupe_category(self, kind: str, new_items: list[str], pool: list[str]) -> None:
        # Include earlier entries of this batch. Snapshot their order so all
        # references point backwards, which makes merge chains acyclic.
        failures: list[str] = []
        for start in range(0, len(new_items), PLAN_MAX_ITEMS):
            chunk = new_items[start:start + PLAN_MAX_ITEMS]
            current = self.state.characters if kind == "characters" else getattr(self.state, kind)
            earlier = list(dict.fromkeys(pool + new_items[:start]))
            earlier = [item for item in earlier if item in current]
            try:
                await self._dedupe_group(kind, chunk, earlier)
            except Exception as exc:
                failures.append(str(exc))
        if failures:
            raise ValueError(f"{len(failures)} 组未完成去重，原条目已保留：{failures[0]}")

    async def _dedupe_group(self, kind: str, chunk: list[str], pool: list[str], *, expanded: bool = False) -> None:
        index = dedupe.CandidateIndex(pool)
        item_lines: list[str] = []
        cand_lines: list[str] = []
        keymap: dict[str, str] = {}
        allowed: dict[int, set[str]] = {}
        for i, item in enumerate(chunk):
            hint = self._entry_hint(kind, item)
            item_lines.append(f"{i}. {item}" + (f"（{hint}）" if hint else ""))
            picks = index.pick(item, k=PLAN_CANDIDATES, floor=PLAN_FLOOR,
                               near_names=kind == "characters")
            allowed[i] = set()
            cand_lines.append(f"[新增 {i}] {item}")
            for pick in picks:
                key = f"c{len(keymap)}"
                keymap[key] = pick.text
                allowed[i].add(key)
                hint = self._entry_hint(kind, pick.text)
                cand_lines.append(f"  {key}. {pick.text}" + (f"（{hint}）" if hint else ""))
            if not picks:
                cand_lines.append("  （无相似候选，直接填 null）")
            index.add(item)
        if not keymap:
            return
        messages = [
            {"role": "system", "content": prompts.system("merge", "distill")},
            {"role": "user", "content": prompts.user("merge", "distill",
                n_items=len(chunk), items="\n".join(item_lines),
                candidates="\n".join(cand_lines))},
        ]
        if sum(len(m['content']) for m in messages) > MERGE_MAX_CHARS:
            if len(chunk) == 1:
                raise ValueError("单条素材过长，已保留原文供人工核对")
            await self._split_dedupe_group(kind, chunk, pool)
            return
        cfg = self._cfg()
        # Reasoning tokens share the output budget on the configured model.
        # A single stubborn decision gets a larger bounded budget once.
        tokens = MERGE_SINGLE_TOKENS if expanded else MERGE_MAX_TOKENS
        for endpoint in (cfg, cfg.fallback):
            if endpoint is not None:
                endpoint.max_tokens = tokens
                endpoint.retries = 0
        for attempt, delay in enumerate(MERGE_RETRY_DELAYS):
            if delay:
                await asyncio.sleep(delay)
            try:
                pieces = []
                async for delta in self.llm.chat_stream(cfg, messages, json_mode=True, role="distiller"):
                    pieces.append(delta)
                data = _loads_loose("".join(pieces))
                rows = data.get("matches") if isinstance(data, dict) else None
                self._apply_matches(kind, chunk, keymap, rows, allowed=allowed)
                return
            except Exception as exc:
                size_or_format = isinstance(exc, ValueError) or any(word in str(exc).lower()
                    for word in ("token", "length", "上限", "没有返回正文", "未返回任何正文"))
                if size_or_format:
                    if len(chunk) > 1:
                        await self._split_dedupe_group(kind, chunk, pool)
                        return
                    if not expanded:
                        await self._dedupe_group(kind, chunk, pool, expanded=True)
                        return
                    raise
                if attempt == len(MERGE_RETRY_DELAYS) - 1:
                    raise
                await self._emit("warn", {"message":
                    f"去重连接失败，稍后重试（{attempt + 1}）：{exc}"})

    async def _split_dedupe_group(self, kind: str, chunk: list[str], pool: list[str]) -> None:
        middle = len(chunk) // 2
        await self._emit("progress", {"phase": "合并整合",
            "message": f"去重请求过长或输出不完整，已将 {len(chunk)} 条拆成两组继续"})
        errors = []
        for group in (chunk[:middle], chunk[middle:]):
            current = self.state.characters if kind == "characters" else getattr(self.state, kind)
            try:
                await self._dedupe_group(kind, group, [p for p in pool if p in current])
            except Exception as exc:
                errors.append(str(exc))
            current = self.state.characters if kind == "characters" else getattr(self.state, kind)
            pool = list(dict.fromkeys(pool + [item for item in group if item in current]))
        if errors:
            raise ValueError("；".join(errors))

    def _apply_matches(self, kind: str, chunk: list[str], keymap: dict[str, str],
                       rows: list[Any], *, allowed: dict[int, set[str]]) -> None:
        # Validate the whole response before mutating any cards. An ID from
        # another item's candidate list must never delete an unrelated person.
        if not isinstance(rows, list) or len(rows) != len(chunk):
            raise ValueError("去重结果不完整，需为每条素材返回一个判断")
        decisions: dict[int, str | None] = {}
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("去重结果条目格式有误")
            no, key = row.get("id"), row.get("candidate")
            if type(no) is not int or no not in allowed or no in decisions:
                raise ValueError("去重结果编号重复或越界")
            if "candidate" not in row or (key is not None and
                    (not isinstance(key, str) or key not in allowed[no])):
                raise ValueError("去重结果使用了不属于本条素材的候选")
            decisions[no] = key
        redirects: dict[str, str] = {}
        for no in sorted(decisions):
            key = decisions[no]
            if key is None:
                continue
            src, dst = chunk[no], keymap[key]
            while dst in redirects:
                dst = redirects[dst]
            if src == dst:
                continue
            if kind == "characters":
                if dedupe.merge_character(self.state.characters, keep=dst, drop=src):
                    redirects[src] = dst
            else:
                current = getattr(self.state, kind)
                if src not in current or dst not in current:
                    continue
                merged = dedupe.merge_text_list(current, keep=dst, drop=src)
                survivor = dst if dst in merged else src
                redirects[src if survivor == dst else dst] = survivor
                setattr(self.state, kind, merged)

    def _entry_hint(self, kind: str, item: str) -> str:
        """给模型看的补充信息。人物要带上身份/特征，否则「李云」和「李云飞」
        只看名字判断不了；世界观/主题是一整句话，本身已经够。"""
        if kind != "characters":
            return ""
        c = self.state.characters.get(item) or {}
        parts: list[str] = []
        role = str(c.get("role") or "").strip()[:100]
        if role:
            parts.append(f"身份：{role}")
        traits = "、".join(str(t) for t in (c.get("traits") or [])[:3])[:200]
        if traits:
            parts.append(f"特征：{traits}")
        events = "；".join(str(e) for e in (c.get("events") or [])[:2])[:180]
        if events:
            parts.append(f"言行：{events}")
        return "｜".join(parts)

    # ---------- 终稿 ----------
    def _render_world(self) -> str:
        lines = [f"# 《{self.title}》· 世界观设定", "", f"> 蒸馏深度：{self.depth} ｜ 线索 {len(self.state.world)} 条、主题 {len(self.state.themes)} 条", ""]
        if self.state.world:
            lines.append("## 世界观 / 设定 / 规则线索")
            for w in self.state.world:
                lines.append(f"- {w}")
        if self.state.themes:
            lines.append("")
            lines.append("## 主题 / 基调 / 意象")
            for t in self.state.themes:
                lines.append(f"- {t}")
        return "\n".join(lines) + "\n"

    def _render_chars(self) -> str:
        lines = [f"# 《{self.title}》· 人物卡", "", f"> 共 {len(self.state.characters)} 位人物", "",
                  "| 人物 | 身份/定位 | 性格特征 | 本作关键言行 |", "|---|---|---|---|"]
        for c in self.state.characters.values():
            traits = "、".join(c.get("traits", [])[:6]) or "—"
            evs = "；".join(c.get("events", [])[:4]) or "—"
            lines.append(f"| {c.get('name','')} | {c.get('role','') or '—'} | {traits} | {evs} |")
        lines.append("")
        lines.append("## 人物详表")
        for c in self.state.characters.values():
            lines.append(f"### {c.get('name','')}（{c.get('role','') or '—'}）")
            if c.get("traits"):
                lines.append("- 特征：" + "、".join(c["traits"]))
            if c.get("events"):
                lines.append("- 关键言行：")
                for e in c["events"]:
                    lines.append(f"  - {e}")
            lines.append("")
        return "\n".join(lines) + "\n"

    def _render_plot(self) -> str:
        lines = [f"# 《{self.title}》· 情节脉络", "", f"> 共 {len(self.state.events)} 个情节节点", "", "## 按原文顺序的情节线"]
        for i, e in enumerate(self.state.events, 1):
            marker = e.get("marker", "")
            who = "、".join(e.get("characters", []) or [])
            sig = e.get("significance", "")
            head = f"**{marker}**" if marker else f"**节点{i}**"
            line = f"{i}. {head} {e.get('summary','')}"
            if who:
                line += f"（涉及：{who}）"
            if sig:
                line += f" — {sig}"
            lines.append(line)
        return "\n".join(lines) + "\n"

    async def _render_overview(self) -> str:
        stats = self.to_dict()["stats"]
        preview = "\n".join(f"- {e.get('summary','')}" for e in self.state.events[:8])
        file_list = [
            "- `全书总纲.md` —— 主要人物 / 世界观 / 主线结构 / 换皮指南（先看这份）",
            "- `章节细纲.md` —— 逐章软骨架 + 表层，换皮改写照着换",
            "- `文风档案.md` —— 12 维写法分析 + 量化数字 + 给主笔的硬约束",
            "- `黄金三章体检.md` / `节奏与情绪模块.md` —— 确定性指标，不花模型钱",
            "- `人物卡.md` / `世界观设定.md` / `情节脉络.md` —— 全量清单，查细节用",
        ]
        if self.depth == "low":
            return (
                f"# 《{self.title}》· 蒸馏总览\n\n"
                f"- 蒸馏深度：{self.depth}\n"
                f"- 人物 {stats['characters']} 位、情节节点 {stats['events']} 个、"
                f"世界观线索 {stats['world']} 条、章节细纲 {stats['chapter_outlines']} 条\n"
                f"- 分块数：{self.total_chunks}\n\n"
                f"本次产出：\n" + "\n".join(file_list) + "\n"
            )
        messages = [
            {"role": "system", "content": prompts.system("overview", "distill")},
            {"role": "user", "content": prompts.user("overview", "distill",
                title=self.title, depth=self.depth, n_chars=stats["characters"],
                n_events=stats["events"], n_world=stats["world"], n_themes=stats["themes"],
                preview=preview or "（无）",
            )},
        ]
        try:
            body = await self.llm.chat(self._cfg(), messages, role="distiller")
        except Exception:
            body = f"本书已蒸馏出 {stats['characters']} 位人物、{stats['events']} 个情节节点，可直接复用下方卡片。"
        return (f"# 《{self.title}》· 蒸馏总览\n\n{body.strip()}\n\n"
                f"## 本次产出\n\n" + "\n".join(file_list) + "\n")

    # ---------- R3 新增：黄金三章体检 / 节奏情绪模块 / 文风切片 ----------
    def _chapter_texts(self) -> list[tuple[str, str]]:
        """(marker, 正文) 列表——run() 里已经分好块，直接复用。"""
        return self._split_cache or []

    def golden3_check(self) -> dict[str, Any]:
        """对被蒸馏的书跑黄金三章体检（复用 creation 侧 tools/golden3.py 的口径）。

        蒸馏产物通常用来「拆别人的书」：知道那本书前三章怎么立人设、
        怎么埋钩子，比读十篇写作教程有用。这里算确定性指标，不调模型。
        """
        import sys as _sys
        tools_dir = Path(__file__).resolve().parent.parent.parent / "tools"
        if str(tools_dir) not in _sys.path:
            _sys.path.insert(0, str(tools_dir))
        try:
            from golden3 import check_chapter, check_progress  # type: ignore
        except Exception:
            return {"ok": False, "error": "tools/golden3.py 不可用"}
        chunks = self._split_cache or []
        if len(chunks) < 3:
            return {"ok": False, "error": f"正文只分出 {len(chunks)} 块，不足三章"}
        rows = []
        for i in (0, 1, 2):
            marker, body = chunks[i]
            rows.append(check_chapter(i + 1, f"## {marker}\n\n{body}", min_words=1200))
        return {"ok": True, "chapters": rows, "progress_notes": check_progress(
            {i + 1: f"## {m}\n\n{b}" for i, (m, b) in enumerate(chunks[:3])})}

    def _render_golden3(self, report: dict[str, Any]) -> str:
        lines = [f"# 《{self.title}》· 黄金三章体检", "",
                 "> 确定性指标（章长 / 开局留存窗口 / 章末钩子形状 / 对话占比），口径同 tools/golden3.py。", ""]
        if not report.get("ok"):
            lines.append(f"体检未执行：{report.get('error')}")
            return "\n".join(lines) + "\n"
        for r in report["chapters"]:
            lines.append(f"## 第 {r['chapter']} 章（{r['chars']} 字 · 章末形状：{r['hook_shape']}）")
            for e in r.get("evidence", []):
                lines.append(f"- ✓ {e}")
            for i in r.get("issues", []):
                lines.append(f"- ⚠ {i}")
            lines.append("")
        if report.get("progress_notes"):
            lines.append("## 推进检查")
            lines += [f"- ⚠ {n}" for n in report["progress_notes"]]
            lines.append("")
        return "\n".join(lines) + "\n"

    def _render_pacing(self) -> str:
        """节奏与情绪模块（story-long-analyze Stage3 的确定性简化版）。

        不调模型：按章统计字数走势与钩子形状轮换，标出「连续同形」段。
        """
        chunks = self._split_cache or []
        if not chunks:
            return ""
        import sys as _sys
        tools_dir = Path(__file__).resolve().parent.parent.parent / "tools"
        if str(tools_dir) not in _sys.path:
            _sys.path.insert(0, str(tools_dir))
        from src.skill_router import classify_tail  # noqa: E402
        rows = []
        for i, (marker, body) in enumerate(chunks, 1):
            n = len(_WORD_RE.findall(body))
            shape = classify_tail(body)
            rows.append((i, marker, n, shape["kind"], shape["shape"]))
        lines = [f"# 《{self.title}》· 节奏与情绪模块", "",
                 f"> {len(rows)} 章，字数为原文统计（含标点）；形状为章末钩子判定。", "",
                 "| # | 章 | 字数 | 章末 |", "|---|---|---:|---|"]
        for i, marker, n, kind, shape in rows:
            tail = f"{shape}（软）" if kind == "soft" else shape
            lines.append(f"| {i} | {marker[:24]} | {n} | {tail} |")
        # 连续同形段
        runs: list[tuple[int, int, str]] = []
        prev, run = "", 0
        for i, _, _, kind, shape in rows:
            s = shape if kind == "hard" else ""
            if s and s == prev:
                run += 1
            else:
                if run >= 3:
                    runs.append((i - run, i - 1, prev))
                prev, run = s, 1
        if run >= 3:
            runs.append((len(rows) - run + 1, len(rows), prev))
        if runs:
            lines += ["", "## 连续同形收尾（≥3 章，值得警惕）"]
            lines += [f"- 第 {a}–{b} 章连续「{s}」" for a, b, s in runs]
        # 软钩密度
        soft = sum(1 for _, _, _, kind, _ in rows if kind == "soft")
        if rows:
            lines += ["", f"软钩占比：{soft}/{len(rows)} 章" + ("（偏低留存风险）" if soft / len(rows) > 0.3 else "")]
        return "\n".join(lines) + "\n"

    async def _finalize_category(self, category: str, content: str) -> str:
        if self.depth != "high":
            return content
        messages = [
            {"role": "system", "content": prompts.system("finalize", "distill")},
            {"role": "user", "content": prompts.user("finalize", "distill",
                                                    category=category, title=self.title,
                                                    content=content)},
        ]
        try:
            out = await self.llm.chat(self._cfg(), messages, role="distiller")
            return out.strip() + "\n"
        except Exception:
            return content

    # ---------- 单次调用的统一重试 ----------
    async def _chat_retry(self, messages: list[dict[str, str]], *,
                          json_mode: bool = False, tries: int = 3) -> str:
        """带退避的单次 LLM 调用。

        实测第三方网关会毫无征兆地回 502（"Upstream service temporarily unavailable"），
        隔几秒重发就正常。总纲、文风这类「只调一次」的环节一旦撞上就直接缺一份产物，
        而且整本书仍然显示「完成」——用户以为齐了，其实少了一份。
        """
        last: Exception | None = None
        for i in range(tries):
            try:
                return await self.llm.chat(self._cfg(), messages, json_mode=json_mode, role="distiller")
            except Exception as exc:
                last = exc
                if i < tries - 1:
                    await asyncio.sleep(2 + i * 4)   # 2s → 6s
        raise last or RuntimeError("调用失败")

    # ---------- 第二阶段：全书总纲 ----------
    def _digest_inputs(self) -> tuple[str, str, str]:
        """把 state 压成「够模型看、又不爆上下文」的三段文本。

        人物卡和情节脉络是给**人**看的全量清单，几百上千条。直接塞进总纲提示词
        有两个问题：一是可能超出上下文，二是模型会被边角料带偏，写出一份「什么都有
        但什么都没说清」的总纲。所以这里按「戏份」排序后截断。

        ★ 情节段必须按章抽样（2026-12-10 修，代价是两份产物）：
          原来取前 500 个节点、每条还带「涉及人物 + 对主线的意义」，实测一本 100 章的书
          情节段就有 4.2 万字，三段合计 **5.9 万字（约 3.9 万 token）**。
          结果是总纲的两次调用**全部超时/超限失败**，`_run_digest` 只是发个 warn 就跳过，
          任务照样标「完成」——用户拿到九份产物，唯独缺了最值钱的总纲（换皮指南在里面）。
          改成同一章最多留 2 条、significance 截到 40 字，输入降到 2 万字出头。
        """
        # 人物按「关键言行条数 + 特征条数」排，戏份重的在前
        chars = sorted(
            self.state.characters.values(),
            key=lambda c: (len(c.get("events") or []) + len(c.get("traits") or [])),
            reverse=True,
        )[:50]
        char_lines = []
        for c in chars:
            traits = "、".join((c.get("traits") or [])[:5]) or "—"
            evs = "；".join((c.get("events") or [])[:4]) or "—"
            char_lines.append(f"- {c.get('name','')}（{c.get('role','') or '身份未明'}）"
                              f"｜特征：{traits}｜关键言行：{evs}")
        world_lines = [f"- {w}" for w in self.state.world[:150]] or ["（无）"]

        # 情节：同一章最多 2 条，只留摘要 + 一句意义
        per_marker: dict[str, int] = {}
        ev_lines: list[str] = []
        for e in self.state.events:
            marker = e.get("marker") or ""
            if per_marker.get(marker, 0) >= 2:
                continue
            per_marker[marker] = per_marker.get(marker, 0) + 1
            sig = (e.get("significance") or "").strip()[:40]
            ev_lines.append(f"- [{marker}] {e.get('summary','')}" + (f" → {sig}" if sig else ""))
            if len(ev_lines) >= 240:
                break
        return ("\n".join(char_lines) or "（无）",
                "\n".join(world_lines),
                "\n".join(ev_lines) or "（无）")

    # 总纲被拆成两段调用的原因（实测踩过）：
    # 原来一个提示词要 7 节（内核/人物/世界观/主线/冲突/情绪/换皮），模型写到
    # 「三、世界观」就停了 —— 输出 9487 字节，四~七节全丢。而「换皮指南」恰恰
    # 是后面改编环节唯一能用的那节。宁可多调一次，也不能少半份产物。
    DIGEST_CAST_SECTIONS = ("故事内核", "主要人物")
    DIGEST_WORLD_SECTIONS = ("世界观", "主线结构", "核心冲突", "情绪供给清单", "换皮指南")

    @staticmethod
    def _missing_sections(body: str, wanted: tuple[str, ...]) -> list[str]:
        """按小节标题核对，返回缺的那几节。

        只认 `## …节名…` 这种二级标题，且节名允许带序号前缀（一、二、…）。
        模型偶尔把 `## 三、世界观` 写成 `## 三. 世界观` 或 `### 世界观`，
        所以这里按「二级或三级标题里出现该节名」放宽匹配，避免误报缺失
        又白跑一次调用。
        """
        heads = re.findall(r"^#{2,3}\s*(.+)$", body or "", flags=re.MULTILINE)
        return [s for s in wanted if not any(s in h for h in heads)]

    async def _run_digest(self) -> None:
        chars_md, world_md, events_md = self._digest_inputs()
        base = dict(
            title=self.title,
            n_chars=len(self.state.characters),
            n_events=len(self.state.events),
            n_world=len(self.state.world),
            characters=chars_md, world=world_md, events=events_md,
        )

        parts: list[str] = []
        for step, sections in (("digest_cast", self.DIGEST_CAST_SECTIONS),
                               ("digest_world", self.DIGEST_WORLD_SECTIONS)):
            try:
                body = await self._chat_retry([
                    {"role": "system", "content": prompts.system(step, "distill")},
                    {"role": "user", "content": prompts.user(step, "distill", **base)},
                ])
                body = (body or "").strip()
                if not body:
                    raise ValueError("模型返回为空")
                missing = self._missing_sections(body, sections)
                if missing:
                    # 只补一次。再缺就是提示词或模型的问题，硬追下去只会一直烧钱。
                    await self._emit("warn", {"message":
                        f"总纲「{step}」少了 {len(missing)} 节（{'、'.join(missing)}），正在补请求…"})
                    retry = await self._chat_retry([
                        {"role": "system", "content": prompts.system(step, "distill")},
                        {"role": "user", "content": prompts.user(step, "distill", **base)
                            + f"\n\n===== 上次漏了这几节：{'、'.join(missing)} =====\n"
                              "请重新输出**完整**内容，不要只补缺的部分，也不要解释。"},
                    ])
                    retry = (retry or "").strip()
                    still = self._missing_sections(retry, sections)
                    # 重试版更全就用重试版；否则保留原版（有总比没有强）
                    if retry and len(still) < len(missing):
                        body, missing = retry, still
                    if missing:
                        await self._emit("warn", {"message":
                            f"总纲「{step}」仍然缺 {'、'.join(missing)}，其余部分照常保存。"})
                parts.append(body)
            except Exception as exc:
                # 总纲失败不该让整本书失败：前面三份卡片已经写好了，用户照样能用
                await self._emit("warn", {"message":
                    f"总纲「{step}」生成失败（{exc}），已跳过这一篇，卡片不受影响。"})

        if not parts:
            return
        md = f"# 《{self.title}》· 全书总纲\n\n" + "\n\n".join(parts) + "\n"
        await self._write_and_notify("全书总纲.md", md)

    # ---------- 第三阶段：章节细纲 ----------
    def _cast_names(self, limit: int = 15) -> str:
        """主要人物名单，塞进每次细纲调用，防止同一个人在前后章被写成两个名字。"""
        chars = sorted(self.state.characters.values(),
                       key=lambda c: len(c.get("events") or []), reverse=True)[:limit]
        return "、".join(f"{c.get('name','')}（{c.get('role','') or '身份未明'}）"
                         for c in chars if c.get("name")) or "（素材未提供，按正文判断）"

    @staticmethod
    def _clip_for_outline(body: str, limit: int = 6000) -> str:
        """单章超长时保留头尾、掐掉中段。

        细纲最需要的是「怎么开场」和「怎么收尾」（钩子就在结尾），中段可以概括。
        直接硬截前 6000 字会把钩子切掉，写出来的细纲全是「平淡推进」。
        """
        if len(body) <= limit:
            return body
        head = int(limit * 0.6)
        tail = limit - head - 20
        return body[:head] + "\n……（中段省略）……\n" + body[-tail:]

    def _render_outlines(self) -> str:
        rows = self.state.chapter_outlines
        ok = [r for r in rows if not r.get("error")]
        failed = [r for r in rows if r.get("error")]

        lines = [f"# 《{self.title}》· 章节细纲", ""]
        lines.append(f"> 粒度：{'每章一条' if self.outline_grain == 1 else f'每 {self.outline_grain} 章一条'}"
                     f" ｜ 已生成 {len(ok)} 条"
                     + (f" ｜ {len(failed)} 条失败" if failed else ""))
        lines.append(">")
        lines.append("> **怎么用**：`起承转合 / 情绪 / 钩子 / 冲突` 是软骨架，换皮时**保留**；"
                     "`时间地点 / 人名 / 换皮项` 是表层，换皮时**必须替换**。")
        lines.append("")

        # 功能分布：一眼看出这本书是爽点驱动还是铺垫驱动
        from collections import Counter
        funcs = Counter((r.get("function") or "未标注") for r in ok)
        if funcs:
            lines.append("## 本章功能分布")
            lines.append("")
            lines.append("｜".join(f"{k} {v}" for k, v in funcs.most_common()))
            lines.append("")

        for r in rows:
            if r.get("error"):
                lines.append(f"### 第 {r.get('no','?')} 章（生成失败：{r['error']}）")
                lines.append("")
                continue
            lines.append(f"### 第 {r.get('no','?')} 章 · {r.get('title','')}")
            lines.append("")
            if r.get("function"):
                lines.append(f"- **本章功能**：{r['function']}")
            if r.get("time_place"):
                lines.append(f"- **时间地点**：{r['time_place']}")
            if r.get("cast"):
                lines.append(f"- **出场**：{'、'.join(r['cast'])}")
            if r.get("conflict"):
                lines.append(f"- **核心冲突**：{r['conflict']}")
            beats = r.get("beats") or []
            if beats:
                lines.append("- **起承转合**：")
                for b in beats:
                    lines.append(f"  - {b}")
            if r.get("emotion"):
                lines.append(f"- **情绪曲线**：{r['emotion']}")
            if r.get("hook"):
                lines.append(f"- **结尾钩子**：{r['hook']}")
            skins = r.get("skins") or []
            if skins:
                lines.append(f"- **换皮项**：{'、'.join(skins)}")
            for ln in (r.get("lines") or [])[:2]:
                lines.append(f"- **原句**：「{ln}」")
            lines.append("")
        return "\n".join(lines) + "\n"

    async def _outline_group(self, group: list[tuple[str, str]], start_no: int,
                             cast: str) -> list[dict[str, Any]]:
        count = len(group)
        body = "\n\n".join(
            f"【第 {start_no + i} 章｜{marker}】\n{self._clip_for_outline(content)}"
            for i, (marker, content) in enumerate(group)
        )
        try:
            raw = await self.llm.chat(self._cfg(), [
                {"role": "system", "content": prompts.system("chapter_outline", "distill")},
                {"role": "user", "content": prompts.user("chapter_outline", "distill",
                    title=self.title, count=count, start_no=start_no,
                    cast=cast, chapters_text=body)},
            ], json_mode=True, role="distiller")
            data = _loads_loose(raw)
            rows = data.get("chapters") if isinstance(data, dict) else None
            if not isinstance(rows, list) or not rows:
                raise ValueError("返回里没有 chapters 数组")
        except Exception as exc:
            # 一组失败只影响这一组：其余章照常生成，用户能看到哪几章缺
            return [{"no": start_no + i, "error": str(exc)[:120]} for i in range(count)]

        out: list[dict[str, Any]] = []
        for i in range(count):
            row = rows[i] if i < len(rows) and isinstance(rows[i], dict) else {}
            row = dict(row)
            # 章号以我们的切分为准，不信模型自己数的（它经常从 1 重新编号）
            row["no"] = start_no + i
            out.append(row)
        return out

    async def _outline_group_retry(self, group: list[tuple[str, str]], start_no: int,
                                   cast: str) -> list[dict[str, Any]]:
        """带退避重试的细纲调用。

        为什么要重试：实测第三方网关在连续几次调用后会突然回 502
        （"Upstream service temporarily unavailable"），隔几秒再发就好了。
        第一版没重试，6 章里 4 章直接标失败——用户钱花了，拿到的细纲缺一半。
        这种瞬时错误不该算在用户头上。
        """
        rows: list[dict[str, Any]] = []
        for attempt in range(3):
            rows = await self._outline_group(group, start_no, cast)
            if not any(r.get("error") for r in rows):
                return rows
            if attempt < 2:
                await asyncio.sleep(3 + attempt * 5)   # 3s → 8s
        return rows

    async def _run_chapter_outlines(self, chunks: list[tuple[str, str]]) -> None:
        grain = self.outline_grain
        if not grain:
            return
        groups = [chunks[i:i + grain] for i in range(0, len(chunks), grain)]
        total = len(groups)
        cast = self._cast_names()
        # 并发压到 2：实测 4 路并发时网关连续回 502，退到 2 路就稳了。
        # 细纲本来就不是速度瓶颈（一章一次调用），稳比快重要。
        batch_size = 2
        by_group: dict[int, list[dict[str, Any]]] = {}

        def flush() -> None:
            rows = [r for idx in sorted(by_group) for r in by_group[idx]]
            rows.sort(key=lambda r: r.get("no") or 0)
            self.state.chapter_outlines = rows
            self._write("章节细纲.md", self._render_outlines())

        done = 0
        for start in range(0, total, batch_size):
            batch = list(range(start, min(start + batch_size, total)))
            results = await asyncio.gather(*(
                self._outline_group_retry(groups[i], i * grain + 1, cast) for i in batch
            ))
            for idx, rows in zip(batch, results):
                by_group[idx] = rows
            done += len(batch)

            # 每批落盘一次：跑到一半崩了，前面几十章细纲还在文件里，不用重跑
            flush()
            await self._emit("file", {"name": "章节细纲.md", "message": f"细纲 {done}/{total} 组"})
            await self._emit("progress", {
                "phase": "章节细纲", "current": done, "total": total,
                "message": f"细纲 {done}/{total} 组（共 {len(chunks)} 章）",
            })

        # 收尾补跑：重试三次仍失败的组，整轮跑完后再顺序试一遍。
        # 网关的 502 常常是瞬时拥塞，等前面都跑完、并发降到 1 时基本都能过。
        failed = [i for i in range(total) if any(r.get("error") for r in by_group.get(i, []))]
        if failed:
            await self._emit("progress", {
                "phase": "章节细纲",
                "message": f"补跑 {len(failed)} 组失败的细纲（并发降到 1）…",
            })
            for i in failed:
                by_group[i] = await self._outline_group_retry(groups[i], i * grain + 1, cast)
                flush()
                await self._emit("file", {"name": "章节细纲.md", "message": f"补跑 {i + 1}/{total}"})

        flush()
        left = sum(1 for r in self.state.chapter_outlines if r.get("error"))
        if left:
            await self._emit("warn", {"message": f"仍有 {left} 条细纲生成失败，文件里已标注章号，可稍后重跑。"})

    # ---------- 第四阶段：文风档案 ----------
    async def _run_style(self, chunks: list[tuple[str, str]]) -> None:
        """先算数字，再让模型按数字和采样写分析。

        顺序不能反：先让模型「自由感受」再拿数字对账，它只会把数字当补丁；
        先把数字摆在最前面，它的每一句判断都会受数字约束。
        """
        try:
            stats = style_stats.compute_stats(self.text, chunks)
            clean = style_stats.clean_text(self.text)
            p4 = style_stats.top_phrases(clean, 4, 20, 15)
            p2 = style_stats.top_phrases(clean, 2, 30, 60)
            constraints = style_stats.build_style_brief(stats)
            samples = style_stats.sample_passages(clean, 8, 1500) + style_stats.find_signature_passages(clean, 3)
        except Exception as exc:
            await self._emit("warn", {"message": f"文风量化统计失败（{exc}），已跳过文风档案。"})
            return

        stats_md = style_stats.render_stats_md(self.title, stats, p4, p2)
        samples_md = "\n\n".join(f"### {lab}\n\n{s}" for lab, s in samples)
        constraints_md = "\n".join(f"- {c}" for c in constraints) or "（统计不足，未生成约束）"

        self.state.style_profile = {"stats": stats, "constraints": constraints,
                                    "top4": p4, "top2": p2}

        appendix = (
            "\n\n---\n\n## 附录 A · 给主笔的硬约束（可数、可比对）\n\n"
            + constraints_md
            + "\n\n## 附录 B · 量化统计（脚本实测）\n\n"
            + stats_md.split("\n", 2)[2]      # 去掉重复的一级标题
        )

        try:
            body = await self._chat_retry([
                {"role": "system", "content": prompts.system("style", "distill")},
                {"role": "user", "content": prompts.user("style", "distill",
                    title=self.title, stats=stats_md, constraints=constraints_md,
                    samples=samples_md)},
            ])
            body = (body or "").strip()
            if not body:
                raise ValueError("模型返回为空")
            md = f"# 《{self.title}》· 文风档案\n\n{body}{appendix}\n"
        except Exception as exc:
            # 模型挂了也要留下能用的东西：数字和约束是脚本算的，本身就有价值
            await self._emit("warn", {"message": f"文风分析失败（{exc}），已只保留量化统计与硬约束。"})
            md = (f"# 《{self.title}》· 文风档案\n\n"
                  f"> ⚠️ 模型分析这一步失败：{exc}\n"
                  f"> 下面只有脚本实测的数字和由数字推出的硬约束，仍然可用。\n"
                  f"{appendix}\n")

        self._write("量化统计.md", stats_md)
        await self._write_and_notify("文风档案.md", md)

    # ---------- 主流程 ----------
    async def run(self) -> None:
        self.status = "running"
        self.current_phase = "分块"
        await self._emit("start", self.to_dict())
        try:
            # 保存原文（几 MB 的书同步写会短暂卡住事件循环，丢到线程里）
            await asyncio.to_thread((self.output_dir / "source.md").write_text, self.text, encoding="utf-8")
            chunks = _split_chapters(self.text)
            self._split_cache = chunks   # R3：黄金三章/节奏模块复用同一份分块
            self.total_chunks = len(chunks)
            if self.total_chunks == 0:
                raise RuntimeError("没有可蒸馏的正文内容")
            self._save_meta()

            merge_interval = {"low": 0, "medium": 12, "high": 6}.get(self.depth, 12)
            batch: list[dict[str, Any]] = []
            self.current_phase = "逐块抽取"

            # 并发抽取、保序归并：块与块之间无依赖，串行是最大的一处吞吐浪费
            for start in range(0, len(chunks), EXTRACT_CONCURRENCY):
                group = chunks[start:start + EXTRACT_CONCURRENCY]
                results = await asyncio.gather(*(self._extract_chunk(m, c) for m, c in group))
                for offset, ex in enumerate(results):
                    idx = start + offset + 1
                    if ex:
                        batch.append(ex)
                        if self.depth == "low":
                            self.state.merge_extract(ex)
                    self.processed_chunks = idx
                    await self._emit("progress", {
                        "phase": "逐块抽取", "current": idx, "total": self.total_chunks,
                        "message": f"已蒸馏 {idx}/{self.total_chunks} 块",
                    })
                if merge_interval and len(batch) >= merge_interval:
                    self.current_phase = "合并整合"
                    await self._emit("progress", {
                        "phase": "合并整合",
                        "message": f"整合前 {self.processed_chunks} 块…",
                    })
                    await self._llm_merge(batch)
                    batch = []
                    self.current_phase = "逐块抽取"

            if batch and merge_interval:
                await self._llm_merge(batch)
            if not (self.state.characters or self.state.events or self.state.world or self.state.themes):
                raise RuntimeError("所有正文块均未抽取到有效内容，请检查模型配置后重跑")

            # 第四步：卡片（全量清单，给人和后续阶段当素材）
            self.current_phase = "生成卡片"
            await self._emit("progress", {"phase": "生成卡片", "message": "正在整理知识卡片…"})
            world_md = await self._finalize_category("世界观设定", self._render_world())
            chars_md = await self._finalize_category("人物卡", self._render_chars())
            plot_md = await self._finalize_category("情节脉络", self._render_plot())
            await self._write_and_notify("世界观设定.md", world_md)
            await self._write_and_notify("人物卡.md", chars_md)
            await self._write_and_notify("情节脉络.md", plot_md)

            # 第五步：全书总纲（把清单压成主干）
            self.current_phase = "全书总纲"
            await self._emit("progress", {"phase": "全书总纲", "message": "正在提炼主要人物、世界观与主线结构…"})
            await self._run_digest()

            # 第六步：章节细纲（换皮改写的主素材）
            if self.outline_grain:
                self.current_phase = "章节细纲"
                await self._emit("progress", {
                    "phase": "章节细纲",
                    "message": f"开始生成章节细纲（{'每章一条' if self.outline_grain == 1 else f'每 {self.outline_grain} 章一条'}，"
                               f"共 {self.total_chunks} 章）…",
                })
                await self._run_chapter_outlines(chunks)

            # 第七步：文风档案（先统计后分析）
            self.current_phase = "文风档案"
            await self._emit("progress", {"phase": "文风档案", "message": "正在做文风量化统计与 12 维分析…"})
            await self._run_style(chunks)

            # 第八步：确定性专项分析（不花模型钱）
            self.current_phase = "专项分析"
            await self._emit("progress", {"phase": "专项分析", "message": "黄金三章体检 / 节奏模块…"})
            g3 = self.golden3_check()
            if g3.get("ok"):
                self._write("黄金三章体检.md", self._render_golden3(g3))
            pacing = await asyncio.to_thread(self._render_pacing)
            if pacing:
                self._write("节奏与情绪模块.md", pacing)

            # 总览放最后：它要列出全部产物，先写会漏掉后面几步
            self.current_phase = "生成总览"
            overview_md = await self._render_overview()
            await self._write_and_notify("蒸馏总览.md", overview_md)

            (self.output_dir / "distillation.json").write_text(
                json.dumps(self.state.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8")

            # 收尾自检：任务显示「完成」但少一份产物，比直接报错更坑人。
            # 这里把「应该有但没有」的文件点名说出来，用户才知道要不要重跑。
            expected = ["世界观设定.md", "人物卡.md", "情节脉络.md", "蒸馏总览.md"]
            if self.state.chapter_outlines:
                expected.append("章节细纲.md")
            have = {f["name"] for f in self.files}
            missing = [n for n in expected if n not in have]
            if "全书总纲.md" not in have:
                missing.append("全书总纲.md")
            if "文风档案.md" not in have:
                missing.append("文风档案.md")
            if missing:
                await self._emit("warn", {"message": "本次缺了 " + "、".join(missing) + "，其余产物可用。"})

            self.status = "done"
            self.finished_at = _now()
            self.current_phase = "完成"
            self._save_meta()
            await self._emit("done", self.to_dict())
        except asyncio.CancelledError:
            self.status = "interrupted"
            self.error_message = "蒸馏已中断，可从历史记录重跑"
            self.finished_at = _now()
            self._save_meta()
            await self._emit("error", self.to_dict())
            raise
        except Exception as exc:
            self.status = "error"
            self.error_message = str(exc)
            self.finished_at = _now()
            self._save_meta()
            await self._emit("error", {"message": str(exc), **self.to_dict()})
        finally:
            # 无论成功失败，结束就释放正文；保留 job 对象供前端查状态
            self.release_text()
            await self.llm.close()
