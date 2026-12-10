"""项目素材箱：把蒸馏产物的几块素材**复制**进本项目目录，供各环节取用。

## 为什么是「复制」而不是「引用」

蒸馏任务是独立的，用户随时可以删掉它（历史列表里就有删除按钮）。如果创作
环节每次去读 `蒸馏/<书名>/` 里的文件，那么「删了蒸馏 = 正在写的书当场断粮」。
所以挂载那一刻就把内容抄一份进项目自己的 `素材/` 目录，之后两边再无关系。

代价是占磁盘（一本书的素材 2~30 万字，几百 KB），这个代价必须付。

## 为什么带 index.json

`素材/` 里的 md 用户可以随手改（比如把某个人物性格改成自己想要的）。
改完 `index.json` 里的 sha256 就对不上了 —— 界面据此提示「这一块被手动改过」，
并且**重新挂载时警告会覆盖你的修改**，不会闷声把你改的东西冲掉。

## 目录形态

    小说创作/<项目>/
      └── 素材/
            ├── index.json      ← 清单（来源、字数、sha256、挂载时间）
            ├── setting.md      ← 设定块
            ├── cast.md         ← 人物块
            ├── structure.md    ← 结构块
            ├── skin.md         ← 换皮指南
            ├── outline.md      ← 细纲块（人看的全量版）
            ├── outline.json    ← 细纲块（程序用的结构化版，逐章取用）
            └── style.md        ← 文风块
"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path

from ..distill import parts as P

MATERIAL_DIR = "素材"
INDEX_NAME = "index.json"
VERSION = 1

# 头部说明和正文的分界。用它而不是「第一个空行」：头部行数会随告警增减，
# 按空行切会在有告警时把 `> ⚠️ …` 当成正文，导致「被手改过」永远为真。
_BODY_MARK = "<!-- 素材正文 -->"


# ---------------------------------------------------------------- 路径与清单
def material_dir(project_dir: str | Path) -> Path:
    return Path(project_dir) / MATERIAL_DIR


def _index_path(project_dir: str | Path) -> Path:
    return material_dir(project_dir) / INDEX_NAME


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _body_sha(path: Path) -> str:
    """文件正文（剥掉挂载时加的头部）的 sha；读不到返回空串。"""
    try:
        cur = path.read_text(encoding="utf-8")
    except Exception:
        return ""
    body = cur.split(_BODY_MARK, 1)[1] if _BODY_MARK in cur else cur
    return _sha(body.strip())


def load_index(project_dir: str | Path) -> dict:
    """读清单。不存在或损坏时返回空壳，绝不抛异常 ——
    素材箱坏了不该让整本书打不开。"""
    f = _index_path(project_dir)
    if not f.exists():
        return {"version": VERSION, "source": {}, "blocks": {}, "mounted_at": ""}
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
    except Exception:
        return {"version": VERSION, "source": {}, "blocks": {}, "mounted_at": ""}
    if not isinstance(data, dict):
        return {"version": VERSION, "source": {}, "blocks": {}, "mounted_at": ""}
    data.setdefault("version", VERSION)
    data.setdefault("source", {})
    data.setdefault("blocks", {})
    data.setdefault("mounted_at", "")
    return data


def _save_index(project_dir: str | Path, idx: dict) -> None:
    d = material_dir(project_dir)
    d.mkdir(parents=True, exist_ok=True)
    _index_path(project_dir).write_text(
        json.dumps(idx, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------- 挂载
def mount(project_dir: str | Path, distill_dir: str | Path, *,
          keys: list[str] | None = None, job_id: str = "", title: str = "",
          merge: bool = False) -> dict:
    """把蒸馏目录的若干块复制进项目素材箱，返回新的清单。

    keys=None 表示全挂；传 [] 表示一个都不挂（等价于清空，但保留来源信息）。
    未知 key 会被忽略并记进 `ignored`，不抛异常 —— 前端传脏值不该让请求 500。

    ★ merge 决定「没列出来的块」怎么办，这个区别很重要：
      - merge=False（默认，界面勾选框用）：keys 是**完整目标状态**。
        没勾的块会被删掉 —— 用户取消勾选就该生效。
      - merge=True（补挂 / 单块刷新用）：只动 keys 里这几块，其余原样保留。
        没有这个，想补一份 style.json 就得把整箱重挂一遍，
        **改编生成的新素材会被原书素材冲掉**（2026-12-07 真机踩到，损失一整次改编）。
    """
    d = Path(distill_dir)
    if not d.exists():
        raise ValueError(f"蒸馏目录不存在：{d}")

    wanted = list(P.BLOCK_KEYS) if keys is None else [k for k in keys if k in P.BLOCK_BY_KEY]
    ignored = [k for k in (keys or []) if k not in P.BLOCK_BY_KEY]

    built = {p.key: p for p in P.build_parts(d)}
    mdir = material_dir(project_dir)
    mdir.mkdir(parents=True, exist_ok=True)

    old = load_index(project_dir)
    # 「被手改过」必须在覆盖**之前**判断：覆盖完文件就是原样了，比对不出来。
    edited_before = [
        k for k in wanted
        if (mdir / f"{k}.md").exists()
        and old.get("blocks", {}).get(k, {}).get("sha256")
        and _body_sha(mdir / f"{k}.md") != old["blocks"][k]["sha256"]
    ]
    blocks: dict[str, dict] = {}

    # 未挂载的块：如果之前挂过，删掉文件，避免「界面上没勾但提示词里还在用」。
    # merge=True 时整段跳过 —— 补挂一块不该把别的块连坐删掉。
    # ★ 删除和写入必须是两个循环：合在一起写，merge 时「跳过删除」会连带把写入也跳过。
    if not merge:
        for key in P.BLOCK_KEYS:
            if key not in wanted:
                for suffix in (".md", ".json"):
                    f = mdir / f"{key}{suffix}"
                    if f.exists():
                        f.unlink()

    for key in wanted:
        p = built[key]
        header = (f"# {p.name}\n\n"
                  f"> 来源：《{title or d.name}》蒸馏"
                  f"{'（' + '、'.join(p.sources) + '）' if p.sources else ''}"
                  f" ｜ 挂载于 {_now()[:10]}\n")
        for note in p.notes:
            header += f">\n> ⚠️ {note}\n"
        text = header + "\n" + _BODY_MARK + "\n\n" + p.content.strip() + "\n"
        (mdir / f"{key}.md").write_text(text, encoding="utf-8")

        entry = {
            "name": p.name,
            "file": f"{key}.md",
            "chars": len(p.content),
            "sha256": _sha(p.content.strip()),
            "sources": p.sources,
            "notes": p.notes,
        }

        # 文风另存一份量化目标：润色前要拿它给初稿做体检，光有文字描述没法比对
        if key == "style":
            stats = _style_stats_of(d)
            if not stats:
                # 老版本挂的（或蒸馏没存量化统计）：文字描述还在，但没法给初稿打分。
                # 必须说出来，否则用户以为「润色会自己对齐文风」，其实压根没体检。
                entry.setdefault("notes", []).append(
                    "这份蒸馏没带量化统计，文风只能靠文字描述约束，润色前不会做数字体检。")
            if stats:
                (mdir / "style.json").write_text(
                    json.dumps(stats, ensure_ascii=False, indent=1), encoding="utf-8")
                entry["targets"] = len(stats)

        # 细纲另存一份结构化数据：逐章取用要靠它，回解析 md 太脆
        if key == "outline":
            rows = P.load_outline_rows(d)
            if rows:
                (mdir / "outline.json").write_text(
                    json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
                entry["rows"] = len(rows)
                entry["bad_rows"] = sum(1 for r in rows if isinstance(r, dict) and r.get("error"))
        blocks[key] = entry

    if merge:
        for k, v in (old.get("blocks") or {}).items():
            if k not in blocks and (mdir / f"{k}.md").exists():
                blocks[k] = v

    idx = {
        "version": VERSION,
        "source": {
            "dir": str(d),
            "job_id": job_id or d.name,
            "title": title or d.name,
        },
        "blocks": blocks,
        "mounted_at": _now(),
        "ignored": ignored,
        # 记下「这次覆盖掉了哪些用户手改」——前端要弹提示，不能闷声冲掉
        "overwritten": edited_before,
    }
    _save_index(project_dir, idx)
    return idx


def _style_stats_of(distill_dir: Path) -> dict:
    """从蒸馏目录取量化统计（distillation.json 里的 style_profile.stats）。"""
    f = Path(distill_dir) / "distillation.json"
    if not f.exists():
        return {}
    try:
        raw = json.loads(f.read_text(encoding="utf-8"))
    except Exception:
        return {}
    prof = raw.get("style_profile") or {}
    stats = prof.get("stats") if isinstance(prof, dict) else None
    return stats if isinstance(stats, dict) else {}


def unmount(project_dir: str | Path, key: str) -> dict:
    """摘掉一块（删文件 + 从清单移除）。"""
    mdir = material_dir(project_dir)
    for suffix in (".md", ".json"):
        f = mdir / f"{key}{suffix}"
        if f.exists():
            f.unlink()
    idx = load_index(project_dir)
    idx.get("blocks", {}).pop(key, None)
    _save_index(project_dir, idx)
    return idx


def clear(project_dir: str | Path) -> dict:
    """清空整个素材箱（文件 + 清单）。"""
    mdir = material_dir(project_dir)
    if mdir.exists():
        for f in mdir.iterdir():
            if f.is_file():
                f.unlink()
    idx = {"version": VERSION, "source": {}, "blocks": {}, "mounted_at": ""}
    _save_index(project_dir, idx)
    return idx


def replace_block(project_dir: str | Path, key: str, content: str, *, note: str = "") -> dict:
    """用新内容替换一块（改编落地时用）。

    和 `mount` 的区别：mount 是从蒸馏目录抄，这里是从改编方案写。
    写进去以后这一块就归本项目所有了 —— 来源标记成「改编生成」，
    用户再想回到原书版本，只能重新挂载。

    没挂过的块也能这样写（等于「先有素材再有蒸馏」），不报错。
    """
    if key not in P.BLOCK_BY_KEY:
        raise ValueError(f"未知素材块：{key}")
    meta = P.BLOCK_BY_KEY[key]
    mdir = material_dir(project_dir)
    mdir.mkdir(parents=True, exist_ok=True)
    body = (content or "").strip()

    header = (f"# {meta['name']}\n\n"
              f"> {note or '本项目自己写的'} ｜ 更新于 {_now()[:10]}\n")
    (mdir / f"{key}.md").write_text(
        header + "\n" + _BODY_MARK + "\n\n" + body + "\n", encoding="utf-8")

    idx = load_index(project_dir)
    idx.setdefault("blocks", {})[key] = {
        "name": meta["name"],
        "file": f"{key}.md",
        "chars": len(body),
        "sha256": _sha(body),
        "sources": ["改编方案"],
        "notes": [],
        "adapted": True,
    }
    _save_index(project_dir, idx)
    return idx


# ---------------------------------------------------------------- 读
def _body(text: str) -> str:
    """剥掉挂载时加的头部说明，只留正文。

    头部是给人看的（来源、告警），塞进提示词纯属噪音；
    分界标记是 HTML 注释，模型看不懂也不该看。
    """
    return (text.split(_BODY_MARK, 1)[1] if _BODY_MARK in text else text).strip()


def read_block(project_dir: str | Path, key: str) -> str:
    """读一块的全文（含头部来源说明）。没挂载返回空串。"""
    f = material_dir(project_dir) / f"{key}.md"
    if not f.exists():
        return ""
    try:
        return f.read_text(encoding="utf-8")
    except Exception:
        return ""


def outline_rows(project_dir: str | Path) -> list[dict]:
    f = material_dir(project_dir) / "outline.json"
    if not f.exists():
        return []
    try:
        rows = json.loads(f.read_text(encoding="utf-8"))
    except Exception:
        return []
    return rows if isinstance(rows, list) else []


def outline_for_chapter(project_dir: str | Path, no: int) -> dict | None:
    """取参考书第 N 章的细纲。没有就返回 None（调用方要能接受 None）。"""
    for r in outline_rows(project_dir):
        if isinstance(r, dict) and int(r.get("no") or 0) == int(no):
            return r
    return None


def status(project_dir: str | Path) -> list[dict]:
    """给界面用：每一块的挂载状态 + 是否被手改过 + 有什么告警。"""
    idx = load_index(project_dir)
    mdir = material_dir(project_dir)
    out: list[dict] = []
    for meta in P.BLOCKS:
        key = meta["key"]
        entry = idx.get("blocks", {}).get(key) or {}
        mounted = bool(entry) and (mdir / f"{key}.md").exists()
        edited = mounted and _body_sha(mdir / f"{key}.md") != entry.get("sha256", "")
        out.append({
            "key": key,
            "name": meta["name"],
            "desc": meta["desc"],
            "eaten_by": meta["eaten_by"],
            "order": meta["order"],
            "mounted": mounted,
            "edited": edited,
            "chars": entry.get("chars", 0),
            "rows": entry.get("rows", 0),
            "bad_rows": entry.get("bad_rows", 0),
            "sources": entry.get("sources", []),
            "notes": entry.get("notes", []),
            "adapted": bool(entry.get("adapted")),
            "has_targets": key == "style" and (mdir / "style.json").exists(),
        })
    return out


def render_outline_row(row: dict, heading: str | None = None) -> str:
    """把一条细纲渲染成「换皮改写」时最好用的形态。

    刻意把**软骨架**和**表层**分成两摞并标明处置方式：
    软骨架（冲突/起承转合/情绪/钩子）换皮时保留，表层（时间地点/人名/换皮项）
    必须替换。写成两摞，模型不会把「主角叫渡边彻」和「主角想要什么」一起改掉。
    """
    if not row:
        return ""
    no = row.get("no", "?")
    lines = [heading or f"### 参考第 {no} 章 · {row.get('title') or '（无标题）'}"]
    if row.get("error"):
        lines.append(f"⚠️ 这一章的参考细纲生成失败（{row['error']}），需要你根据上下文自行补。")
        return "\n".join(lines)
    if row.get("function"):
        lines.append(f"- 本章功能：{row['function']}")
    lines.append("")
    lines.append("**【软骨架 · 必须保留】这一章为什么好看，全靠这几条**")
    if row.get("conflict"):
        lines.append(f"- 冲突：{row['conflict']}")
    beats = row.get("beats") or []
    if beats:
        lines.append("- 起承转合：")
        lines.extend(f"  - {b}" for b in beats)
    if row.get("emotion"):
        lines.append(f"- 情绪曲线：{row['emotion']}")
    if row.get("hook"):
        lines.append(f"- 结尾钩子：{row['hook']}")
    lines.append("")
    lines.append("**【表层 · 必须替换】这些是原书的皮，照抄就撞车**")
    if row.get("time_place"):
        lines.append(f"- 时间地点：{row['time_place']}")
    cast = row.get("cast") or []
    if cast:
        lines.append("- 出场人物：" + "、".join(str(c) for c in cast))
    skins = row.get("skins") or []
    if skins:
        lines.append("- 换皮项：" + "、".join(str(s) for s in skins))
    lines_ = row.get("lines") or []
    if lines_:
        lines.append("")
        lines.append("**【原书代表性台词 · 只用来体会语感，不要照抄】**")
        lines.extend(f"> {x}" for x in lines_)
    return "\n".join(lines)


def reference_outline_block(project_dir: str | Path, no: int, *, max_chars: int = 5000) -> str:
    """取参考书第 no 章的细纲，渲染成可塞进提示词的一块。

    细纲环节**一章一次**，所以这里只给一章。整本细纲一次给（300 章 90 万字）
    会直接把上下文撑爆，而且模型会跳到别的章去写。
    """
    row = outline_for_chapter(project_dir, no)
    if not row:
        return ""
    text = render_outline_row(row)
    if len(text) > max_chars:
        text = text[:max_chars] + "\n\n……（本章参考细纲过长，已截断）"
    idx = load_index(project_dir)
    title = (idx.get("source") or {}).get("title") or "参考书"
    return (f"\n\n===== 参考细纲：《{title}》第 {no} 章 =====\n"
            "【怎么用】下面这张表是原书的骨架。**软骨架照搬**（这是它好看的唯一原因），"
            "**表层全部换成新书的设定**。新书的本章必须做到同样的事、给出同样的情绪，"
            "但人物、地点、道具、称谓一个都不能留。\n\n" + text + "\n")


# ---------------------------------------------------------------- 文风体检
# 光把「对白占比不低于 16.6%」写进提示词是不够的 —— 实测模型会读、会点头、
# 然后照样写成 14.6%。所以润色之前先算一遍初稿的真实数字，
# 把「你差在哪」直接摆到它面前，比再说一遍规则有用得多。
#
# 容差带不在这里定义：统一走 style_stats.STYLE_BANDS。
# 两边各写一份的后果是「提示词要求 ≥16.6%、体检按 ≥14.2% 判合格」，
# 润色自以为达标、实际没达标 —— 这个坑踩过一次，别再踩第二次。


def style_targets(project_dir: str | Path) -> dict:
    """挂载时存下的参考书量化目标（素材/style.json）。"""
    f = material_dir(project_dir) / "style.json"
    if not f.exists():
        return {}
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def style_check(project_dir: str | Path, text: str) -> str:
    """给一段正文做文风体检，返回「差在哪」的提示；全部达标返回空串。

    为什么需要它：光把「对白占比不低于 16.6%」写进提示词，模型会读、会点头、
    然后照样写成 14.6%（2026-12-07 真机实测）。润色前先算出真实数字，
    把「你差在哪、差多少」摆到它面前，比再说一遍规则有用得多。

    没有量化目标（没挂文风块 / 老版本挂的）时返回空串 —— 绝不瞎猜一个标准。
    """
    targets = style_targets(project_dir)
    if not targets or not (text or "").strip():
        return ""
    from ..distill.style_stats import compute_stats, style_bands
    try:
        got = compute_stats(text)
    except Exception:
        return ""
    if not got:
        return ""

    bad: list[str] = []
    for b in style_bands(targets):
        cur = got.get(b["key"])
        if not isinstance(cur, (int, float)):
            continue
        if b["kind"] == "max":
            if cur > b["hi"]:
                bad.append(f"{b['label']} {cur:.1f}%（原文 {b['target']}%，上限 {b['hi']}%）"
                           "—— 长句多了就是 AI 腔，拆成短句")
        elif b["kind"] == "min":
            if cur < b["lo"]:
                bad.append(f"{b['label']} {cur:.1f}%（原文 {b['target']}%，下限 {b['lo']}%）"
                           "—— 太少了，把叙述改成人物开口说话")
        elif cur < b["lo"] or cur > b["hi"]:
            bad.append(f"{b['label']} {cur:.1f}%（原文 {b['target']}%，允许 {b['lo']}–{b['hi']}%）")
    if not bad:
        return ""
    return ("\n\n===== 本章初稿的文风体检（脚本实测，不是估计） =====\n"
            "下面这几项偏离了参考书的量化区间，**润色时必须拉回来**：\n"
            + "\n".join(f"- {x}" for x in bad)
            + "\n\n只能改写法，不能改剧情；字数仍须守住原来的上下限。\n")


# ---------------------------------------------------------------- 拼给提示词
# 每块在提示词里的压缩上限。超了就压，不压就把上下文烧穿。
_STEP_BUDGET = {
    "background": 24000,      # 设定 + 人物，一次性的，给足
    "outline": 30000,         # 结构块 + 细纲骨架表
    "chapter_outline": 9000,  # 只取本章那一条 + 人物，必须小
    "writer": 8000,           # 只有文风，必须小（每章都要塞）
    "polisher": 8000,
    "adapt": 40000,           # 改编一次吃全部，允许大
}


def block_for_step(project_dir: str | Path, step: str, function: str = "") -> str:
    """把某个环节该吃的块拼成一段可附加到 user prompt 的文本。

    压缩策略按块分：
      style   → 按**本章功能**检索维度（常驻四维 + 0~2 维专题），见 P.style_card
      outline → 大纲环节压成「一章一行」的骨架表；
                细纲环节**跳过**，改用 reference_outline_block(no) 逐章取
      其余    → 全文，超预算才按比例截断

    function 只有 writer / polisher 会传（取本章细纲的「本章功能」字段）。
    传空就是只给常驻四维——宁可按最保守的给，也不要乱给。
    """
    idx = load_index(project_dir)
    if not idx.get("blocks"):
        return ""
    budget = _STEP_BUDGET.get(step, 12000)
    chunks: list[str] = []

    for meta in P.BLOCKS:
        key = meta["key"]
        if step not in meta["eaten_by"]:
            continue
        if key == "outline" and step == "chapter_outline":
            continue                      # 逐章取，见 reference_outline_block
        raw = _body(read_block(project_dir, key))
        if not raw.strip():
            continue
        if key == "style":
            body = P.style_card(raw, function=function, max_chars=min(2800, budget))
            if not body.strip():
                # 卡片抽不出来（档案缺节/格式太乱）→ 退回旧的三节，宁可多给不要给空
                body = P.style_prompt(raw, max_chars=min(6000, budget))
        elif key == "outline":
            rows = outline_rows(project_dir)
            body = P.outline_skeleton(rows, max_chars=budget) if rows else raw
        else:
            body = raw
        chunks.append(f"===== 参考素材 · {meta['name']} =====\n{body.strip()}")

    if not chunks:
        return ""
    text = "\n\n".join(chunks)
    if len(text) > budget:
        text = text[:budget] + "\n\n……（参考素材过长，已截断）"
    src = idx.get("source") or {}
    head = f"\n\n===== 挂载的参考素材：《{src.get('title') or '未命名'}》 =====\n"
    return head + text + "\n"


def all_blocks_for_adapt(project_dir: str | Path, budget: int = 40000) -> str:
    """改编环节要看到全部素材（含换皮指南），这里不做按环节筛选。"""
    idx = load_index(project_dir)
    if not idx.get("blocks"):
        return ""
    chunks: list[str] = []
    for meta in P.BLOCKS:
        key = meta["key"]
        raw = _body(read_block(project_dir, key))
        if not raw.strip():
            continue
        if key == "style":
            body = P.style_prompt(raw, max_chars=4000)
        elif key == "outline":
            rows = outline_rows(project_dir)
            body = P.outline_skeleton(rows, max_chars=12000) if rows else raw
        else:
            body = raw
        chunks.append(f"===== 参考素材 · {meta['name']} =====\n{body.strip()}")
    text = "\n\n".join(chunks)
    if len(text) > budget:
        text = text[:budget] + "\n\n……（参考素材过长，已截断）"
    src = idx.get("source") or {}
    return (f"\n\n===== 挂载的参考素材：《{src.get('title') or '未命名'}》 =====\n"
            + text + "\n")
