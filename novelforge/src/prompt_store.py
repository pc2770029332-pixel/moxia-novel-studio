"""统一提示词存储层：创作 + 蒸馏，所有环节的 system / user 都可查看、可修改。

为什么要单独抽一层
------------------
创作和蒸馏的出厂提示词原本分别躺在 ``creation/prompts.py`` 和 ``distill/prompts.py``
里，两边都需要支持用户改写。如果各自做一套，就会出现两条加载路径、两个 json 文件、
两套 API，改一处忘一处。

所以这里只保留**存储与替换逻辑**，两个常量模块退化成纯字符串仓库（谁也不 import 谁，
避免循环依赖）：

    creation/prompts.py ─┐
                         ├─> prompt_store.py ─> creation/engine.py
    distill/prompts.py  ─┘                   └─> distill/engine.py

设计要点
--------
- ``DEFAULTS`` 是出厂提示词；用户改过的落到磁盘 ``prompts.json``（只存改过的环节，
  没改的自动回退默认），这样升级内置提示词不会把用户的修改冲掉、反过来也不会。
- 运行时从内存 ``_store`` 取，改完**即时生效**，正在跑的项目下一步就用新提示词。
- 变量替换用 :func:`safe_format` 而不是 ``str.format``：用户自由改写时很容易漏写
  ``{xxx}``，``str.format`` 会直接抛 ``KeyError`` 把整章生成搞崩；这里让未知占位符
  保持字面量，宁可提示词不完美，也不让创作中断。
"""

from __future__ import annotations

import json as _json
import re as _re
import threading as _threading
from pathlib import Path as _Path

from .creation import prompts as _c
from .distill import prompts as _d

# 分组：一组 = 一条流水线
GROUPS: tuple[str, ...] = ("creation", "distill")

GROUP_LABELS: dict[str, str] = {
    "creation": "小说创作",
    "distill": "知识蒸馏",
}


def _build_defaults() -> dict[str, dict[str, dict[str, str]]]:
    """按分组收集出厂提示词。

    蒸馏的「总览」用的是成稿同一条 system 提示词（原本代码里就是这么写的），
    这里照样拆成独立环节，用户想单独调总览语气时能改，不想改就两边一致。
    """
    return {
        "creation": {
            "background":      {"system": _c.BACKGROUND_SYSTEM,      "user": _c.BACKGROUND_USER},
            "outline":         {"system": _c.OUTLINE_SYSTEM,         "user": _c.OUTLINE_USER},
            "chapter_outline": {"system": _c.CHAPTER_OUTLINE_SYSTEM, "user": _c.CHAPTER_OUTLINE_USER},
            "writer":          {"system": _c.WRITER_SYSTEM,          "user": _c.WRITER_USER},
            "polisher":        {"system": _c.POLISHER_SYSTEM,        "user": _c.POLISHER_USER},
            "continuity":      {"system": _c.CONTINUITY_SYSTEM,      "user": _c.CONTINUITY_USER},
            "archiver":        {"system": _c.ARCHIVER_SYSTEM,        "user": _c.ARCHIVER_USER},
            "review":          {"system": _c.REVIEW_SYSTEM,          "user": _c.REVIEW_USER},
            # 改编三连：把参考书改成自己的书。拆三步是因为一次产出太多必被截断。
            "adapt_plan":      {"system": _c.ADAPT_PLAN_SYSTEM,      "user": _c.ADAPT_PLAN_USER},
            "adapt_setting":   {"system": _c.ADAPT_SETTING_SYSTEM,   "user": _c.ADAPT_SETTING_USER},
            "adapt_structure": {"system": _c.ADAPT_STRUCTURE_SYSTEM, "user": _c.ADAPT_STRUCTURE_USER},
        },
        "distill": {
            "extract":  {"system": _d.EXTRACT_SYSTEM,  "user": _d.EXTRACT_USER},
            "merge":    {"system": _d.MERGE_SYSTEM,    "user": _d.MERGE_USER},
            "finalize": {"system": _d.FINALIZE_SYSTEM, "user": _d.FINALIZE_USER},
            "overview": {"system": _d.FINALIZE_SYSTEM, "user": _d.OVERVIEW_USER},
            "digest_cast":  {"system": _d.DIGEST_CAST_SYSTEM,  "user": _d.DIGEST_CAST_USER},
            "digest_world": {"system": _d.DIGEST_WORLD_SYSTEM, "user": _d.DIGEST_WORLD_USER},
            "chapter_outline": {"system": _d.CHAPTER_OUTLINE_SYSTEM, "user": _d.CHAPTER_OUTLINE_USER},
            "style":    {"system": _d.STYLE_SYSTEM,    "user": _d.STYLE_USER},
        },
    }


DEFAULTS: dict[str, dict[str, dict[str, str]]] = _build_defaults()

# 前端展示用的中文环节名
LABELS: dict[str, dict[str, str]] = {
    "creation": {
        "background": "背景设定",
        "outline": "卷规划",
        "chapter_outline": "章节细纲",
        "writer": "主笔写作",
        "polisher": "润色修改",
        "continuity": "连续性记忆",
        "archiver": "作品归档",
        "review": "机器审稿",
        "adapt_plan": "改编·方案",
        "adapt_setting": "改编·设定人物",
        "adapt_structure": "改编·主线结构",
    },
    "distill": {
        "extract": "逐块抽取",
        "merge": "实体去重",
        "finalize": "卡片成稿",
        "overview": "总览导读",
        "digest_cast": "总纲·人物篇",
        "digest_world": "总纲·世界篇",
        "chapter_outline": "章节细纲",
        "style": "文风档案",
    },
}

# 每个环节 user 提示词实际会填进去的占位符（仅用于界面提示，运行时不强制）
VARS: dict[str, dict[str, list[str]]] = {
    "creation": {
        # 这份清单必须和 engine.py 里每个 prompts.user(...) 实际传的键**逐字一致**：
        # 少写一个 → 模板里写了这个占位符会被判定成 unknown（误报）；
        # 多写一个 → 模板漏掉了它却不会提示（漏传递没报警）。改调用处就回来改这里。
        "background":      ["title", "genre", "theme", "premise", "audience", "extra",
                            "style", "pov", "taboo", "reference", "cards"],
        "outline":         ["title", "genre", "theme", "premise", "audience", "extra",
                            "chapters", "volume_no", "volumes", "start_chapter", "end_chapter",
                            "total_words", "words_per_chapter", "background", "previous_outline",
                            "style", "pov", "taboo", "reference"],
        "chapter_outline": ["title", "volume_no", "start_chapter", "end_chapter",
                            "background", "volume_plan", "continuity",
                            "style", "pov", "taboo", "reference", "cards"],
        "writer":          ["title", "genre", "theme", "premise", "audience", "extra", "chapter_no",
                            "words_per_chapter", "background", "chapter_outline",
                            "previous_summary", "continuity",
                            "style", "pov", "taboo", "reference", "cards"],
        "polisher":        ["title", "chapter_no", "background", "chapter_outline", "draft",
                            "orig_chars", "min_chars", "max_chars",
                            "style", "pov", "taboo", "reference", "cards"],
        "continuity":      ["chapter_no", "previous_memory", "chapter"],
        "archiver":        ["title", "genre", "theme", "chapters",
                            "background", "outline", "chapter_previews"],
        "review":          ["angle", "title", "chapter_no", "words_per_chapter", "actual_chars",
                            "chapter_outline", "body", "machine_notes"],
        "adapt_plan":      ["opinions", "chapters", "words_per_chapter", "total_words", "material"],
        "adapt_setting":   ["title", "plan", "setting", "cast", "skin"],
        "adapt_structure": ["title", "chapters", "words_per_chapter", "plan", "structure", "skin"],
    },
    "distill": {
        "extract":  ["title", "depth", "marker", "chunk"],
        "merge":    ["n_items", "items", "candidates"],
        "finalize": ["category", "title", "content"],
        "overview": ["title", "depth", "n_chars", "n_events", "n_world", "n_themes", "preview"],
        "digest_cast":  ["title", "n_chars", "n_events", "characters", "events"],
        "digest_world": ["title", "n_world", "n_events", "world", "events"],
        "chapter_outline": ["title", "count", "start_no", "cast", "chapters_text"],
        "style":    ["title", "stats", "constraints", "samples"],
    },
}


# ---------------------------------------------------------------- 变量替换

_VAR = _re.compile(r"\{(\w+)\}")


def _var_repl(vars_: dict) -> "callable":
    def _sub(m):
        key = m.group(1)
        return str(vars_[key]) if key in vars_ else m.group(0)
    return _sub


def lint(group: str, step: str, template: str, part: str = "user") -> dict[str, list[str]]:
    """检查一段提示词模板的占位符用法，返回两类问题（都不阻断保存）。

    为什么要有这个：``safe_format`` 是容错的——写错变量名不会报错，``{chapter_noo}``
    会原样喂给模型，模型只能猜。同样，删掉 ``{background}`` 也不会报错，但主笔
    从此就看不到世界观设定，写出来的东西会慢慢跑偏。这两种「静默降级」在跑通
    一次之前完全看不出来，所以保存时就把它们指出来。

    - ``unknown``：模板里有、但这个环节根本不提供的占位符（拼错 / 抄错了环节）
    - ``missing``：这个环节会提供、但模板里没用到的占位符（信息没传给模型）
    """
    known = list(VARS.get(group, {}).get(step) or [])
    used = {m.group(1) for m in _VAR.finditer(template or "")}
    # system 提示词按设计就不带占位符（那是角色设定，不是这一段的具体材料），
    # 对它报 missing 只会制造噪音。只有 user 模板才需要「提供的变量是否用上了」。
    missing = [] if part == "system" else [v for v in known if v not in used]
    return {"unknown": sorted(used - set(known)), "missing": missing}


def safe_format(template: str, **vars) -> str:
    """宽容的占位符替换：只替换已知变量，其余 ``{xxx}`` 原样保留。

    和 ``str.format`` 的区别：``str.format`` 遇到模板里有、参数里没有的 ``{x}``
    会直接抛 ``KeyError``。用户自由改提示词时漏写占位符太常见了，让整章生成失败
    完全不划算。这里保持字面量，最多是提示词效果差一点。

    另外正则只认 ``{单词}``，所以提示词里那些 JSON 示例（``{"name": ...}``）
    不会被误当成占位符吃掉。
    """
    if not vars:
        return template
    return _VAR.sub(_var_repl(vars), template)


# ---------------------------------------------------------------- 存储

def _blank_store() -> dict[str, dict[str, dict[str, str]]]:
    return {g: {s: dict(v) for s, v in DEFAULTS[g].items()} for g in GROUPS}


_store: dict[str, dict[str, dict[str, str]]] = _blank_store()
_store_path: str | None = None
# 必须是可重入锁：save() / reset() 在持有锁的情况下调用 _persist()，
# 而 _persist() 自己也要上锁读 _store。用普通 Lock 会当场死锁
# （保存一个提示词就卡住整个服务，很难查）。
_lock = _threading.RLock()


def _normalize_disk(data) -> dict[str, dict[str, dict[str, str]]]:
    """把磁盘内容整理成 {group: {step: {system, user}}}，顺手兼容旧格式。

    两种长相：
        新版（创作 + 蒸馏）  {"creation": {"writer": {...}}, "distill": {"extract": {...}}}
        旧版（只有创作一组）  {"writer": {...}, "polisher": {...}}

    注意不能用「顶层 key 是不是分组名」这一条来判定 —— 新版顶层本来就是分组名，
    那样判会把它当成旧版再包一层，结果一个环节都加载不上。
    """
    if not isinstance(data, dict):
        return {}
    keys = set(data)

    # 新版：顶层全是分组名，且每个值都是环节字典
    if keys and keys <= set(GROUPS) and all(isinstance(v, dict) for v in data.values()):
        return {g: v for g, v in data.items() if g in DEFAULTS}

    # 旧版：顶层直接是创作组的环节名
    if keys & {s for g in GROUPS for s in DEFAULTS[g]}:
        flat = {k: v for k, v in data.items()
                if k in DEFAULTS["creation"] and isinstance(v, dict)}
        return {"creation": flat} if flat else {}

    return {}


def load_prompts(path) -> None:
    """从磁盘加载被改过的提示词，覆盖到内存（缺失的环节回退出厂默认）。"""
    global _store_path
    _store_path = str(path)
    p = path if hasattr(path, "exists") else _Path(str(path))

    overrides: dict[str, dict[str, dict[str, str]]] = {g: {} for g in GROUPS}
    if p and p.exists():
        try:
            data = _json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            data = None
        for group, steps in _normalize_disk(data).items():
            for step, val in steps.items():
                if not isinstance(val, dict) or step not in DEFAULTS[group]:
                    continue
                dflt = DEFAULTS[group][step]
                if group == "distill" and step == "merge":
                    user_template = str(val.get("user", dflt["user"]))
                    if "{state}" in user_template or "{batch}" in user_template:
                        # The old full-state merge contract cannot be safely adapted
                        # to candidate IDs. Fall back to the new contract instead of
                        # sending literal, unfilled placeholders to the model.
                        print("忽略了旧版「滚动合并」提示词，已使用新版实体去重提示词")
                        continue
                overrides[group][step] = {
                    "system": str(val.get("system", dflt["system"])),
                    "user": str(val.get("user", dflt["user"])),
                }

    with _lock:
        merged = _blank_store()
        for group in GROUPS:
            merged[group].update(overrides.get(group, {}))
        _store.clear()
        _store.update(merged)


def _persist() -> None:
    """只落盘「被改过的环节」，没改过的不写 —— 出厂提示词以后优化了用户能直接受益。"""
    if not _store_path:
        return
    with _lock:
        dirty: dict[str, dict[str, dict[str, str]]] = {}
        for group in GROUPS:
            for step, cur in _store[group].items():
                dflt = DEFAULTS[group][step]
                if cur["system"] != dflt["system"] or cur["user"] != dflt["user"]:
                    dirty.setdefault(group, {})[step] = dict(cur)
    try:
        p = _Path(_store_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        from .storage import write_text as _write_text
        _write_text(p, _json.dumps(dirty, ensure_ascii=False, indent=2))
    except Exception:
        pass


# ---------------------------------------------------------------- 读取

def system(step: str, group: str = "creation") -> str:
    dflt = DEFAULTS.get(group, {}).get(step) or {"system": ""}
    return _store.get(group, {}).get(step, dflt)["system"]


def user(step: str, group: str = "creation", **vars) -> str:
    dflt = DEFAULTS.get(group, {}).get(step) or {"user": ""}
    return safe_format(_store.get(group, {}).get(step, dflt)["user"], **vars)


def user_template(step: str, group: str = "creation") -> str:
    """取 user 提示词的**原始模板**（占位符不替换）。

    排查问题时需要看到「当时用的模板到底长什么样」，拿渲染后的文本反而看不出
    哪一处变量被填成了什么、哪一处漏了。
    """
    dflt = DEFAULTS.get(group, {}).get(step) or {"user": ""}
    return _store.get(group, {}).get(step, dflt)["user"]


def continue_hint(partial: str) -> str:
    """主笔续写的提示片段（生成中断恢复时拼到 user 后面）。"""
    return safe_format(_c.WRITER_CONTINUE_HINT, partial=partial)


def get_all(group: str | None = None) -> dict:
    """返回所有环节：当前生效值 + 默认值 + 是否被改过。供前端展示。

    传 group 只返回该组；不传返回 {group: {step: {...}}}。
    """
    out: dict = {}
    with _lock:
        for g in (GROUPS if group is None else (group,)):
            if g not in DEFAULTS:
                continue
            out[g] = {}
            for step, dflt in DEFAULTS[g].items():
                cur = _store[g].get(step, dflt)
                out[g][step] = {
                    "system": cur["system"], "user": cur["user"],
                    "default_system": dflt["system"], "default_user": dflt["user"],
                    "overridden": cur["system"] != dflt["system"] or cur["user"] != dflt["user"],
                    "label": LABELS[g].get(step, step),
                    "vars": VARS[g].get(step, []),
                }
    return out if group is None else out.get(group, {})


# ---------------------------------------------------------------- 写入

def save(group: str, step: str, system_text: str, user_text: str) -> None:
    """保存某个环节的用户修改（整段覆盖，允许用户自由重写）。"""
    if group not in DEFAULTS:
        raise KeyError(f"未知的流水线：{group}")
    if step not in DEFAULTS[group]:
        raise KeyError(f"未知的环节：{group}/{step}")
    with _lock:
        _store[group][step] = {"system": system_text, "user": user_text}
        _persist()


def reset(group: str | None = None, step: str | None = None) -> None:
    """回退出厂默认：只给 group 回退整组，两个都 None 回退全部。"""
    with _lock:
        if group is None:
            _store.clear()
            _store.update(_blank_store())
        elif group in DEFAULTS:
            if step is None:
                _store[group] = {s: dict(v) for s, v in DEFAULTS[group].items()}
            elif step in DEFAULTS[group]:
                _store[group][step] = dict(DEFAULTS[group][step])
        _persist()
