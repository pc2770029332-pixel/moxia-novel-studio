"""平台口径表（A1）：发布平台的字数区间、章数口径、封面尺寸。

来源：oh-story-claudecode（story-long-write / story-cover）与主流网文平台
公开的作者后台规则。NovelForge 用它做两件事：
  1. /api/platforms 提供给 create 页 —— 选平台后自动算推荐章数、字数档位；
  2. 封面工具（tools/cover.py）按平台给默认尺寸。

注意：规则会随平台改版漂移，这张表只是「开书时的默认值」，
不是发布规范；作者以平台后台实时说明为准。
"""

from __future__ import annotations

# 每个平台的口径。
# words: 每章字数（推荐区间 + 默认值）；golden3: 黄金三章的留存考核点；
# cover: 封面像素（宽, 高）；note: 一句话口径提醒。
PLATFORMS: dict[str, dict] = {
    "fanqie": {
        "label": "番茄",
        "words": {"min": 2000, "max": 2500, "default": 2200},
        "golden3": "前三章每章都要有独立事件+钩子，第 3 章末必须出第一个小高潮；读者在读率是核心指标",
        "cover": (600, 800),
        "note": "免费阅读口径：看在读率与完读率，章节末钩子权重高于字数",
    },
    "qimao": {
        "label": "七猫",
        "words": {"min": 2000, "max": 2400, "default": 2150},
        "golden3": "前三章必须立住主角+金手指，第 1 章末出冲突、第 3 章末出爽点",
        "cover": (600, 800),
        "note": "免费阅读口径：看热度值；节奏比起点更快",
    },
    "qidian": {
        "label": "起点",
        "words": {"min": 2800, "max": 3500, "default": 3000},
        "golden3": "第 1 章立人设、第 2 章出金手指、第 3 章首战/首个爽点；签约前编辑只看前三章",
        "cover": (600, 800),
        "note": "付费阅读口径：看付费榜与总推荐，单章信息量要求高于免费平台",
    },
    "jjwxc": {
        "label": "晋江",
        "words": {"min": 2800, "max": 3500, "default": 3000},
        "golden3": "前三章立 CP 感/核心矛盾，文案与前三章共同决定收藏；看收藏+营养液+积分",
        "cover": (200, 280),
        "note": "女频为主：文案权重极高；封面尺寸 5:7 与其他平台不同",
    },
    "ciweimao": {
        "label": "刺猬猫",
        "words": {"min": 2500, "max": 3000, "default": 2800},
        "golden3": "前三章突出脑洞设定的新奇感，二次元向读者对设定浓度敏感",
        "cover": (600, 800),
        "note": "二次元/脑洞向：设定浓度与梗密度优先",
    },
}

DEFAULT_PLATFORM = "fanqie"


def platform_label(key: str) -> str:
    p = PLATFORMS.get(key)
    return p["label"] if p else key


def recommend_chapters(total_words: int, words_per_chapter: int) -> int:
    """按总字数与每章字数算章数（向上取整，最少 1 章）。"""
    if words_per_chapter <= 0:
        return 1
    return max(1, -(-total_words // words_per_chapter))


def clamp_words_per_chapter(platform: str, words: int) -> int:
    """把作者填的每章字数夹回平台区间内。未知平台原样返回。"""
    p = PLATFORMS.get(platform)
    if not p:
        return words
    return max(p["words"]["min"], min(p["words"]["max"], words))
