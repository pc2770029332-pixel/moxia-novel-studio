"""知识蒸馏引擎：一本书（长文本）→ 结构化知识卡片。

流程：
    1. 分块（优先按章，否则滑窗）
    2. 逐块抽取结构化信息（LLM, json_mode）
    3. 滚动合并（去重/整合，low 档走确定性合并，medium/high 走 LLM 合并）
    4. 终稿：世界观设定.md / 人物卡.md / 情节脉络.md / 蒸馏总览.md + distillation.json
全部产物写入 <数据目录>/蒸馏/<书名>/。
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

_CHAPTER_RE = re.compile(
    r"(?m)^(?:\s*#{1,3}\s*)?(?:第\s*[一二三四五六七八九十百千0-9]+\s*[章卷部篇集回]|"
    r"Chapter\s*\d+|CHAPTER\s*\d+|第\d+章)\b"
)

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
                out.append((marker, body))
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
        )


class DistillJob:
    def __init__(self, job_id: str, title: str, text: str, depth: str,
                 settings: dict[str, dict[str, Any]], output_dir: Path,
                 event_queue: asyncio.Queue | None = None, on_event: Callable | None = None) -> None:
        self.id = job_id
        self.title = title
        self.text = text
        self.depth = depth if depth in ("low", "medium", "high") else "medium"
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
        path.write_text(content, encoding="utf-8")
        info = {"name": name, "rel": name, "size": path.stat().st_size}
        self.files.append(info)
        return info

    def _save_meta(self) -> None:
        # 字段要和 _rebuild_distill_job 读取的保持一致，否则历史列表里
        # 出错原因 / 完成时间 / 进度永远为空。
        meta = {
            "id": self.id, "title": self.title, "depth": self.depth,
            "created_at": self.created_at, "finished_at": self.finished_at,
            "status": self.status, "error_message": self.error_message,
            "total_chunks": self.total_chunks, "processed_chunks": self.processed_chunks,
            "current_phase": self.current_phase, "files": self.files,
        }
        (self.output_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")

    async def _emit(self, event: str, data: dict[str, Any]) -> None:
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
            "error_message": self.error_message, "created_at": self.created_at, "finished_at": self.finished_at,
            "total_chunks": self.total_chunks, "processed_chunks": self.processed_chunks,
            "current_phase": self.current_phase, "files": self.files,
            "output_dir": str(self.output_dir),
            "stats": {"characters": len(self.state.characters), "events": len(self.state.events),
                      "world": len(self.state.world), "themes": len(self.state.themes)},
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
        """先做确定性合并保底，再尝试 LLM 整合；LLM 结果不完整则丢弃。

        旧版是替换语义：把完整 state JSON 塞进 prompt，随着蒸馏推进必然超过
        max_tokens，输出被截断后可能「解析成功但内容残缺」，几十章的积累被
        一次性覆盖且没有任何提示。
        """
        for ex in batch:
            self.state.merge_extract(ex)
        n_chars, n_events = len(self.state.characters), len(self.state.events)
        try:
            raw = await self.llm.chat(
                self._cfg(),
                [{"role": "system", "content": prompts.system("merge", "distill")},
                 {"role": "user", "content": prompts.user("merge", "distill",
                     state=json.dumps(self.state.to_dict(), ensure_ascii=False),
                     batch=json.dumps(batch, ensure_ascii=False))}],
                json_mode=True, role="distiller")
            data = _loads_loose(raw)
            if not isinstance(data, dict):
                raise ValueError("合并结果不是 JSON 对象")
            new = DistillState.from_dict(data)
            # 合并是累加语义，结果显著变少 = 输出被截断，宁可不要
            if len(new.characters) < n_chars * 0.8 or len(new.events) < n_events * 0.8:
                raise ValueError(
                    f"合并结果不完整（人物 {n_chars}→{len(new.characters)}、"
                    f"事件 {n_events}→{len(new.events)}），已保留确定性合并结果")
            self.state = new
        except Exception as exc:
            await self._emit("warn", {"message": f"LLM 整合未采用（{exc}），已用确定性合并，内容不受影响。"})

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
        if self.depth == "low":
            return (
                f"# 《{self.title}》· 蒸馏总览\n\n"
                f"- 蒸馏深度：{self.depth}\n"
                f"- 人物 {stats['characters']} 位、情节节点 {stats['events']} 个、世界观线索 {stats['world']} 条、主题 {stats['themes']} 条\n"
                f"- 分块数：{self.total_chunks}\n\n"
                f"下方三份文档可直接作为创作素材：\n- 世界观设定.md\n- 人物卡.md\n- 情节脉络.md\n"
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
        return f"# 《{self.title}》· 蒸馏总览\n\n{body.strip()}\n"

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

    def _render_style_slice(self) -> str:
        """文风切片：用 tools/style_card.py 的统计口径对原文出指标摘要。

        这里只出「切片」（指标+示例句），完整 style-card 用 tools/style_card.py 生成——
        蒸馏产物目录是只读素材，作品目录才是卡的家。
        """
        import sys as _sys
        tools_dir = Path(__file__).resolve().parent.parent.parent / "tools"
        if str(tools_dir) not in _sys.path:
            _sys.path.insert(0, str(tools_dir))
        try:
            from style_card import _stats, _exemplars  # type: ignore
        except Exception:
            return ""
        st = _stats(self.text)
        if st["chars"] < 800:
            return ""
        lines = [f"# 《{self.title}》· 文风切片", "",
                 f"> 样本 {st['chars']} 字。想生成完整风格卡：`python tools/style_card.py --samples 蒸馏目录/source.md --out 作品目录/style-card.md`", "",
                 f"- 平均句长 {st['avg_len']} 字；短句（≤8字）占 {round(st['short_ratio']*100)}%；长句（≥40字）占 {round(st['long_ratio']*100)}%",
                 f"- 对话占比 {round(st['dialogue_ratio']*100)}%；平均段长 {st['avg_para_len']} 字",
                 f"- 四字块密度 {st['four_char_per_1k']}/千字",
                 "- 标点习惯：" + "，".join(f"{k} {v}/千字" for k, v in st["punct_per_1k"].items() if v),
                 "- 高频二元组：" + ("、".join(f"{w}×{c}" for w, c in st["top_bigrams"][:12]) or "（样本太短）"),
                 "", "## 示例句", *(_exemplars(st) or ["（样本太短，抽不出示例）"])]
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

            # 终稿
            self.current_phase = "生成卡片"
            await self._emit("progress", {"phase": "生成卡片", "message": "正在整理知识卡片…"})
            world_md = await self._finalize_category("世界观设定", self._render_world())
            chars_md = await self._finalize_category("人物卡", self._render_chars())
            plot_md = await self._finalize_category("情节脉络", self._render_plot())
            overview_md = await self._render_overview()

            self._write("世界观设定.md", world_md)
            self._write("人物卡.md", chars_md)
            self._write("情节脉络.md", plot_md)
            self._write("蒸馏总览.md", overview_md)
            # R3：黄金三章体检 + 节奏情绪模块 + 文风切片（确定性产物，不花模型钱）
            self.current_phase = "专项分析"
            await self._emit("progress", {"phase": "专项分析", "message": "黄金三章体检 / 节奏模块 / 文风切片…"})
            g3 = self.golden3_check()
            if g3.get("ok"):
                self._write("黄金三章体检.md", self._render_golden3(g3))
            pacing = await asyncio.to_thread(self._render_pacing)
            if pacing:
                self._write("节奏与情绪模块.md", pacing)
            style_slice = await asyncio.to_thread(self._render_style_slice)
            if style_slice:
                self._write("文风切片.md", style_slice)
            (self.output_dir / "distillation.json").write_text(
                json.dumps(self.state.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8")

            self.status = "done"
            self.finished_at = _now()
            self.current_phase = "完成"
            self._save_meta()
            await self._emit("done", self.to_dict())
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
