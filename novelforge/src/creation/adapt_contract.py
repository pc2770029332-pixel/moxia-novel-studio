"""已采用改编的原始依据。每环直接读，不依赖模型逐级转述。

兼容旧方案：稳定编号由原清单顺序产生，无需重新生成或迁移用户作品。
"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from . import material

STEPS = {"background", "outline", "chapter_outline", "writer", "polisher", "review"}
AUDITED_STEPS = {"background", "outline", "chapter_outline", "polisher"}


def load(project_dir: str | Path) -> dict | None:
    path = Path(project_dir) / "改编" / "改编方案.json"
    if not path.exists():
        return None
    # 存在的损坏文件不能静默降级成“没有改编”。
    try:
        plan = json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, OSError) as exc:
        raise ValueError("改编方案文件无法读取，请先恢复方案，避免按原书继续创作") from exc
    return plan if isinstance(plan, dict) and plan.get("applied") else None


def decisions(plan: dict) -> list[dict]:
    return [{"id": f"A{i:02d}", "kind": str(c.get("kind") or "改动"),
             "to": str(c.get("to") or ""), "impact": str(c.get("impact") or "")}
            for i, c in enumerate(plan.get("changes") or [], 1) if isinstance(c, dict)]


def fingerprint(plan: dict) -> str:
    return hashlib.sha256(json.dumps(plan, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]


def fixed_names(plan: dict) -> list[str]:
    """找出作者原话明确给出的机构/地名；这些是事实，不应被“换皮”重命名。"""
    source = str(plan.get("opinions") or "")
    values: list[str] = []
    suffix = r"(?:市|省|学院|大学|中学|高中|水库|山|一中|二中)"
    for quoted in re.findall(r"[“\"]([^”\"]{2,32})[”\"]", source):
        if re.fullmatch(rf"[\u3400-\u9fffA-Za-z0-9·]+{suffix}", quoted):
            values.append(quoted)
    # “另有 X、Y、Z 作为……”一类用户明确给出的实体清单。
    for match in re.finditer(r"(?:另有|分别为|分别是|包括)([^。；\n]+?)(?:作为|用于|构成|。|；|\n|$)", source):
        for item in re.split(r"[、，,和及]", match.group(1)):
            item = item.strip(" ：:（()）")
            item = re.sub(r"^(?:本地|当地|还有|以及)", "", item)
            if re.fullmatch(rf"[\u3400-\u9fffA-Za-z0-9·]+{suffix}", item):
                values.append(item)
    return list(dict.fromkeys(values))


def block(project_dir: str | Path, step: str, latest: dict | None = None) -> str:
    if step not in STEPS:
        return ""
    plan = load(project_dir)
    if not plan:
        return ""
    chunks = ["===== 本书已采用的改编约束（每环直接读取的原始依据） =====",
              "优先级：作者当前信息与设定卡片 > 作者原始改编要求 > 已采用决定 > 新书素材 > 原书示例。"
              "原书中被撤销的动机、人物、规则和事件不得以‘保留骨架’为由恢复。"
              "这不是重新设计方案：只整理和补充，不得改写已经指定的数值、人物关系、时间和能力。"
              "当前篇幅与旧方案章数不同，以当前篇幅为准调整分段，保留作者决定，不硬套原书同章号。"
              "改动的‘连带影响’是提醒后续注意的清单，不等于必须在每一份产物里展开成全量表格、逐周台账或逐章场景。"
              "明确给出的专名、地点、人物、数值与词条触发规则都是硬事实；不得拿方案摘要、推断或原书材料替换它们。"
              "原书文风示例不能提供新书人物、地名、系统规则或情节事实。"]
    if latest:
        chunks += ["【作者当前信息】", json.dumps(latest, ensure_ascii=False)]
    chunks += ["【AUTHOR：作者完整改编要求，不能被方案摘要代替】", str(plan.get("opinions") or "（见已采用决定）"),
               "【作者原话中的固定专名（逐字保留，不得改名）】",
               "、".join(fixed_names(plan)) or "（未检出机构/地名专名）",
               "【逐条决定；连带落实仅供未来相关环节调用，不要求本产物展开全部后续工作】"]
    for item in decisions(plan):
        chunks += [f"[{item['id']}] {item['kind']}决定（硬约束）：{item['to']}",
                   f"后续关注提示（不是当前环节必须展开的清单）：{item['impact']}"]
    if plan.get("cut"):
        chunks += ["【明确删除／合并的内容】", json.dumps(plan["cut"], ensure_ascii=False)]
    # 用素材箱的当前正文，尊重应用后作者的手动修订。没有素材时不掩盖丢失。
    for key in ("setting", "structure"):
        raw = material.read_block(project_dir, key)
        if not raw.strip():
            raise ValueError(f"已采用改编的 {key} 素材缺失，请先恢复素材")
        chunks += [f"【已确认新书{'设定与人物' if key == 'setting' else '主线结构'}】", material._body(raw)]
    chunks += ["【本环执行】背景保留既定人物和规则；卷规划按新结构排因果，但不编排全书每一周全部三个词条；"
               "只写本卷会实际触及的关键刷新，尚未排定的后续词条留给对应卷规划。"
               "细纲写出本批改动的具体事件和后果；"
               "正文用人物行动落实，不要把清单编号或核对报告写进小说；审稿逐条检查本章适用决定。"
               "将来才发生的事件不提前塞入本章，但不得写出与其冲突的设定。"]
    return "\n\n" + "\n".join(chunks) + "\n"


def validate_audit(raw: str, plan: dict, output: str) -> dict:
    """审查不能漏编号；引文是证据质量提示，不能因格式小错丢掉真实冲突。"""
    try:
        report = json.loads(raw)
    except ValueError as exc:
        raise ValueError("改编核对未返回有效 JSON，尚未通过核对") from exc
    wanted = {"AUTHOR", *(c["id"] for c in decisions(plan))}
    checks = report.get("checks") if isinstance(report, dict) else None
    if not isinstance(checks, list) or len(checks) != len(wanted):
        raise ValueError("改编核对未覆盖全部决定，尚未通过核对")
    seen = set()
    citation_issues = []
    for item in checks:
        if not isinstance(item, dict) or item.get("id") not in wanted or item["id"] in seen:
            raise ValueError("改编核对编号缺失或重复，尚未通过核对")
        seen.add(item["id"])
        status = item.get("status")
        if status not in {"ok", "not_applicable", "violation"}:
            raise ValueError("改编核对状态无效，尚未通过核对")
        quote = str(item.get("evidence") or "").strip()
        if status == "ok" and (not quote or quote not in output):
            item["evidence_verified"] = False
            citation_issues.append(item["id"])
        else:
            item["evidence_verified"] = bool(quote and quote in output)
        if status in {"not_applicable", "violation"} and not str(item.get("reason") or "").strip():
            raise ValueError(f"改编核对 {item['id']} 缺少理由")
        if item["id"] == "AUTHOR" and status == "not_applicable":
            raise ValueError("作者原始要求不能全部标记为不适用")
    report["citation_issues"] = citation_issues
    # 格式化证据不够准确时仍保留核对结论。真正是否放行由逐条 violation 决定；
    # 否则模型只是引文多改了一个字就会把已发现的时间线冲突挡在自动修订之前。
    report["passed"] = not any(c["status"] == "violation" for c in checks)
    return report


def replace_sections(source: str, raw_patch: str) -> str:
    """用模型给出的局部小节替换原文，未涉及部分逐字保留。"""
    try:
        patch = json.loads(raw_patch)
    except ValueError as exc:
        raise ValueError("局部修订不是有效 JSON") from exc
    rows = patch.get("replacements") if isinstance(patch, dict) else None
    if not isinstance(rows, list) or not rows:
        raise ValueError("局部修订没有提供小节替换内容")
    lines = source.splitlines(keepends=True)
    headings = []
    for i, line in enumerate(lines):
        m = re.match(r"^(#{1,6})\s+(.+?)\s*#*\s*(?:\r?\n)?$", line)
        if m:
            headings.append((i, len(m.group(1)), m.group(2).strip()))
    selected = []
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("局部修订项不是对象")
        heading = str(row.get("heading") or "").strip()
        content = str(row.get("content") or "").strip()
        if not heading or not content or heading in seen:
            raise ValueError("局部修订标题缺失、内容为空或标题重复")
        seen.add(heading)
        matches = [(n, h, title) for n, h, title in headings if title == heading.lstrip("# ").strip()]
        if len(matches) != 1:
            raise ValueError(f"局部修订标题在原文中必须唯一存在：{heading}")
        start, depth, _ = matches[0]
        end = len(lines)
        for n, h, _ in headings:
            if n > start and h <= depth:
                end = n
                break
        rendered = content.splitlines()
        expected_title = heading.lstrip("# ").strip()
        if not rendered or not re.match(r"^#{1,6}\s+", rendered[0]) or rendered[0].lstrip("# ").strip() != expected_title:
            raise ValueError(f"修订内容必须以原小节标题开头：{heading}")
        selected.append((start, end, "\n".join(rendered).rstrip() + "\n"))
    for start, end, replacement in sorted(selected, reverse=True):
        lines[start:end] = [replacement]
    return "".join(lines)
