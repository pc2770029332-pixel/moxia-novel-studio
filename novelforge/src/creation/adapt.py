"""改编环节：把「参考书 + 我的修改意见」变成「我的新书」。

## 这一步在整条流水线的什么位置

    蒸馏一本书  →  挂素材  →  【改编】  →  背景/卷纲/细纲/正文 …（原流程不变）

改编不是另开一条流水线，它是**把素材换成自己的**那一下。改完以后原来的六步照旧跑，
只是背景、卷纲、细纲现在读的是「新书的素材」而不是「参考书的素材」。

## 为什么是三次调用

一次让它同时产出「基本信息 + 改动清单 + 新设定 + 新人物 + 新结构」，
实测模型写到三分之一就停（蒸馏那边全书总纲被砍掉四节，同一个毛病）。
拆成三次、每次只要求两三节，漏了还能单独补。

## 产物放哪

    <项目>/改编/
      ├── 改编方案.json   ← 结构化：基本信息 + 改动清单 + 三段新素材
      └── 改编方案.md     ← 人看的版本（领导要核对的「改了哪些」就在这）
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from .. import prompt_store as prompts
from ..distill.engine import _loads_loose
from . import material
from ..storage import write_text

ADAPT_DIR = "改编"
PLAN_JSON = "改编方案.json"
PLAN_MD = "改编方案.md"

# 改编至少要这四块。缺 skin 还能做（只是没了「哪条内核不能动」的依据），缺前三个做不了。
REQUIRED_BLOCKS = ("setting", "cast", "structure")

PLAN_SECTIONS = ("故事内核", "主要人物", "世界观")
STRUCT_SECTIONS = ("主线结构", "核心冲突", "情绪供给清单")

# NovelInput 里允许被改编方案覆盖的字段（白名单，防止模型写脏字段进项目配置）
INPUT_FIELDS = ("title", "genre", "theme", "premise", "audience", "extra", "style", "pov", "taboo", "reference")


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def adapt_dir(project_dir: str | Path) -> Path:
    return Path(project_dir) / ADAPT_DIR


def load_plan(project_dir: str | Path) -> dict | None:
    """读上一次的改编方案。没有 / 坏了返回 None。"""
    f = adapt_dir(project_dir) / PLAN_JSON
    if not f.exists():
        return None
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def load_job(project_dir: str | Path) -> dict:
    path = adapt_dir(project_dir) / "task.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_job(project_dir: str | Path, data: dict) -> None:
    write_text(adapt_dir(project_dir) / "task.json", json.dumps(data, ensure_ascii=False, indent=2))


def _phase(wf, text: str) -> None:
    wf.adapt_phase = text
    job = load_job(wf.output_dir)
    if job.get("status") == "running":
        job["phase"] = text
        save_job(wf.output_dir, job)


def save_plan(project_dir: str | Path, plan: dict) -> None:
    d = adapt_dir(project_dir)
    d.mkdir(parents=True, exist_ok=True)
    write_text(d / PLAN_JSON, json.dumps(plan, ensure_ascii=False, indent=2))
    write_text(d / PLAN_MD, render_plan_md(plan))


# ---------------------------------------------------------------- 渲染
def render_plan_md(plan: dict) -> str:
    """把方案渲染成人能核对的 Markdown。

    领导要看的其实只有一件事：**我提的那些改动，到底改了没有、改成了什么**。
    所以改动清单放最前面，而且每条都写「原来 → 现在 → 影响」三栏。
    """
    lines = [f"# 《{plan.get('title') or '新书'}》· 改编方案", ""]
    src = plan.get("source_title") or "参考书"
    lines.append(f"> 改编自《{src}》 ｜ 生成于 {plan.get('created_at', '')[:16].replace('T', ' ')}")
    lines.append(f"> 目标规模：{plan.get('chapters', '?')} 章 × {plan.get('words_per_chapter', '?')} 字")
    lines.append("")

    lines.append("## 一、你要的改动，逐条对照")
    lines.append("")
    changes = plan.get("changes") or []
    if not changes:
        lines.append("（方案里没有列改动 —— 说明模型没按格式输出，建议重跑。）")
    for i, c in enumerate(changes, 1):
        lines.append(f"### {i}. [{c.get('kind') or '改动'}] {c.get('to') or ''}")
        lines.append("")
        lines.append(f"- **原来**：{c.get('from') or '—'}")
        lines.append(f"- **现在**：{c.get('to') or '—'}")
        lines.append(f"- **为什么**：{c.get('why') or '—'}")
        if c.get("impact"):
            lines.append(f"- **连带影响**：{c['impact']}")
        lines.append("")

    cut = plan.get("cut") or []
    if cut:
        lines.append("## 二、为了缩短篇幅砍掉的东西")
        lines.append("")
        lines.extend(f"- {x}" for x in cut)
        lines.append("")

    lines.append("## 三、自动填入基本信息表的内容")
    lines.append("")
    lines.append("| 字段 | 值 |")
    lines.append("|---|---|")
    for k, label in (("title", "书名"), ("genre", "题材"), ("theme", "主题"),
                     ("premise", "一句话创意"), ("audience", "目标读者"),
                     ("style", "文风"), ("pov", "视角"), ("taboo", "禁忌"),
                     ("chapters", "章数"), ("words_per_chapter", "每章字数")):
        v = plan.get(k)
        if v not in (None, ""):
            lines.append(f"| {label} | {str(v).replace('|', '／')} |")
    lines.append("")

    for key, title in (("new_setting", "四、新书的设定与人物"), ("new_structure", "五、新书的主线结构")):
        body = plan.get(key) or ""
        if body.strip():
            lines.append(f"## {title}")
            lines.append("")
            lines.append(body.strip())
            lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------- 调用
async def _chat(wf, step: str, messages: list[dict], *, tries: int = 3) -> str:
    """带退避的单次调用。

    第三方网关会毫无征兆回 502。改编一次要连调三次，任何一次挂掉整份方案就废了，
    所以这里必须重试，不能像普通步骤那样「失败就算了」。

    ★ 必须走流式（2026-12-10 修，踩过真机）：
      网关前面挂的是 Cloudflare，有 **120 秒 Proxy Read Timeout**。非流式请求
      只要模型 120 秒内没吐完整个响应，一律回 524，重试也只是白等 ——
      实测三次共 384.8 秒全挂，项目里连「改编」目录都没建出来。
      流式只要持续有数据就不会触发这个超时（其他环节早就走流式，只有改编漏了）。
      代价是丢掉 `json_mode`（`chat_stream` 不支持），JSON 的约束改由提示词
      里那句「只输出一个 JSON 对象」+ `_loads_loose` 的容错解析兜底。
    """
    last: Exception | None = None
    for i in range(tries):
        try:
            chunks: list[str] = []
            async for delta in wf.llm.chat_stream(wf._cfg(step), messages, role=step,
                                                  json_mode=step == "adapt_plan"):
                chunks.append(delta)
            text = "".join(chunks).strip()
            if not text:
                raise RuntimeError(f"{step} 返回为空")
            return text
        except Exception as exc:
            last = exc
            if i < tries - 1:
                await asyncio.sleep(2 + i * 4)
    raise last or RuntimeError("调用失败")


def _missing_sections(body: str, wanted: tuple[str, ...]) -> list[str]:
    heads = re.findall(r"^#{2,3}\s*(.+)$", body or "", flags=re.MULTILINE)
    return [s for s in wanted if not any(s in h for h in heads)]


async def _md_step(wf, step: str, messages: list[dict], wanted: tuple[str, ...]) -> tuple[str, list[str]]:
    """生成一份分节 Markdown，缺节就补请求一次。返回 (正文, 仍缺的节)。"""
    body = (await _chat(wf, step, messages)).strip()
    if not body:
        raise ValueError(f"{step} 返回为空")
    missing = _missing_sections(body, wanted)
    if not missing:
        return body, []
    retry = (await _chat(wf, step, messages + [
        {"role": "assistant", "content": body[:2000]},
        {"role": "user", "content": f"你上次漏了这几节：{'、'.join(missing)}。"
                                    "请重新输出**完整**内容，不要只补缺的部分，也不要解释。"},
    ])).strip()
    still = _missing_sections(retry, wanted)
    if retry and len(still) < len(missing):
        return retry, still
    return body, missing


async def run_adapt(wf, opinions: str, chapters: int, words_per_chapter: int) -> dict:
    """跑一次改编，返回方案 dict（同时已落盘）。

    失败会抛异常 —— 改编失败必须让用户知道，不能静默产出一份空方案。
    """
    opinions = (opinions or "").strip()
    if not opinions:
        raise ValueError("请先写下你想怎么改（哪怕一句话也行）")

    blocks = {s["key"]: s for s in material.status(wf.output_dir)}
    missing = [k for k in REQUIRED_BLOCKS if not blocks.get(k, {}).get("mounted")]
    if missing:
        names = "、".join({"setting": "设定块", "cast": "人物块",
                           "structure": "结构块"}[k] for k in missing)
        raise ValueError(f"这个项目还没挂载{names}，先去「取材」里选一份蒸馏产物挂上。")

    chapters = max(1, min(int(chapters or wf.input.chapters), 500))
    words_per_chapter = max(500, min(int(words_per_chapter or wf.input.words_per_chapter), 20000))
    total_words = chapters * words_per_chapter
    src_title = (material.load_index(wf.output_dir).get("source") or {}).get("title") or "参考书"

    _phase(wf, "第 1/3 步，生成新书方案")
    await wf._emit("warn", {"message": "开始改编：正在出方案（第 1/3 步）…"})
    plan_raw = await _chat(wf, "adapt_plan", [
        {"role": "system", "content": prompts.system("adapt_plan", "creation")},
        {"role": "user", "content": prompts.user("adapt_plan", "creation",
            opinions=opinions, chapters=chapters, words_per_chapter=words_per_chapter,
            total_words=total_words,
            material=material.all_blocks_for_adapt(wf.output_dir))},
    ])
    plan = _loads_loose(plan_raw)
    if not isinstance(plan, dict):
        raise ValueError("改编方案不是 JSON 对象，请重跑")

    # 模型可能自己改了章数：以用户填的为准，只在它写得更离谱时纠正
    plan["chapters"] = chapters
    plan["words_per_chapter"] = words_per_chapter
    plan["source_title"] = src_title
    plan["created_at"] = _now()
    plan["opinions"] = opinions

    _phase(wf, "第 2/3 步，设计设定与人物")
    await wf._emit("warn", {"message": "方案已出，正在写新书的设定与人物（第 2/3 步）…"})
    plan_text = json.dumps({k: plan.get(k) for k in
                            ("title", "genre", "theme", "premise", "audience", "style",
                             "pov", "taboo", "chapters", "words_per_chapter", "changes", "cut", "opinions")},
                           ensure_ascii=False, indent=1)
    setting_msg = [
        {"role": "system", "content": prompts.system("adapt_setting", "creation")},
        {"role": "user", "content": prompts.user("adapt_setting", "creation",
            title=plan.get("title") or "新书", plan=plan_text,
            setting=material.read_block(wf.output_dir, "setting"),
            cast=material.read_block(wf.output_dir, "cast"),
            skin=material.read_block(wf.output_dir, "skin") or "（本书没有换皮指南，按常识判断）")},
    ]
    setting_msg.append({"role": "user", "content": "【作者完整原话，优先于原书不可动内核】\n" + opinions
                       + "\n作者明确撤销的动机和冲突必须重建，不得为保留参考骨架而恢复。"})
    plan["new_setting"], miss1 = await _md_step(wf, "adapt_setting", setting_msg, PLAN_SECTIONS)

    _phase(wf, "第 3/3 步，重排主线结构")
    await wf._emit("warn", {"message": "设定写好了，正在重排主线结构（第 3/3 步）…"})
    struct_msg = [
        {"role": "system", "content": prompts.system("adapt_structure", "creation")},
        {"role": "user", "content": prompts.user("adapt_structure", "creation",
            title=plan.get("title") or "新书", chapters=chapters,
            words_per_chapter=words_per_chapter, plan=plan_text,
            structure=material.read_block(wf.output_dir, "structure"),
            skin=material.read_block(wf.output_dir, "skin") or "（本书没有换皮指南，按常识判断）")},
    ]
    struct_msg.append({"role": "user", "content": "【作者完整原话】\n" + opinions
                       + "\n【本次已经确定的新设定与人物，必须与它一致】\n" + plan["new_setting"]
                       + "\n不能另定系统数值、人物关系和能力规则。原书结构与这些决定冲突时重排原书结构。"})
    plan["new_structure"], miss2 = await _md_step(wf, "adapt_structure", struct_msg, STRUCT_SECTIONS)

    plan["missing_sections"] = miss1 + miss2
    plan["applied"] = False
    save_plan(wf.output_dir, plan)
    if plan["missing_sections"]:
        await wf._emit("warn", {"message":
            f"改编方案少了 {'、'.join(plan['missing_sections'])}，其余部分已保存。"})
    await wf._emit("warn", {"message": "改编方案已生成，核对无误后点「用这套方案开写」。"})
    return plan


# ---------------------------------------------------------------- 落地
def apply_plan(wf, plan: dict | None = None) -> dict:
    """把方案写进项目：素材换成新的，基本信息表填好。

    刻意**不**删掉原来的 `skin` / `outline` / `style` 三块：
      - style 是新书要继承的文风，动了就没意义了；
      - outline 是细纲环节的参考来源，新书细纲要靠它换皮；
      - skin 留着，方便用户想再改一次时有依据。
    """
    plan = plan or load_plan(wf.output_dir)
    if not plan:
        raise ValueError("还没有改编方案，先生成一次")

    missing = (_missing_sections(plan.get("new_setting") or "", PLAN_SECTIONS)
               + _missing_sections(plan.get("new_structure") or "", STRUCT_SECTIONS))
    if missing:
        raise ValueError("方案尚缺 " + "、".join(missing) + "，请补齐后应用，不能把半份方案当成已落实")

    replaced: list[str] = []
    if (plan.get("new_setting") or "").strip():
        material.replace_block(wf.output_dir, "setting", plan["new_setting"],
                               note=f"由《{plan.get('source_title') or '参考书'}》改编生成")
        replaced.append("setting")
    if (plan.get("new_structure") or "").strip():
        material.replace_block(wf.output_dir, "structure", plan["new_structure"],
                               note=f"由《{plan.get('source_title') or '参考书'}》改编生成")
        replaced.append("structure")
    if not replaced:
        raise ValueError("方案里没有新素材内容，无法落地")

    # 人物块跟设定块一起产出（同一份 Markdown 里的「二、主要人物」）
    from ..distill.parts import pick_sections
    cast_body, _ = pick_sections(plan.get("new_setting") or "", ("主要人物",))
    if cast_body.strip():
        material.replace_block(wf.output_dir, "cast", cast_body,
                               note=f"由《{plan.get('source_title') or '参考书'}》改编生成")
        replaced.append("cast")

    # 基本信息：只覆盖模型明确给了值的字段，没给的保持用户原来的
    filled: dict[str, Any] = {}
    for k in INPUT_FIELDS:
        v = plan.get(k)
        if isinstance(v, str) and v.strip():
            setattr(wf.input, k, v.strip())
            filled[k] = v.strip()
    for k, cast in (("chapters", int), ("words_per_chapter", int)):
        v = plan.get(k)
        try:
            if v:
                setattr(wf.input, k, cast(v))
                filled[k] = cast(v)
        except Exception:
            pass
    # 章数/字数改过以后，总字数与分批边界要跟着重算，否则进度条会算错
    wf.input.total_words = max(500, wf.input.chapters * wf.input.words_per_chapter)
    wf.batch_end = min(wf.current_chapter + wf.input.batch_size - 1, wf.input.chapters)
    wf._save_project()
    wf._save_state()

    plan["applied"] = True
    plan["applied_at"] = _now()
    save_plan(wf.output_dir, plan)
    return {"replaced": replaced, "filled": filled, "plan": plan,
            "contract": {"changes": len(plan.get("changes") or []),
                         "direct_stages": ["背景", "卷规划", "细纲", "主笔", "润色", "审稿"],
                         "audit_stages": ["背景", "卷规划", "细纲", "润色"]}}
