# NovelForge 在本工作区的位置

从 2026-11-18 起，这套工具的全部内容都在这里，不再散在用户目录。

```
全流程小说创作/
└── novelforge/                 ← 代码根（双击「启动 NovelForge.command」即可）
    ├── run.py                  服务入口，默认 127.0.0.1:8050
    ├── src/                    后端 + 前端页面
    ├── tools/                  自检脚本（check_all.py 等）
    ├── 提示词清单.md           11 个环节提示词逐字全文（随代码更新）
    ├── .backup-20261117-fixed/ 提示词改造前的旧文案与回滚说明
    ├── data/                   ★ 全部数据（已加入 .gitignore）
    │   ├── 小说创作/           每部小说一个子目录
    │   ├── 蒸馏/               知识蒸馏产物
    │   ├── .config/            settings.json、prompts.json、providers.json、api_log.jsonl
    │   └── _legacy-novelforge.db  旧版遗留的 sqlite（已不被当前代码使用，留档）
    └── logs/                   服务日志（已加入 .gitignore）
```

## 为什么数据也搬进来了

原来数据在 `~/Desktop/novelforge/`，代码在 `~/novelforge/`，日志在 `~/Library/Logs/novelforge/`——
三处分离，整体备份或换机器要记三个路径，还容易漏掉 `.config` 里的密钥。
现在一处全含，`rsync` 一次就搬走。

## 路径怎么解析

`src/config.py`：

- `CODE_DIR` = 代码根，默认 `src/../`，可用 `NOVELFORGE_CODE` 覆盖
- `BASE_DIR` = 数据根，默认 `CODE_DIR/data`，可用 `NOVELFORGE_HOME` 覆盖
- `LOG_DIR` = 日志根，默认 `CODE_DIR/logs`，可用 `NOVELFORGE_LOG` 覆盖

所以整目录改名或搬盘都不用改源码，设一个环境变量就行。

## 旧位置还在吗

`~/novelforge`、`~/Desktop/novelforge`、`~/Library/Logs/novelforge` 的原件都还在，
只是不再被使用。确认新位置跑得没问题后可以删掉；删之前先确认
`novelforge/data/小说创作/` 下三部作品都在。

## 密钥

`data/.config/settings.json` 与 `providers.json` 里有明文 API Key（单机工具，权限 600）。
这两个目录已在工作区 `.gitignore` 里，不会进 git。

## 启动 / 停止

双击 `启动 NovelForge.command`。它会 `cd` 到自己所在目录再启动，所以整个 `novelforge/`
文件夹可以随便改名、搬盘、拷到另一台 Mac，路径都不会错。

日志写在 `logs/server-YYYYMMDD.log`（启动器里用 `tee` 双写，终端窗口和文件都能看到）。

## 自检

```bash
/Users/pengzhi/NovelFlow/.venv312/bin/python tools/check_all.py
```

四项：路由顺序、修复回归、历史管理、前端页面脚本。改了代码先跑这个，比手动点页面快。
