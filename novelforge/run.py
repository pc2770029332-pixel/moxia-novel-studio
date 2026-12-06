"""NovelForge 启动入口（端口 8050）。

用法：
    python run.py                # 默认 127.0.0.1:8050，自动打开浏览器
    python run.py --port 8090
    python run.py --host 0.0.0.0 --reload

端口被占用时：能确认是旧版/其他程序就自动接管；身份不明会先中止并提示，
确认无误后加 --takeover 再跑。非回环地址会打印无鉴权警告。
"""
from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import time
import webbrowser
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

from src.main import app  # noqa: E402

# 本机标识：用于判断端口上的进程是不是「自己人」
SELF_MARK = "novelforge/src/main.py"


def _pids_on_port(port: int) -> list[int]:
    """列出占用该端口的进程 PID（macOS/Linux 通用，走 lsof）。"""
    try:
        out = subprocess.run(
            ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
            capture_output=True, text=True, timeout=10,
        ).stdout
    except Exception:
        return []
    return [int(x) for x in out.split() if x.strip().isdigit()]


def _pid_cmd(pid: int) -> str:
    try:
        return subprocess.run(["ps", "-o", "command=", "-p", str(pid)],
                              capture_output=True, text=True, timeout=10).stdout.strip()
    except Exception:
        return ""


def _pid_cwd(pid: int) -> str:
    """进程的工作目录 —— 判断「新旧版本」最可靠的信号。

    注意：macOS 下 venv 的 python 是符号链接，ps 显示的是解析后的真实二进制路径
    （如 /usr/local/Cellar/python@3.12/.../Python），看不到 run.py 参数，
    所以不能用命令行判断版本，要看 cwd。
    """
    try:
        out = subprocess.run(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
                             capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return ""
    for line in out.splitlines():
        if line.startswith("n"):
            return line[1:]
    return ""


def _identify(pid: int) -> str:
    """判断端口上的进程身份：self / other / unknown。

    unknown（取不到 cwd，比如 lsof 不可用）时不许自动杀 —— 以前这种情况下
    也会照杀，误伤别的进程的概率不低。
    """
    cwd = _pid_cwd(pid)
    if cwd:
        try:
            return "self" if os.path.realpath(cwd) == os.path.realpath(APP_DIR) else "other"
        except Exception:
            return "unknown"
    cmd = _pid_cmd(pid)
    if cmd and (SELF_MARK in cmd or ("run.py" in cmd and str(APP_DIR) in cmd)):
        return "self"
    return "unknown"


def ensure_port(port: int, takeover: bool = True, restart: bool = False,
                force: bool = False) -> bool:
    """确保端口可用。返回 True 表示「可以继续启动」，False 表示「已经有个新版在跑了」。

    背景：8/26 那个旧版 NovelForge 的进程长期霸占 8050，新版一退出它就把端口抢回去，
    导致浏览器里看到的永远是旧的单页应用。
    """
    for pid in _pids_on_port(port):
        if pid == os.getpid():
            continue
        who = _identify(pid)
        if who == "self" and not restart:
            print(f"[端口] {port} 上跑的已经是新版 NovelForge（PID {pid}），无需重复启动。")
            return False
        if not takeover:
            sys.exit(f"[端口] {port} 被 PID {pid} 占用（{_pid_cmd(pid)[:120]}）\n"
                     f"       确认可以结束后：kill -9 {pid}\n"
                     f"       或去掉 --no-takeover 让它自动接管。")
        if who == "unknown" and not force:
            # 认不出来就不动手，交给用户确认
            sys.exit(f"[端口] {port} 被 PID {pid} 占用，但无法确认它的身份（cwd 与命令行都取不到）。\n"
                     f"       为安全起见已中止，未结束任何进程。\n"
                     f"       - 确认它是旧版 NovelForge 后重跑：python run.py --takeover\n"
                     f"       - 或自己处理：lsof -nP -iTCP:{port} -sTCP:LISTEN")
        kind = {"self": "本工具旧实例", "other": "其他程序"}.get(who, "身份不明的进程")
        print(f"[端口] {port} 被{kind}占用（PID {pid}，cwd={_pid_cwd(pid) or '未知'}）")
        print("[端口] 正在接管……")
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                break
            released = False
            for _ in range(20):
                time.sleep(0.1)
                if pid not in _pids_on_port(port):
                    released = True
                    break
            if released:
                break
        time.sleep(0.3)
    if _pids_on_port(port):
        sys.exit(f"[端口] 无法释放 {port}，仍被占用：{_pids_on_port(port)}")
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description="NovelForge 小说工作台")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8050)
    parser.add_argument("--no-open", action="store_true", help="不自动打开浏览器")
    parser.add_argument("--reload", action="store_true", help="开启热重载（开发用，需模块字符串）")
    parser.add_argument("--no-takeover", action="store_true",
                        help="端口被占用时不自动接管，直接报错退出")
    parser.add_argument("--takeover", action="store_true",
                        help="端口占用者身份不明时，仍强制接管（默认会先中止并提示）")
    parser.add_argument("--restart", action="store_true",
                        help="即使已有新版实例在跑，也先结束它再重新启动")
    args = parser.parse_args()

    if args.host not in ("127.0.0.1", "localhost", "::1"):
        # 整个服务没有鉴权，暴露到局域网等于开放任意文件读取与 API 调用
        print("=" * 68)
        print("⚠️  警告：你正把 NovelForge 暴露到非回环地址（%s）。" % args.host)
        print("    该服务目前没有鉴权，局域网内任何人都能读写你的小说文件、")
        print("    查看模型配置并调用 /api/test-connection 访问任意端点。")
        if os.environ.get("NOVELFORGE_TOKEN"):
            print("    已检测到 NOVELFORGE_TOKEN，非本机来源的请求需要带该令牌。")
        else:
            print("    强烈建议先设置令牌：export NOVELFORGE_TOKEN=一串随机字符串")
            print("    或改回仅本机访问：python run.py --host 127.0.0.1")
        print("=" * 68)

    should_start = ensure_port(args.port, takeover=not args.no_takeover,
                               restart=args.restart, force=args.takeover)

    url = f"http://{args.host}:{args.port}/"
    if not should_start:
        # 已经有个新版在跑了：打开页面即可，不再起第二个（避免端口冲突）
        print(f"[已运行] {url}")
        if not args.no_open:
            try:
                webbrowser.open(url)
            except Exception:
                pass
        return
    if not args.no_open:
        try:
            webbrowser.open(url)
        except Exception:
            pass

    try:
        import uvicorn
    except ImportError:
        sys.exit("缺少 uvicorn，请先安装：pip install -r requirements.txt")

    if args.reload:
        # 热重载必须传 import string
        os.chdir(APP_DIR)
        uvicorn.run("src.main:app", host=args.host, port=args.port, reload=True, log_level="info")
    else:
        uvicorn.run(app, host=args.host, port=args.port, reload=False, log_level="info")


if __name__ == "__main__":
    main()
