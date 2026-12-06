#!/bin/bash
# NovelForge 启动器 —— 在 Finder 里双击这个文件即可。
#
#   ⚠️ 会弹出一个终端窗口，那是服务本体。
#      用的时候别关它（最小化就行），关掉 = 停止服务。
#
# run.py 会自动接管 8050：如果端口被别的程序占着（比如旧版 NovelForge），
# 会先把它结束掉再启动，不会让你看到旧页面。

cd "$(dirname "$0")" || exit 1
PY=/Users/pengzhi/NovelFlow/.venv312/bin/python
[ -x "$PY" ] || PY=python3

echo ""
echo "  📚 NovelForge 正在启动……"
echo "  🌐 地址：http://127.0.0.1:8050/"
echo "  📁 数据：本目录 ./data/"
echo "  🛑 停止：关掉这个窗口，或按 Control+C"
echo ""

mkdir -p logs
# 用 tee 同时写日志，别用 exec —— exec 后接管道会让 python 脱离前台，Control+C 停不掉
"$PY" run.py --host 127.0.0.1 --port 8050 2>&1 | tee -a "logs/server-$(date +%Y%m%d).log"
