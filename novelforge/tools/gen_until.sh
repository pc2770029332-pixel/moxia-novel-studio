#!/bin/bash
# 连写到指定章（默认 68 = 第 2 卷末）。每轮一章，任何一轮失败就停下并留日志。
# 用法：tools/gen_until.sh [目标章] [项目目录]
set -u
cd "$(dirname "$0")/.." || exit 1

TARGET="${1:-68}"
DIR="${2:-data/小说创作/拾骨人-demo}"
PY=/Users/pengzhi/NovelFlow/.venv312/bin/python
LOG=logs/longrun.log

cur() {
  "$PY" - "$DIR" <<'PY'
import json, sys, pathlib
p = pathlib.Path(sys.argv[1]) / "state.json"
try:
    print(int(json.loads(p.read_text())["current_chapter"]))
except Exception:
    print(0)
PY
}

echo "=== 目标第 $TARGET 章，当前 $(cur) ===" >> "$LOG"
while :; do
  now=$(cur)
  [ "$now" -ge "$TARGET" ] && { echo "已到第 $now 章，停" >> "$LOG"; break; }
  echo "--- 第 $now 章起，写 1 章 $(date '+%H:%M:%S') ---" >> "$LOG"
  # 一次一章：一章失败不至于炸掉整批，续写点也清楚
  # 网关抽风会连着几分钟，所以整章失败先在原地歇一歇再来，别一失败就收工
  ok=0
  for attempt in 1 2 3 4; do
    "$PY" tools/gen_headless.py --config "examples/拾骨人.json" --dir "$DIR" --chapters 1 >> "$LOG" 2>&1
    rc=$?
    after=$(cur)
    if [ "$rc" -eq 0 ] && [ "$after" -gt "$now" ]; then ok=1; break; fi
    echo "  …第 $now 章第 $attempt 轮未成（rc=$rc，停在 $after），120s 后再试" >> "$LOG"
    sleep 120
  done
  # 每章落盘后刷一次进度快照，用户随时能看，不用等问
  "$PY" tools/progress.py --project "$DIR" --target "$TARGET" --md "$DIR/进度.md" > /dev/null 2>&1
  if [ "$ok" -ne 1 ]; then
    echo "!! 第 $now 章连试 4 轮未成，见 $LOG" >> "$LOG"
    exit 1
  fi
done