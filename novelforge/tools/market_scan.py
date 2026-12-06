#!/usr/bin/env python3
"""扫榜选题的命令行入口 —— 真正的实现在 `src/market_scan.py`。

为什么拆成两层（2026-12-06）：
网页那边新加了「扫榜选题」页，后端 `/api/market/scan` 要直接复用同一份抓取与聚合逻辑。
让它去 import 一个 `tools/` 下的脚本很别扭，所以逻辑搬进 `src/`，这里只留命令行外壳。
`tools/test_market_scan.py` 仍按老方式加载本文件，函数名通过 `import *` 透出去，测试不用改。

用法（跟以前一样）：
  python tools/market_scan.py                       # 扫男频全部分类
  python tools/market_scan.py --tabs 都市高武,悬疑脑洞
  python tools/market_scan.py --gender all           # 男女频都扫
  python tools/market_scan.py --html 起点.html       # 解析离线保存的起点榜单页
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.market_scan import *  # noqa: F401,F403,E402
from src.market_scan import main  # noqa: E402

if __name__ == "__main__":
    main()
