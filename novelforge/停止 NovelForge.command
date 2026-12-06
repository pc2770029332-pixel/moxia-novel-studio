#!/bin/bash
# 停止 NovelForge（释放 8050 端口）。双击运行即可。
PIDS=$(lsof -nP -iTCP:8050 -sTCP:LISTEN -t 2>/dev/null)
if [ -z "$PIDS" ]; then
  echo ""
  echo "  ✅ 8050 端口没有被占用，服务本来就没在跑。"
  echo ""
  read -n 1 -s -r -p "  按任意键关闭……"
  exit 0
fi
echo ""
echo "  正在停止 NovelForge（PID: $PIDS）……"
kill -9 $PIDS 2>/dev/null
sleep 1
if lsof -nP -iTCP:8050 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "  ❌ 没能停掉，请手动执行：kill -9 $PIDS"
else
  echo "  ✅ 已停止，8050 已释放。"
fi
echo ""
read -n 1 -s -r -p "  按任意键关闭……"
