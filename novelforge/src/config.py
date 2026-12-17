"""NovelForge 全局路径与角色配置。

存储策略（全部收在本工作区内，代码和数据同处一棵树，方便整体搬走/备份）：
    <novelforge>/                  代码根（本文件所在目录的上一级）
        ├── data/蒸馏/             知识蒸馏产物（每本书一个子目录）
        ├── data/小说创作/         小说创作产物（每部小说一个子目录）
        ├── data/.config/          设置、提示词覆盖、供应商存档、诊断日志
        ├── logs/                  服务运行日志
        └── src/ run.py            代码

路径可用环境变量覆盖（NOVELFORGE_HOME 指数据根，NOVELFORGE_CODE 指代码根）。
默认值写死成本仓库位置，是因为这份代码已经不在 ~/ 下了；换机器或整体挪目录时
设一个环境变量即可，不用改源码。
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

CODE_DIR = Path(os.environ.get("NOVELFORGE_CODE") or Path(__file__).resolve().parent.parent)
BASE_DIR = Path(os.environ.get("NOVELFORGE_HOME") or (CODE_DIR / "data"))
DISTILL_DIR = BASE_DIR / "蒸馏"
CREATION_DIR = BASE_DIR / "小说创作"
CONFIG_DIR = BASE_DIR / ".config"
LOG_DIR = Path(os.environ.get("NOVELFORGE_LOG") or (CODE_DIR / "logs"))
# 软删除的暂存区：删掉的项目先进这里，可一键还原，避免误删不可恢复
TRASH_DIR = BASE_DIR / ".trash"
SETTINGS_FILE = CONFIG_DIR / "settings.json"
API_LOG_FILE = CONFIG_DIR / "api_log.jsonl"
# 用户可改的创作环节提示词（只存被改过的环节，没改的回退代码默认）
PROMPTS_FILE = CONFIG_DIR / "prompts.json"

# 创作角色（复用 NovelFlow 多角色分工；distiller 为蒸馏专用，可独立配模型）
ROLES = [
    "default",
    "background",
    "outline",
    "chapter_outline",
    "writer",
    "polisher",
    "continuity",
    "archiver",
    "distiller",
    "reviewer",
]

# 角色中文名（用于 UI 展示）
ROLE_LABELS = {
    "default": "默认（其余角色继承）",
    "background": "🌍 背景设计",
    "outline": "🗺️ 卷规划",
    "chapter_outline": "📑 章节细纲",
    "writer": "✒️ 主笔创作",
    "polisher": "✨ 润色修改",
    "continuity": "🔗 连续性记忆",
    "archiver": "📦 自动归档",
    "distiller": "📚 知识蒸馏",
    "reviewer": "🔍 机器审稿",
}

DEFAULT_SETTINGS: dict[str, dict[str, Any]] = {
    "default": {
        "api_key": "",
        "base_url": "https://api.openai.com/v1",
        "model": "gpt-4o-mini",
        "temperature": 0.8,
        "max_tokens": 8192,
        "auto_tokens": True,
        "reasoning_effort": "auto",
        "timeout": 300,
        "transport": "httpx",
        "impersonate": "chrome124",
        "user_agent": "",
        "proxy_url": "",
        "retries": 2,
    },
    # 蒸馏需要长上下文、稳输出，默认偏低温度
    "distiller": {"temperature": 0.3, "max_tokens": 8192},
    "background": {"temperature": 0.8, "max_tokens": 8192},
    "outline": {"temperature": 0.7, "max_tokens": 8192},
    "chapter_outline": {"temperature": 0.7, "max_tokens": 8192},
    "writer": {"temperature": 0.9, "max_tokens": 8192},
    "polisher": {"temperature": 0.6, "max_tokens": 8192},
    "continuity": {"temperature": 0.3, "max_tokens": 4096},
    "archiver": {"temperature": 0.5, "max_tokens": 4096},
    # R4 机器审稿：低温、短输出（分级清单不是长文）
    "reviewer": {"temperature": 0.2, "max_tokens": 2048},
}


def ensure_dirs() -> None:
    for d in (BASE_DIR, DISTILL_DIR, CREATION_DIR, CONFIG_DIR, TRASH_DIR, LOG_DIR):
        d.mkdir(parents=True, exist_ok=True)


def slugify(name: str, fallback: str = "untitled") -> str:
    raw = (name or "").strip()
    if not raw:
        raw = fallback
    # 保留中文，替换非法字符
    # （旧版这里写成 " _-（）()全角"，「全」「角」二字是残留笔误，会污染目录名）
    safe = "".join(ch if ch.isalnum() or ch in " _-（）()" else "_" for ch in raw)
    safe = safe.strip(" _-")[:60] or fallback
    return safe
