"""任务输出预算。Token 是单次输出额度，不是模型的上下文容量。

不维护猜测出来的模型容量表；端点明确返回限制时由客户端降低预算。
中文长章按较保守的 1.8 token/字预留，另留推理与格式余量。
"""
from __future__ import annotations

import math

TASK_TOKENS = {
    "default": 8192, "test": 1024, "background": 12288,
    "outline": 10240, "chapter_outline": 9216,
    "writer": 8192, "polisher": 8192, "continuity": 6144,
    "archiver": 6144, "reviewer": 4096, "review": 4096,
    "adapt_plan": 12288, "adapt_setting": 16384,
    "adapt_structure": 12288, "adapt_audit": 8192, "adapt_repair": 12288,
    "distiller": 16384,
}


def recommended_tokens(role: str, target_chars: int = 0, span: int = 1) -> int:
    if role in {"writer", "polisher"} and target_chars:
        return min(49152, max(8192, math.ceil((target_chars * 1.8 + 4096) / 1024) * 1024))
    if role == "chapter_outline":
        return min(32768, max(6144, 3072 * max(1, span)))
    return TASK_TOKENS.get(role, 16384)
