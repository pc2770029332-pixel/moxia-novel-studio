"""NovelForge 多页面工作台主服务。

页面（静态，多页分离）：
    /                导航首页
    /distill.html    知识蒸馏页（给我一本书 → 结构化卡片）
    /create.html     小说创作页（NovelFlow 多角色流水线）
    /market.html     扫榜选题页（抓番茄分榜 → 题材热度表，2026-12-06 加）
    /read.html       书房（只读阅读）
    /config.html     模型配置页（按角色独立 API Key/端点/模型）
    /prompts.html    提示词页（按环节改提示词）

存储：
    <数据目录>/蒸馏/<书名>/      蒸馏产物
    <数据目录>/小说创作/<书名>/    创作产物
    <数据目录>/扫榜/<时间戳>/      扫榜产物（books.json + 题材分布.md）
"""
from __future__ import annotations

import asyncio
import json
import os
import random
import re
import shutil
import string
import threading
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import asdict
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import (FileResponse, JSONResponse, PlainTextResponse,
                               RedirectResponse, StreamingResponse)
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import api_history, config, fanqie_chapter, market_scan, platforms, providers
from .distill.engine import DistillJob
from .creation.engine import CARD_KIND_LABEL, CARD_KINDS, NovelInput, NovelWorkflow
from .creation import adapt, material
from .distill import parts as parts_mod
from .storage import write_text

ROOT = Path(__file__).resolve().parent.parent
STATIC_DIR = Path(__file__).resolve().parent / "static"

# lifespan 在文件后部定义（它要用到的全局任务表在下面才创建），
# 所以这里先建 app，等 lifespan 定义完再挂上去（见文件末尾）。
app = FastAPI(title="NovelForge", version="2.0.0")


# ============================================================
#  事件总线（发布 / 订阅）
# ============================================================
# 旧实现里一个任务只有一条 asyncio.Queue，多个 SSE 连接同时 q.get() 会互相抢事件，
# 开两个标签页就各看到一半内容。这里改成「一对多」广播：每个 SSE 连接注册自己的队列，
# 断开时注销，互不干扰，也不会像以前那样队列永不释放。
class EventBus:
    def __init__(self, maxsize: int = 20000) -> None:
        self._maxsize = maxsize
        self._subs: set[asyncio.Queue] = set()

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=self._maxsize)
        self._subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subs.discard(q)

    def put_nowait(self, payload: dict[str, Any]) -> None:
        """引擎侧调用入口：向所有订阅者广播。"""
        for q in list(self._subs):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                # 某个订阅者消费太慢：丢它最旧的一条保住最新内容，
                # 不影响其他订阅者，也不阻塞生成流程。
                try:
                    q.get_nowait()
                    q.put_nowait(payload)
                except Exception:
                    pass

    @property
    def subscribers(self) -> int:
        return len(self._subs)

    def empty(self) -> bool:
        return all(q.empty() for q in self._subs)


# ============================================================
#  访问控制（可选）
# ============================================================
# 服务本身没有鉴权：--host 0.0.0.0 时局域网内任何人都能读写小说文件、
# 读取模型配置、并通过 /api/test-connection 把本机当成任意端点的转发器。
# 设置环境变量 NOVELFORGE_TOKEN 后，非本机来源的 API 请求必须带该令牌。
API_TOKEN = os.environ.get("NOVELFORGE_TOKEN", "")
_LOOPBACK = {"127.0.0.1", "::1", "localhost", ""}


@app.middleware("http")
async def guard_remote_api(request: Request, call_next):
    if API_TOKEN and request.url.path.startswith("/api/"):
        host = request.client.host if request.client else ""
        if host not in _LOOPBACK:
            provided = request.headers.get("x-nf-token", "")
            if not provided:
                auth = request.headers.get("authorization", "")
                provided = auth[7:] if auth.lower().startswith("bearer ") else ""
            if provided != API_TOKEN:
                return JSONResponse({"detail": "需要有效的访问令牌（NOVELFORGE_TOKEN）"},
                                    status_code=401)
    return await call_next(request)


# ===== 禁止缓存页面/静态资源 =====
# 否则浏览器会缓存今天早些时候加载过的旧 HTML/JS/CSS，导致「助手看到的（从磁盘取最新）
# 和用户在浏览器里看到的（缓存旧版）」不一致。SSE 流（/api/.../stream）与 API 不受影响。
@app.middleware("http")
async def no_cache_static(request: Request, call_next):
    resp = await call_next(request)
    if request.url.path.startswith("/api/"):
        return resp
    ct = resp.headers.get("content-type", "")
    if (request.url.path.endswith((".html", ".js", ".css"))
            or "text/html" in ct or "javascript" in ct or "text/css" in ct):
        resp.headers["Cache-Control"] = "no-store, max-age=0"
        resp.headers["Pragma"] = "no-cache"
        resp.headers["Expires"] = "0"
    return resp

# ===== 全局状态 =====
_distill_jobs: dict[str, DistillJob] = {}
_distill_buses: dict[str, EventBus] = {}
_tasks: dict[str, asyncio.Task] = {}

_workflows: dict[str, NovelWorkflow] = {}
_workflow_buses: dict[str, EventBus] = {}
_workflow_tasks: dict[str, asyncio.Task] = {}
_workflow_operations: dict[str, asyncio.Task] = {}


def _check_workflow_operation(workflow_id: str) -> None:
    task = _workflow_operations.get(workflow_id)
    if task is not None and not task.done():
        raise HTTPException(status_code=409, detail="正在改编或修订，请等当前操作完成")


@asynccontextmanager
async def _workflow_operation(workflow_id: str):
    _check_workflow_operation(workflow_id)
    task = asyncio.current_task()
    _workflow_operations[workflow_id] = task
    try:
        yield
    finally:
        if _workflow_operations.get(workflow_id) is task:
            _workflow_operations.pop(workflow_id, None)

# SSE delta 聚合参数：服务端不再一个 token 一个事件
SSE_FLUSH_SEC = 0.08      # 距上次发送超过 80ms 就发
SSE_FLUSH_CHARS = 200     # 或累计够 200 字就发

SSE_HEADERS = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"}


async def _sse_stream(bus: EventBus, snapshot_fn, end_fn):
    """统一的 SSE 生成器：首帧快照 → 事件广播（chunk 聚合）→ 终态收尾。

    - 每个连接独立 subscribe，断开时 unsubscribe（支持多标签页同时观察）
    - chunk 事件按 80ms / 200 字符聚合，事件量下降一到两个数量级
    - 期间每 25s 发一次 keepalive 注释，避免代理掐断空闲连接
    """
    q = bus.subscribe()
    try:
        snap = snapshot_fn()
        if snap is not None:
            yield f"data: {json.dumps({'event': 'snapshot', 'data': snap}, ensure_ascii=False)}\n\n"

        pending_step: str | None = None
        pending: list[str] = []
        last_flush = time.monotonic()
        last_send = time.monotonic()

        def flush() -> str:
            nonlocal pending, pending_step, last_flush
            out = ""
            if pending:
                out = (f"data: {json.dumps({'event': 'chunk', 'data': {'step': pending_step, 'delta': ''.join(pending)}}, ensure_ascii=False)}\n\n")
                pending, pending_step = [], None
            last_flush = time.monotonic()
            return out

        while True:
            try:
                item = await asyncio.wait_for(q.get(), timeout=SSE_FLUSH_SEC)
            except asyncio.TimeoutError:
                if pending and (time.monotonic() - last_flush) >= SSE_FLUSH_SEC:
                    yield flush()
                    last_send = time.monotonic()
                    continue
                # 空闲时也要判定终态：否则「任务在你连上之前就跑完了」这种情况下，
                # 连接会一直空转、永远收不到 end，前端只能干等着。
                if end_fn() and q.empty():
                    tail = flush()
                    if tail:
                        yield tail
                    last = snapshot_fn()
                    if last is not None:
                        yield f"data: {json.dumps({'event': 'end', 'data': last}, ensure_ascii=False)}\n\n"
                    break
                if time.monotonic() - last_send >= 15.0:
                    yield ": keepalive\n\n"
                    last_send = time.monotonic()
                continue
            except asyncio.CancelledError:
                break

            if item.get("event") == "chunk":
                step = (item.get("data") or {}).get("step")
                if pending and step != pending_step:
                    yield flush()
                pending_step = step
                pending.append((item.get("data") or {}).get("delta", ""))
                joined = "".join(pending)
                if len(joined) >= SSE_FLUSH_CHARS or (time.monotonic() - last_flush) >= SSE_FLUSH_SEC:
                    yield flush(); last_send = time.monotonic()
                continue

            out = flush()
            if out:
                yield out
            yield f"data: {json.dumps(item, ensure_ascii=False)}\n\n"
            last_send = time.monotonic()

            if end_fn():
                if q.empty():
                    yield flush()
                    last = snapshot_fn()
                    if last is not None:
                        yield f"data: {json.dumps({'event': 'end', 'data': last}, ensure_ascii=False)}\n\n"
                    break
    finally:
        bus.unsubscribe(q)

config.ensure_dirs()

# ===== 设置管理（按角色模型） =====
# 缓存 + 锁：FastAPI 的请求跑在线程池里，多路创作同时进行时会并发读写。
# 没有锁的话，「读到半初始化的缓存」和「保存后缓存没失效」都可能发生。
_settings_cache: dict[str, dict[str, Any]] | None = None
_settings_lock = threading.Lock()


def _load_settings() -> dict[str, dict[str, Any]]:
    """引擎/运行时使用：合并默认后的完整配置（每个角色都有完整字段）。"""
    global _settings_cache
    with _settings_lock:
        if _settings_cache is not None:
            return _settings_cache
        return _build_settings()


def _build_settings() -> dict[str, dict[str, Any]]:
    """真正读盘并合并（调用方需已持有 _settings_lock）。"""
    global _settings_cache
    settings: dict[str, dict[str, Any]] = {}
    for role, cfg in config.DEFAULT_SETTINGS.items():
        settings[role] = dict(cfg)
    if config.SETTINGS_FILE.exists():
        try:
            saved = json.loads(config.SETTINGS_FILE.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                for role, cfg in saved.items():
                    if isinstance(cfg, dict):
                        settings.setdefault(role, {})
                        settings[role].update(cfg)
        except Exception:
            pass
    base = settings.get("default", {})
    for role in config.ROLES:
        merged = dict(base)
        merged.update(settings.get(role, {}))
        settings[role] = merged
    _settings_cache = settings
    return settings


def _raw_settings() -> dict[str, dict[str, Any]]:
    """UI 使用：仅「各角色自己的显式覆盖」，其余继承默认（用于区分每个流程的配置）。"""
    settings: dict[str, dict[str, Any]] = {role: {} for role in config.ROLES}
    settings["default"] = dict(config.DEFAULT_SETTINGS["default"])
    if config.SETTINGS_FILE.exists():
        try:
            saved = json.loads(config.SETTINGS_FILE.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                for role, cfg in saved.items():
                    if isinstance(cfg, dict):
                        settings.setdefault(role, {})
                        settings[role].update(cfg)
        except Exception:
            pass
    return settings


def _save_settings(settings: dict[str, dict[str, Any]]) -> None:
    """落盘前自动滚动备份最近 5 份，配置被误改时可回滚。"""
    global _settings_cache
    config.CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    if config.SETTINGS_FILE.exists():
        try:
            stamp = time.strftime("%Y%m%d-%H%M%S")
            bak = config.CONFIG_DIR / f"settings.auto-{stamp}.json"
            bak.write_bytes(config.SETTINGS_FILE.read_bytes())
            olds = sorted(config.CONFIG_DIR.glob("settings.auto-*.json"))
            for p in olds[:-5]:
                p.unlink(missing_ok=True)
        except Exception:
            pass
    write_text(config.SETTINGS_FILE, json.dumps(settings, ensure_ascii=False, indent=2), mode=0o600)
    # API Key 是明文存的，收紧权限，别让同机其他用户/进程顺手读走
    try:
        os.chmod(config.SETTINGS_FILE, 0o600)
    except Exception:
        pass
    with _settings_lock:
        _settings_cache = None


def _merge_settings(new_settings: dict[str, dict[str, Any]], inherit_roles: list[str] | None = None) -> dict[str, dict[str, Any]]:
    """合并为「各角色显式覆盖」视图后落盘（空字段 = 回退继承默认）。"""
    old = _raw_settings()
    merged: dict[str, dict[str, Any]] = {role: dict(cfg) for role, cfg in old.items()}
    inherited = set(inherit_roles or [])
    for role in inherited:
        merged[role] = {}          # 「完全继承默认」= 清空该角色所有覆盖，不需要带字段
    for role, cfg in new_settings.items():
        if not isinstance(cfg, dict):
            continue
        incoming = dict(cfg)
        api_key = str(incoming.get("api_key", ""))
        if "****" in api_key:
            incoming["api_key"] = old.get(role, {}).get("api_key", "")
        # 备用的 Key 同样是掩码回传的：没改就保留旧值，别把 "****" 写进文件
        fb = incoming.get("fallback")
        if isinstance(fb, dict) and "****" in str(fb.get("api_key", "")):
            fb["api_key"] = (old.get(role, {}).get("fallback") or {}).get("api_key", "")
        merged.setdefault(role, {})
        if role in inherited:
            merged[role] = {}
            continue
        for k, v in incoming.items():
            if (v == "" or v is None) and role != "default":
                merged[role].pop(k, None)   # 非默认角色：清空 = 回退继承默认
            else:
                merged[role][k] = v         # 默认角色：清空就是真的清空
    return merged


def _mask_key(v: dict) -> None:
    """掩码 API Key 后再发给前端。

    备用端点有自己的 Key 之后，这里必须一起掩码 —— 否则 GET /api/settings
    会把备用的明文 Key 直接回传给浏览器。
    """
    key = v.get("api_key", "")
    if key:
        v["api_key"] = key[:6] + "****" + key[-4:] if len(key) > 12 else "****"
    fb = v.get("fallback")
    if isinstance(fb, dict) and fb.get("api_key"):
        fk = str(fb["api_key"])
        fb["api_key"] = fk[:6] + "****" + fk[-4:] if len(fk) > 12 else "****"


# ===== 蒸馏任务扫描/重建 =====
def _rebuild_distill_job(folder: Path) -> dict[str, Any] | None:
    meta_path = folder / "meta.json"
    if not meta_path.exists():
        return None
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except Exception:
        return None
    status = meta.get("status", "unknown")
    if status not in ("done", "error"):
        status = "interrupted"  # 服务重启后无法续跑，标记中断，用户可重跑
    files = meta.get("files", [])
    # 补充扫描实际存在的 md 文件
    existing = {f["name"] for f in files}
    for p in sorted(folder.glob("*.md")):
        if p.name not in existing:
            files.append({"name": p.name, "rel": p.name, "size": p.stat().st_size})
    return {
        "id": meta.get("id", folder.name), "title": meta.get("title", folder.name),
        "depth": meta.get("depth", "medium"), "status": status,
        "outline_grain": meta.get("outline_grain", 1),
        "error_message": meta.get("error_message", ""), "created_at": meta.get("created_at", ""),
        "finished_at": meta.get("finished_at", ""), "total_chunks": meta.get("total_chunks", 0),
        "processed_chunks": meta.get("processed_chunks", meta.get("total_chunks", 0) if status == "done" else 0),
        "current_phase": "完成" if status == "done" else (meta.get("current_phase") or "中断"),
        "files": files, "output_dir": str(folder),
        "stats": {},
    }


def _resolve_distill_folder(job_id: str) -> Path | None:
    """定位蒸馏输出目录。三级匹配：内存任务 → 目录名 → meta.json 里的 id。

    ★ 为什么必须认目录名（2026-12-09 修）：
      取材界面（create.html）的下拉选项值来自 `/api/distill/refs` 的 `folder`
      字段，也就是**目录名**（如「凡骨-扫榜联调测试-smjzxb」）。这里原来只比
      `meta["id"]`（12 位 hex），于是界面上「读取素材」「挂到这本书」两个按钮
      全部 404「蒸馏任务不存在」——功能整个是死的，但测试直接传路径，抓不到。

    目录名优先于 id：目录名不随服务重启变化，也不会因为内存任务表清空而失效。
    """
    raw = str(job_id or "").strip()
    if not raw:
        return None
    job = _distill_jobs.get(raw)
    if job:
        return Path(job.output_dir)
    if not config.DISTILL_DIR.exists():
        return None
    # 只接受纯目录名：带路径分量的请求一律拒绝，不做「剥掉再找」的猜测
    if raw in (".", "..") or "/" in raw or "\\" in raw or "\0" in raw:
        return None
    direct = config.DISTILL_DIR / raw
    if direct.is_dir():
        return direct
    for d in config.DISTILL_DIR.iterdir():
        if not d.is_dir() or not (d / "meta.json").exists():
            continue
        try:
            meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
        except Exception:
            continue
        if meta.get("id") == raw:
            return d
    return None


def _safe_file_in(folder: Path, name: str, suffix: str = ".md") -> Path:
    """把用户传入的文件名限制在 folder 内，杜绝 ../ 路径穿越。"""
    raw = str(name or "").strip()
    # 带任何路径分量的请求直接拒绝，而不是「悄悄剥掉后再找同名文件」
    if not raw or raw in (".", "..") or "/" in raw or "\\" in raw or "\0" in raw:
        raise HTTPException(status_code=404, detail="文件不存在")
    safe = Path(raw).name                      # 双保险：只留文件名
    if safe in ("", ".", ".."):
        raise HTTPException(status_code=404, detail="文件不存在")
    path = (folder / safe).resolve()
    root = folder.resolve()
    if path == root or not str(path).startswith(str(root) + "/"):
        raise HTTPException(status_code=404, detail="文件不存在")
    if suffix and path.suffix != suffix:
        raise HTTPException(status_code=404, detail="文件不存在")
    if not path.is_file():
        raise HTTPException(status_code=404, detail="文件不存在")
    return path


# ============================================================
#  历史管理：目录命名 / 重命名 / 软删除 / 回收站
# ============================================================
def _unique_dir(parent: Path, name: str, fallback: str) -> Path:
    """生成 <slug>-<6位随机> 的输出目录，同名的书不会互相覆盖。"""
    slug = config.slugify(name, fallback)
    rand = "".join(random.choices(string.ascii_lowercase + string.digits, k=6))
    target = parent / f"{slug}-{rand}"
    target.mkdir(parents=True, exist_ok=True)
    return target


def _rename_dir(old: Path, new_name: str, fallback: str) -> Path:
    """重命名目录但保留随机后缀，避免和已有的同另一本书撞名。

    目录名格式是 `<slug>-<rand>`，这里只换 slug 部分：
    `未命名小说-r9ttb2` + 新标题「长夜」 → `长夜-r9ttb2`。
    """
    slug = config.slugify(new_name, fallback)
    stem, _, suffix = old.name.rpartition("-")
    # 没有随机后缀（老目录手工改名过）就补一个，保证仍然唯一
    rand = suffix if (suffix and stem) else "".join(random.choices(string.ascii_lowercase + string.digits, k=6))
    target = old.parent / f"{slug}-{rand}"
    if target == old:
        return old
    if target.exists():
        # 目标已存在，另加一段随机，绝不覆盖别人的目录
        target = old.parent / f"{slug}-{rand}-{random.randint(100, 999)}"
    old.rename(target)
    return target


def _soft_delete(path: Path, kind: str) -> Path:
    """把项目目录移进 .trash，而不是直接 rm -rf。

    .trash 里保留一份 origin.json 记录原路径，还原时才能放回原位。
    """
    config.TRASH_DIR.mkdir(parents=True, exist_ok=True)
    dest_root = config.TRASH_DIR / kind
    dest_root.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dest = dest_root / f"{path.name}-{stamp}"
    n = 1
    while dest.exists():
        dest = dest_root / f"{path.name}-{stamp}-{n}"
        n += 1
    shutil.move(str(path), str(dest))
    (dest / ".origin.json").write_text(
        json.dumps({"origin": str(path), "kind": kind, "deleted_at": time.strftime("%Y-%m-%dT%H:%M:%S")},
                   ensure_ascii=False, indent=2), encoding="utf-8")
    return dest


def _trash_entry(folder: Path) -> dict[str, Any]:
    origin, deleted_at, kind = "", "", folder.parent.name
    meta_file = folder / ".origin.json"
    if meta_file.exists():
        try:
            data = json.loads(meta_file.read_text(encoding="utf-8"))
            origin, deleted_at = data.get("origin", ""), data.get("deleted_at", "")
            kind = data.get("kind", kind)
        except Exception:
            pass
    title, status = folder.name, "unknown"
    proj = folder / "project.json"
    meta = folder / "meta.json"
    try:
        if proj.exists():
            title = json.loads(proj.read_text(encoding="utf-8")).get("title") or title
        if meta.exists():
            m = json.loads(meta.read_text(encoding="utf-8"))
            title, status = m.get("title", title), m.get("status", status)
        state = folder / "state.json"
        if proj.exists() and state.exists():
            status = json.loads(state.read_text(encoding="utf-8")).get("status", status)
    except Exception:
        pass
    return {"name": folder.name, "kind": kind, "title": title, "status": status,
            "origin": origin, "deleted_at": deleted_at, "path": str(folder)}


def _list_trash(kind: str = "") -> list[dict[str, Any]]:
    if kind and kind not in ("creation", "distill"):
        raise HTTPException(status_code=400, detail="回收站类型只能是 creation 或 distill")
    if not config.TRASH_DIR.exists():
        return []
    items: list[dict[str, Any]] = []
    roots = [config.TRASH_DIR / kind] if kind else \
            [d for d in config.TRASH_DIR.iterdir() if d.is_dir()]
    for root in roots:
        if not root.exists():
            continue
        for d in sorted(root.iterdir(), reverse=True):
            if d.is_dir():
                items.append(_trash_entry(d))
    items.sort(key=lambda x: x.get("deleted_at", ""), reverse=True)
    return items


# ===== 启动恢复 =====
def restore_all() -> None:
    settings = _load_settings()
    # 创作：扫描 小说创作
    for d in config.CREATION_DIR.iterdir():
        if not d.is_dir():
            continue
        if not (d / "project.json").exists() or not (d / "state.json").exists():
            continue
        try:
            bus = EventBus()
            wf = NovelWorkflow.restore(d, settings, bus)
            _workflows[wf.id] = wf
            _workflow_buses[wf.id] = bus
        except Exception as exc:
            print(f"跳过无法恢复的创作项目 {d.name}: {exc}")
    # 蒸馏：扫描 蒸馏
    for d in config.DISTILL_DIR.iterdir():
        if not d.is_dir():
            continue
        if (d / "meta.json").exists():
            _rebuild_distill_job(d)  # 仅预热扫描；实时详情在 GET 时重建


# 用 lifespan 而不是 @app.on_event：后者在新版 Starlette 已废弃，
# 而且不能在关闭阶段做清理。这里顺便在退出时取消所有还在跑的任务，
# 免得 Ctrl+C 之后后台任务还在写文件。
@asynccontextmanager
async def lifespan(_app: FastAPI):
    restore_all()
    # 创作 + 蒸馏两组提示词共用一个存储，启动时把用户改过的那部分盖上来
    from . import prompt_store
    prompt_store.load_prompts(config.PROMPTS_FILE)
    try:
        yield
    finally:
        await _shutdown()


async def _shutdown() -> None:
    """退出时收尾：取消在跑的任务、释放 LLM 连接。"""
    auxiliary = list(_workflow_operations.values())
    auxiliary += [job["task"] for job in _market_jobs.values() if job.get("task")]
    for task in auxiliary:
        if not task.done():
            task.cancel()
    for wf_id, task in list(_workflow_tasks.items()):
        if task is not None and not task.done():
            task.cancel()
    for job_id, task in list(_tasks.items()):
        if task is not None and not task.done():
            task.cancel()
    for task in list(_workflow_tasks.values()) + list(_tasks.values()) + auxiliary:
        if task is None:
            continue
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
    for wf in _workflows.values():
        try:
            await wf.llm.close()
        except Exception:
            pass
    for job in _distill_jobs.values():
        try:
            await job.llm.close()
        except Exception:
            pass


# ===== 设置 API =====
class SettingsPayload(BaseModel):
    settings: dict[str, dict[str, Any]]
    inherit_roles: list[str] = []


@app.get("/api/health")
def health() -> JSONResponse:
    return JSONResponse({"ok": True, "base": str(config.BASE_DIR)})


@app.get("/api/platforms")
def get_platforms() -> JSONResponse:
    """平台口径表（A1）：create 页选平台后自动套推荐字数/章数/封面尺寸。"""
    return JSONResponse({
        "platforms": platforms.PLATFORMS,
        "default": platforms.DEFAULT_PLATFORM,
    })


@app.get("/api/platforms/recommend")
def platform_recommend(platform: str = "fanqie", total_words: int = 600000) -> JSONResponse:
    """按平台与总字数给开书建议：推荐每章字数、章数、黄金三章口径。"""
    p = platforms.PLATFORMS.get(platform)
    if not p:
        raise HTTPException(status_code=404, detail=f"未知平台：{platform}")
    words = p["words"]["default"]
    return JSONResponse({
        "platform": platform, "label": p["label"],
        "words_per_chapter": words,
        "words_range": [p["words"]["min"], p["words"]["max"]],
        "chapters": platforms.recommend_chapters(total_words, words),
        "cover": list(p["cover"]),
        "golden3": p["golden3"],
        "note": p["note"],
    })


@app.get("/api/settings")
def get_settings() -> JSONResponse:
    from .token_budget import TASK_TOKENS
    settings = _raw_settings()
    masked: dict[str, dict[str, Any]] = {}
    for role, cfg in settings.items():
        masked[role] = dict(cfg)
        _mask_key(masked[role])
    return JSONResponse({"settings": masked, "roles": config.ROLES, "labels": config.ROLE_LABELS,
                         "keys_are_masked": True, "token_budgets": TASK_TOKENS})


@app.post("/api/settings")
def save_settings(payload: SettingsPayload) -> JSONResponse:
    saved = _merge_settings(payload.settings, payload.inherit_roles)
    _save_settings(saved)
    fresh = _load_settings()
    for wf in _workflows.values():
        wf.settings = fresh
    # 每次保存都顺手把各角色的完整配置记进供应商存档：换过一次就永远能换回来，
    # 不用凭记忆重打 base_url / Key。Key 是掩码或空的会自己跳过，不会存脏值。
    added: list[str] = []
    for role, cfg in fresh.items():
        if role == "fallback" or not isinstance(cfg, dict):
            continue
        # 标签一律用端点域名，不用角色名 —— 九个角色共用同一个网关，
        # 用角色名当标签会让同一家在存档里被反复改名（最后变成「自动归档」）。
        entry = providers.upsert({**cfg, "api_key": str(cfg.get("api_key") or "")}, "")
        if entry:
            added.append(str(entry.get("label")))
    return JSONResponse({"ok": True, "providers_saved": sorted(set(added))})


# ===== 提示词（创作 + 蒸馏，每个环节都可查看 / 可修改） =====
class PromptPayload(BaseModel):
    step: str
    group: str = "creation"
    system: str = ""
    user: str = ""


@app.get("/api/prompts")
def get_prompts() -> JSONResponse:
    """返回两组流水线的全部环节提示词（当前生效值 + 默认值 + 是否改过）。"""
    from . import prompt_store as _ps
    return JSONResponse({
        "prompts": _ps.get_all(),
        "groups": list(_ps.GROUPS),
        "group_labels": _ps.GROUP_LABELS,
        "labels": _ps.LABELS,
        "vars": _ps.VARS,
    })


@app.put("/api/prompts")
def save_prompt(payload: PromptPayload) -> JSONResponse:
    """保存某环节的用户修改（整段覆盖 system / user）。

    顺手做占位符体检：拼错的变量名、被删掉的必需变量都会让提示词「静默降级」
    （`safe_format` 容错，不报错也不生效），所以把问题随保存结果一起返回。
    另外提示「有任务在跑」——提示词是热生效的，跑到一半换词会让同一部作品前后文风不一致。
    """
    from . import prompt_store as _ps
    if payload.group not in _ps.DEFAULTS:
        raise HTTPException(status_code=400, detail=f"未知的流水线：{payload.group}")
    if payload.step not in _ps.DEFAULTS[payload.group]:
        raise HTTPException(status_code=400, detail=f"未知的环节：{payload.group}/{payload.step}")
    _ps.save(payload.group, payload.step, payload.system, payload.user)
    warnings: list[str] = []
    for part, tpl in (("system", payload.system), ("user", payload.user)):
        issues = _ps.lint(payload.group, payload.step, tpl, part=part)
        if issues["unknown"]:
            warnings.append(f"{part} 里有本环节不提供的占位符（会被原样发给模型）："
                            + "、".join("{" + v + "}" for v in issues["unknown"]))
        if issues["missing"] and part == "user":
            warnings.append(f"{part} 未使用：" + "、".join("{" + v + "}" for v in issues["missing"])
                            + "（这些信息不会传给模型）")
    running = [w.id for w in _workflows.values() if w.status not in {"done", "error"}]
    if running:
        warnings.append(f"有 {len(running)} 个创作任务在跑，新提示词会立即作用于它们的后续步骤")
    return JSONResponse({"ok": True, "warnings": warnings})


@app.post("/api/prompts/lint")
def lint_prompt(payload: PromptPayload) -> JSONResponse:
    """只体检不保存：编辑提示词时想在保存前先看一眼占位符有没有写坏。"""
    from . import prompt_store as _ps
    if payload.group not in _ps.DEFAULTS or payload.step not in _ps.DEFAULTS[payload.group]:
        raise HTTPException(status_code=400, detail=f"未知的环节：{payload.group}/{payload.step}")
    return JSONResponse({
        "vars": _ps.VARS[payload.group][payload.step],
        "system": _ps.lint(payload.group, payload.step, payload.system, part="system"),
        "user": _ps.lint(payload.group, payload.step, payload.user, part="user"),
    })


@app.post("/api/prompts/reset")
def reset_prompt(payload: dict | None = None) -> JSONResponse:
    """回退提示词。

    不传任何参数 = 两组全部回退；只传 group = 回退该组；
    传 group + step = 只回退这一个环节。
    （只传 step 时按旧接口行为算作创作组，兼容早期前端。）
    """
    from . import prompt_store as _ps
    payload = payload or {}
    group = payload.get("group")
    step = payload.get("step")
    if group is not None and group not in _ps.DEFAULTS:
        raise HTTPException(status_code=400, detail=f"未知的流水线：{group}")
    if group is None and step:
        group = "creation"
    if group and step and step not in _ps.DEFAULTS[group]:
        raise HTTPException(status_code=400, detail=f"未知的环节：{group}/{step}")
    _ps.reset(group, step)
    return JSONResponse({"ok": True, "reset": f"{group or 'all'}/{step or 'all'}"})


class ConnectionTestPayload(BaseModel):
    config: dict[str, Any]
    role: str = "default"
    mode: str = "quick"


def _merge_test_config(role: str, raw: dict[str, Any]) -> dict[str, Any]:
    """把配置页回传的「部分配置」补齐成运行时真正会用的完整配置。

    配置页只回传该角色的**显式覆盖**（`_raw_settings` 的语义）。用户想给主笔
    单独换个模型时，往往只填 model，base_url / timeout 这些留空靠继承。

    之前这里直接拿这份残缺配置去建 LLMConfig，缺的 base_url 被 LLMConfig
    回落成默认的 api.openai.com，于是「测试连接」报 401，而真实创作走的是
    `_load_settings()` 合并后的配置、完全正常 —— 测试按钮把一个好模型报成
    坏的，比不测还糟。

    所以这里以运行时生效配置为底子，只让非空字段覆盖它。
    """
    saved_all = _load_settings()
    is_fb = role.endswith("（备用）")
    role_key = role.replace("（备用）", "").strip()
    # _load_settings() 已经按「角色覆盖 default」合并过，直接拿它当底子
    runtime = dict(saved_all.get(role_key) or saved_all.get("default") or {})

    raw = dict(raw or {})
    if "****" in str(raw.get("api_key", "")):
        # 配置页把 Key 掩码后再回传，测试时要换回真实值。
        # 前端测备用端点时把 role 写成「xxx（备用）」：那种情况取备用自己的 Key，
        # 备用没单独配 Key 才回落到主端点的（与运行时的回落规则保持一致）。
        if is_fb:
            raw["api_key"] = (runtime.get("fallback") or {}).get("api_key", "") or runtime.get("api_key", "")
        else:
            raw["api_key"] = runtime.get("api_key", "")

    # 空串 / None 代表「这一项没填，请继承」，不能盖掉底子里的有效值
    overrides = {k: v for k, v in raw.items() if v not in ("", None)}
    merged = dict(runtime)
    merged.update(overrides)
    return merged


@app.post("/api/test-connection")
async def test_connection(payload: ConnectionTestPayload) -> JSONResponse:
    from .llm_client import LLMClient, LLMConfig, LLMError
    cfg = LLMConfig.from_dict(_merge_test_config(payload.role, payload.config))
    writing = payload.mode == "writing"
    cfg = cfg.for_task(payload.role if writing else "test", 2250, 3)
    if not cfg.api_key:
        raise HTTPException(status_code=400, detail="请先填写 API Key")
    client = LLMClient()
    import time
    t0 = time.monotonic()
    try:
        chunks: list[str] = []
        test_prompt = ("参考资料：\n" + ("校园里有图书馆、教室与公交站，人物各有自己的目标，不能靠巧合推动事件。\n" * 300)
                       + "\n请根据以上资料写一段约800字的轻松校园故事。只写正文，不解释、不分析。") if writing else "用一句话问好。"
        async for delta in client.chat_stream(cfg, [{"role": "user", "content": test_prompt}], role="test"):
            chunks.append(delta)
        elapsed = int((time.monotonic() - t0) * 1000)
        return JSONResponse({"ok": True, "model": cfg.model, "latency_ms": elapsed,
                             "mode": payload.mode, "max_tokens": cfg.max_tokens,
                             "output_chars": len("".join(chunks)),
                             "note": "较长输入试写通过，真实小说请求仍取决于当时的上游服务" if writing else "一句话连通测试通过，尚未验证长任务",
                             "reply": "".join(chunks).strip()[:200]})
    except LLMError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"连接测试失败: {type(exc).__name__}: {exc}") from exc
    finally:
        await client.close()


@app.get("/api/connection-history")
async def connection_history() -> JSONResponse:
    return JSONResponse({"history": await api_history.load(50)})


class ModelsPayload(BaseModel):
    config: dict[str, Any] = {}
    role: str = "default"


# ===== 已用过的供应商（端点 + Key + 模型存档） =====
class ProviderSavePayload(BaseModel):
    role: str = "default"
    config: dict[str, Any] = {}
    label: str = ""


class ProviderGetPayload(BaseModel):
    pass


@app.get("/api/providers")
def list_providers() -> JSONResponse:
    return JSONResponse({"providers": providers.list_masked(), "max": providers.MAX_PROVIDERS,
                         "path": str(providers.PATH)})


@app.post("/api/providers")
def save_provider(payload: ProviderSavePayload) -> JSONResponse:
    """把「这一行当前生效的完整配置」存成一家供应商。

    必须走 `_merge_test_config`：页面上的 Key 是掩码的、base_url 可能继承自默认，
    直接拿表单值存会存进一串 `****`。
    """
    cfg = _merge_test_config(payload.role, payload.config)
    entry = providers.upsert(cfg, payload.label)
    if not entry:
        raise HTTPException(status_code=400, detail="端点或 Key 为空（Key 未改动时请先保存一次配置）")
    return JSONResponse({"ok": True, "provider": {"id": entry.get("id"), "label": entry.get("label"),
                                                  "base_url": entry.get("base_url"), "model": entry.get("model")},
                         "total": len(providers.list_masked())})


@app.get("/api/providers/{provider_id}")
def get_provider(provider_id: str) -> JSONResponse:
    """把某家供应商的完整配置（含明文 Key）回给本机配置页，用于一键填入。"""
    item = providers.get(provider_id)
    if not item:
        raise HTTPException(status_code=404, detail="没有这家供应商")
    return JSONResponse({"provider": item})


@app.delete("/api/providers/{provider_id}")
def delete_provider(provider_id: str) -> JSONResponse:
    if not providers.delete(provider_id):
        raise HTTPException(status_code=404, detail="没有这家供应商")
    return JSONResponse({"ok": True})


@app.post("/api/models")
async def fetch_models(payload: ModelsPayload) -> JSONResponse:
    """拉取某角色端点支持的模型列表（GET /models），供配置页「取模型」用。

    复用 `_merge_test_config`：配置页回传的 Key 是掩码的、base_url 可能是继承来的
    空值，必须先在服务端还原成运行时真正会用的完整配置，否则取模型和真写会不一致。
    """
    from .llm_client import LLMClient, LLMConfig, LLMError
    import time
    cfg = LLMConfig.from_dict(_merge_test_config(payload.role, payload.config))
    client = LLMClient()
    t0 = time.monotonic()
    try:
        res = await client.list_models(cfg)
        res["ok"] = True
        res["latency_ms"] = int((time.monotonic() - t0) * 1000)
        res["base_url"] = cfg.base_url
        res["current_model"] = cfg.model
        res["current_in_list"] = cfg.model in res["models"]
        return JSONResponse(res)
    except LLMError as exc:
        raise HTTPException(status_code=502, detail=f"拉取模型列表失败：{exc}") from exc
    except Exception as exc:
        raise HTTPException(status_code=502,
                            detail=f"拉取模型列表失败: {type(exc).__name__}: {exc}") from exc
    finally:
        await client.close()


# ============================================================
#  蒸馏 API
# ============================================================
# 注意：请求体模型必须定义在使用它的路由【之前】。
# 本文件顶部有 `from __future__ import annotations`，注解是延迟求值的字符串；
# 如果模型定义在后面，FastAPI 注册路由时解析不到这个类型，会退化成把整个
# 模型当成 query 参数，接口就永远返回 422 missing query payload。
class DistillPayload(BaseModel):
    title: str
    text: str
    depth: str = "medium"
    settings: dict[str, dict[str, Any]] | None = None
    # 细纲粒度：1 = 每章一条，3 = 三章合一条，0 = 不生成（省时间省钱）
    outline_grain: int = 1


class RenamePayload(BaseModel):
    title: str


class RestartPayload(BaseModel):
    mode: str = "step"   # step = 重试本步 / chapter = 重写本章 / all = 全部重来


@app.post("/api/distill/start")
async def start_distill(payload: DistillPayload) -> JSONResponse:
    if not payload.text or not payload.text.strip():
        raise HTTPException(status_code=400, detail="请提供书籍正文（上传文件或粘贴文本）")
    if payload.settings:
        _save_settings(_merge_settings(payload.settings))
    settings = _load_settings()
    job_id = uuid.uuid4().hex[:12]
    title = payload.title.strip() or "未命名书籍"
    output_dir = _unique_dir(config.DISTILL_DIR, title, "book")
    bus = EventBus()
    job = DistillJob(job_id, title, payload.text, payload.depth, settings, output_dir,
                     event_queue=bus, outline_grain=payload.outline_grain)
    _distill_jobs[job_id] = job
    _distill_buses[job_id] = bus
    _tasks[job_id] = asyncio.create_task(_run_distill_guarded(job_id))
    _evict_finished_jobs()
    return JSONResponse({"job_id": job_id, "output_dir": str(output_dir)})


# 内存中最多保留多少个已结束的蒸馏任务（跑完的书仍可从磁盘查看，不必常驻）
MAX_FINISHED_JOBS = 10


async def _run_distill_guarded(job_id: str) -> None:
    """任务结束后回收资源并淘汰旧任务。"""
    try:
        job = _distill_jobs.get(job_id)
        if job is not None:
            await job.run()
    except asyncio.CancelledError:
        raise
    finally:
        _tasks.pop(job_id, None)
        _evict_finished_jobs()


def _evict_finished_jobs() -> None:
    """只淘汰「已结束」的任务，正在跑的一律保留（否则会把用户的任务查没了）。"""
    finished = [jid for jid, j in _distill_jobs.items()
                if j.status in ("done", "error", "interrupted")]
    if len(finished) <= MAX_FINISHED_JOBS:
        return
    finished.sort(key=lambda jid: _distill_jobs[jid].finished_at or "")
    for jid in finished[:len(finished) - MAX_FINISHED_JOBS]:
        _distill_jobs.pop(jid, None)
        # 队列里可能还有订阅者在等，保留 bus；没人订阅时它自己会被回收
        bus = _distill_buses.get(jid)
        if bus is not None and bus.subscribers == 0:
            _distill_buses.pop(jid, None)


@app.get("/api/distill/jobs")
def list_distill_jobs() -> JSONResponse:
    items: list[dict[str, Any]] = []
    # 内存中活跃任务
    for job in _distill_jobs.values():
        items.append(job.to_dict())
    # 磁盘上已落地的任务（去重）
    seen = {it["id"] for it in items}
    for d in sorted(config.DISTILL_DIR.iterdir(), reverse=True):
        if not d.is_dir() or not (d / "meta.json").exists():
            continue
        rebuilt = _rebuild_distill_job(d)
        if rebuilt and rebuilt["id"] not in seen:
            items.append(rebuilt)
    items.sort(key=lambda x: x.get("created_at", ""), reverse=True)
    return JSONResponse({"jobs": items})


# 注意：这个路由必须放在 /api/distill/{job_id} 之前，否则 "refs" 会被当成 job_id 吃掉
@app.get("/api/distill/refs")
def list_distill_refs() -> JSONResponse:
    """列出所有能拿去创作的蒸馏产物。

    ★ 判据从「有 distillation.json」改成「有任意一份可用的 md」（2026-12-09 修）：
      distillation.json 是蒸馏的**最后一步**才写的。跑到总纲/细纲/文风都出来了、
      只差收尾那一下崩了，目录里躺着十几万字的可用素材，原来却因为缺这一个 json
      而在取材下拉里完全消失 —— 用户看着产物文件却挂不上，只能整本重跑。

      `ready` 表示「完整」（有 distillation.json）；缺的块用 `missing` 点名，
      界面据此标「半成品」，让人自己决定要不要用。

    只做文件存在性检查，不读内容：这个接口在列表页被反复调用，几十本书
    每本读七个 md 会把界面拖住。
    """
    items: list[dict[str, Any]] = []
    if not config.DISTILL_DIR.exists():
        return JSONResponse({"refs": items})

    # 任一存在就算「有料」；顺序即「缺什么」的提示顺序
    usable = ("全书总纲.md", "世界观设定.md", "人物卡.md", "情节脉络.md",
              "章节细纲.md", "文风档案.md", "量化统计.md")

    for d in sorted(config.DISTILL_DIR.iterdir(), reverse=True):
        if not d.is_dir():
            continue
        have = [n for n in usable if (d / n).exists()]
        if not have:
            continue                      # 只有 source.md / meta.json 的目录没东西可给

        meta: dict[str, Any] = {}
        if (d / "meta.json").exists():
            try:
                meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
            except Exception:
                meta = {}

        dj = d / "distillation.json"
        data: dict[str, Any] = {}
        if dj.exists():
            try:
                data = json.loads(dj.read_text(encoding="utf-8"))
            except Exception:
                data = {}

        # 缺什么：只报「本该有却没有」的，不报「用户本来就没要」的
        missing: list[str] = []
        if "全书总纲.md" not in have:
            missing.append("全书总纲")
        if not any(n in have for n in ("文风档案.md", "量化统计.md")):
            missing.append("文风档案")
        grain = meta.get("outline_grain", 1)
        if grain not in (0,) and "章节细纲.md" not in have and not (data.get("chapter_outlines")):
            missing.append("章节细纲")

        items.append({
            "path": str(dj) if dj.exists() else "",
            "id": meta.get("id") or "",
            "name": meta.get("title") or d.name,
            "folder": d.name,
            "created_at": meta.get("created_at", ""),
            "ready": dj.exists(),
            "missing": missing,
            "stats": {
                "characters": len(data.get("characters") or {}),
                "events": len(data.get("events") or []),
                "world": len(data.get("world") or []),
                "themes": len(data.get("themes") or []),
            },
        })
    return JSONResponse({"refs": items})


@app.get("/api/distill/{job_id}")
def get_distill_job(job_id: str) -> JSONResponse:
    job = _distill_jobs.get(job_id)
    if job:
        return JSONResponse(job.to_dict())
    # 从磁盘重建
    folder = _resolve_distill_folder(job_id)
    if folder:
        rebuilt = _rebuild_distill_job(folder)
        if rebuilt:
            return JSONResponse(rebuilt)
    raise HTTPException(status_code=404, detail="蒸馏任务不存在")


@app.get("/api/distill/{job_id}/files")
def get_distill_files(job_id: str) -> JSONResponse:
    folder = _resolve_distill_folder(job_id)
    if not folder or not folder.exists():
        raise HTTPException(status_code=404, detail="蒸馏任务不存在")
    files = []
    for p in sorted(folder.glob("*.md")):
        text = p.read_text(encoding="utf-8")
        files.append({"name": p.name, "size": p.stat().st_size,
                      "preview": text[:2000], "truncated": len(text) > 2000})
    return JSONResponse({"files": files})


@app.get("/api/distill/{job_id}/download")
def download_distill_file(job_id: str, name: str):
    folder = _resolve_distill_folder(job_id)
    if not folder or not folder.exists():
        raise HTTPException(status_code=404, detail="蒸馏任务不存在")
    path = _safe_file_in(folder, name, suffix=".md")
    return FileResponse(path, filename=path.name, media_type="text/markdown; charset=utf-8")


@app.get("/api/distill/{job_id}/stream")
async def stream_distill(job_id: str) -> StreamingResponse:
    bus = _distill_buses.get(job_id)
    if bus is None:
        # 任务在磁盘上（服务重启过）：仍允许连上，只是不会再有新事件
        if not _resolve_distill_folder(job_id):
            raise HTTPException(status_code=404, detail="蒸馏任务不存在")
        bus = EventBus()
        _distill_buses[job_id] = bus

    def snapshot():
        job = _distill_jobs.get(job_id)
        if job:
            return job.to_dict()
        folder = _resolve_distill_folder(job_id)
        return _rebuild_distill_job(folder) if folder else None

    def ended():
        job = _distill_jobs.get(job_id)
        return job is None or job.status in ("done", "error", "interrupted")

    return StreamingResponse(_sse_stream(bus, snapshot, ended),
                            media_type="text/event-stream", headers=SSE_HEADERS)


@app.post("/api/distill/{job_id}/rerun")
async def rerun_distill(job_id: str) -> JSONResponse:
    """重跑一个中断的蒸馏任务。

    关键：正文从磁盘上的 source.md 重新读回来 —— 服务重启后内存里的
    job.text 已经没了，旧版因此根本无法续跑，只能让用户整本书重传一遍。
    """
    old = _distill_jobs.get(job_id)
    folder = _resolve_distill_folder(job_id)
    if folder is None:
        raise HTTPException(status_code=404, detail="蒸馏任务不存在")
    if old is None:
        old = next((j for j in _distill_jobs.values() if Path(j.output_dir) == folder), None)
    try:
        canonical_id = old.id if old else str(json.loads((folder / "meta.json").read_text(encoding="utf-8")).get("id") or job_id)
    except (OSError, ValueError):
        canonical_id = job_id
    task = _tasks.get(canonical_id)
    if task is not None and not task.done():
        raise HTTPException(status_code=409, detail="这个蒸馏任务还在运行，请先取消再重跑")
    job_id = canonical_id
    source = folder / "source.md"
    if not source.exists():
        raise HTTPException(status_code=400,
                            detail="找不到原始正文 source.md（可能是很早以前的任务），请重新上传")
    try:
        text = await asyncio.to_thread(source.read_text, encoding="utf-8")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"读取原始正文失败：{exc}") from exc
    if not text.strip():
        raise HTTPException(status_code=400, detail="原始正文为空，请重新上传")

    try:
        meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
    except Exception:
        meta = {}
    title, depth = meta.get("title", folder.name), meta.get("depth", "medium")
    # 重跑沿用上次选的细纲粒度，不然用户明明选了「每章」，重跑一次悄悄变成别的粒度
    grain = int(meta.get("outline_grain", 1) or 0)

    settings = _load_settings()
    bus = EventBus()
    job = DistillJob(job_id, title, text, depth, settings, folder,
                     event_queue=bus, outline_grain=grain)
    _distill_jobs[job_id] = job
    _distill_buses[job_id] = bus
    _tasks[job_id] = asyncio.create_task(_run_distill_guarded(job_id))
    _evict_finished_jobs()
    return JSONResponse({"job_id": job_id, "rerun": True, "chars": len(text)})


@app.delete("/api/distill/{job_id}")
async def delete_distill(job_id: str) -> JSONResponse:
    """删除蒸馏任务（软删除到 .trash，可还原）。"""
    folder = _resolve_distill_folder(job_id)
    if folder is None:
        raise HTTPException(status_code=404, detail="蒸馏任务不存在")
    task = _tasks.get(job_id)
    if task is not None and not task.done():
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
    try:
        dest = _soft_delete(folder, "distill")
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"删除失败：{exc}") from exc
    _distill_jobs.pop(job_id, None)
    _distill_buses.pop(job_id, None)
    _tasks.pop(job_id, None)
    return JSONResponse({"ok": True, "id": job_id, "trashed_to": str(dest)})


@app.patch("/api/distill/{job_id}")
def rename_distill(job_id: str, payload: RenamePayload) -> JSONResponse:
    """重命名蒸馏任务（改标题 + 同步改目录名）。"""
    folder = _resolve_distill_folder(job_id)
    if folder is None:
        raise HTTPException(status_code=404, detail="蒸馏任务不存在")
    title = (payload.title or "").strip()
    if not title:
        raise HTTPException(status_code=400, detail="标题不能为空")
    job = _distill_jobs.get(job_id)
    if job is not None and job.status == "running":
        raise HTTPException(status_code=409, detail="正在蒸馏中，请先取消再改名")
    try:
        new_dir = _rename_dir(folder, title, "book")
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"重命名目录失败：{exc}") from exc
    if job is not None:
        job.title, job.output_dir = title, new_dir
        job._save_meta()
    else:
        meta_path = new_dir / "meta.json"
        if meta_path.exists():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                meta["title"] = title
                meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
            except Exception:
                pass
    return JSONResponse({"ok": True, "id": job_id, "title": title, "output_dir": str(new_dir)})


@app.delete("/api/distill/{job_id}/task")
async def cancel_distill(job_id: str) -> JSONResponse:
    """取消蒸馏任务（旧版只有创作侧有取消接口）。"""
    task = _tasks.get(job_id)
    if task and not task.done():
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
    job = _distill_jobs.get(job_id)
    if job:
        job.status, job.error_message = "error", "已由用户取消"
        job.finished_at = time.strftime("%Y-%m-%dT%H:%M:%S")
        job.current_phase = "已取消"
        job._save_meta()
        bus = _distill_buses.get(job_id)
        if bus:
            bus.put_nowait({"event": "error", "data": {"message": "已由用户取消", **job.to_dict()},
                            "job_id": job_id, "ts": job.finished_at})
        return JSONResponse(job.to_dict())
    raise HTTPException(status_code=404, detail="蒸馏任务不存在或已结束")


# ============================================================
#  创作 API（复用 NovelFlow 多角色流水线）
# ============================================================
class RunPayload(BaseModel):
    input: dict[str, Any]
    settings: dict[str, dict[str, Any]] | None = None
    reference_path: str = ""   # 挂载的蒸馏产物 distillation.json 路径
    # 开跑前在表单里写的设定卡片：必须在这里落盘，否则第一环「背景设定」吃不到
    # （卡片是作者定的，比 AI 生成的背景优先，晚一步就白写了）
    cards: list[dict[str, Any]] | None = None


class ReviewPayload(BaseModel):
    outline: str = ""
    chapters: dict[str, str] = {}


class ChapterSelectPayload(BaseModel):
    chapter: int


class RuntimeInputPayload(BaseModel):
    skip_volume_review: bool | None = None
    skip_outline_review: bool | None = None
    skip_body_review: bool | None = None
    batch_size: int | None = None
    outline_mode: str | None = None   # ai / adopt


class MaterialPayload(BaseModel):
    """挂载素材的请求体。

    job_id 传蒸馏任务 id 或输出目录名都行（_resolve_distill_folder 两种都认）。
    keys 为 None 表示全挂，[] 表示一个都不挂（等价于清空但保留来源信息）。
    """
    job_id: str = ""
    keys: list[str] | None = None
    title: str = ""
    # True = 只动 keys 里这几块，其余原样保留（补挂 / 单块刷新）
    # False = keys 是完整目标状态，没勾的会被删掉（界面勾选框）
    merge: bool = False


class AdaptPayload(BaseModel):
    """改编请求：用户的修改意见 + 目标规模。

    opinions 是最高优先级 —— 那是作者原话，不是「建议」。
    """
    background: bool = False
    opinions: str = ""
    chapters: int = 0
    words_per_chapter: int = 0


class ReferencePayload(BaseModel):
    path: str = ""
    name: str = ""


class ChapterEditPayload(BaseModel):
    body: str


def _create_project(payload: RunPayload) -> NovelWorkflow:
    """建一个「停着」的项目：落目录、落状态，但不开跑。

    为什么要拆出这一步：取材、改编这些事都发生在「开跑之前」，
    以前必须先开跑才有项目目录，它们根本没地方落。
    """
    workflow_id = uuid.uuid4().hex[:12]
    novel_input = NovelInput.from_dict(payload.input)
    if payload.settings:
        _save_settings(_merge_settings(payload.settings))
    settings = _load_settings()
    output_dir = _unique_dir(config.CREATION_DIR, novel_input.title, "novel")
    bus = EventBus()
    wf = NovelWorkflow(workflow_id, novel_input, settings, output_dir, event_queue=bus)
    if payload.reference_path:
        try:
            wf.set_reference(payload.reference_path)
        except ValueError as exc:
            print(f"挂载参考蒸馏失败：{exc}")
    for card in (payload.cards or []):
        try:
            wf.add_card(str(card.get("kind", "character")), str(card.get("title", "")), str(card.get("body", "")))
        except ValueError as exc:
            print(f"设定卡片跳过（{card.get('title')!r}）：{exc}")
    _workflows[workflow_id] = wf
    _workflow_buses[workflow_id] = bus
    return wf


@app.post("/api/prepare")
async def prepare_workflow(payload: RunPayload) -> JSONResponse:
    """只建项目、不开跑。取材 / 改编要用到这个壳子。"""
    wf = _create_project(payload)
    return JSONResponse({
        "workflow_id": wf.id,
        "input": asdict(wf.input),
        "material": material.status(wf.output_dir),
    })


@app.post("/api/run")
async def start_workflow(payload: RunPayload) -> JSONResponse:
    wf = _create_project(payload)
    _workflow_tasks[wf.id] = asyncio.create_task(wf.run())
    return JSONResponse({"workflow_id": wf.id})


@app.post("/api/workflows/{workflow_id}/start")
async def start_prepared(workflow_id: str, payload: RunPayload) -> JSONResponse:
    """在「已经建好但没跑」的项目上开跑（取材 / 改编之后走这条路）。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    if wf.current_step or any(s.started_at or s.status == "done" for s in wf.steps.values()):
        raise HTTPException(status_code=409, detail="这本书已经开始创作，请用恢复操作继续，避免覆盖已有进度")
    if wf.status not in ("pending", "error"):
        raise HTTPException(status_code=400, detail=f"这个项目已经在跑了（{wf.status}），不能重复启动")
    task = _workflow_tasks.get(workflow_id)
    if task is not None and not task.done():
        raise HTTPException(status_code=400, detail="这个项目已经在跑了")
    if payload.input:
        wf.apply_input(payload.input)
    for card in (payload.cards or []):
        try:
            wf.add_card(str(card.get("kind", "character")), str(card.get("title", "")), str(card.get("body", "")))
        except ValueError as exc:
            print(f"设定卡片跳过（{card.get('title')!r}）：{exc}")
    wf.status = "pending"
    wf.error_message = ""
    wf._save_state()
    _workflow_tasks[workflow_id] = asyncio.create_task(wf.run())
    return JSONResponse({"workflow_id": workflow_id})


@app.post("/api/workflows/{workflow_id}/approve")
async def approve(workflow_id: str, payload: ReviewPayload) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    try:
        await wf.approve_review(payload.outline, payload.chapters)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    task = _workflow_tasks.get(workflow_id)
    if task is None or task.done():
        _workflow_tasks[workflow_id] = asyncio.create_task(wf.run())
    return JSONResponse(wf.to_dict())


class RevisePayload(BaseModel):
    feedback: str = ""


@app.post("/api/workflows/{workflow_id}/revise")
async def revise(workflow_id: str, payload: RevisePayload) -> JSONResponse:
    """审核门上的「按意见重写」：作者提一句话，只改被点名的地方。

    与 approve 的区别：approve 是「这篇可以了，往下走」；revise 是「这篇还不行，
    按我说的改，改完我自己再看」。所以它不推进流程、不动 review_event，
    改完仍停在同一个审核环节，可以反复提意见。
    """
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    # 同一时刻只允许一个修订任务在跑，否则两个流同时写 bible.md 会互相覆盖
    task = _workflow_tasks.get(workflow_id)
    if task is not None and not task.done() and not wf.status.startswith("awaiting_"):
        raise HTTPException(status_code=409, detail="正在生成中，等这一步停下来再提意见")
    try:
        async with _workflow_operation(workflow_id):
            result = await wf.revise_review(payload.feedback)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return JSONResponse(result)


@app.post("/api/workflows/{workflow_id}/retry")
async def retry(workflow_id: str) -> JSONResponse:
    """重试出错的那一步（等价于 restart 的 step 档，保留给老调用方）。"""
    return await restart(workflow_id, RestartPayload(mode="step"))


@app.post("/api/workflows/{workflow_id}/restart")
async def restart(workflow_id: str, payload: RestartPayload = RestartPayload()) -> JSONResponse:
    """出错 / 卡住之后的统一恢复入口。

    step / chapter / all 三档，代价递增。以前只有「重试本步」一种，
    某章写崩或状态错乱时项目就真的只能废掉重开一本。
    """
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    mode = (payload.mode or "step").lower()
    if mode not in ("step", "chapter", "all"):
        raise HTTPException(status_code=400, detail=f"未知的重启方式：{mode}")
    # 卡住的任务可能还挂着（状态是 running 但其实早死了），先取消再重开
    task = _workflow_tasks.get(workflow_id)
    if task is not None and not task.done():
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
    # 「卡住」最典型的样子：状态还是 running，但已经半天没有新内容了。
    # step 档要求 status == error，这里先把被我们掐断的运行落成 error，
    # 否则用户点了「重跑本步」会撞上 409，只能被迫选代价更大的档位。
    if wf.status == "running":
        wf.status = "error"
        wf.error_message = wf.error_message or "长时间无进展，已手动重启"
    try:
        if mode == "step":
            wf.prepare_retry()
        else:
            wf.prepare_restart(mode)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    bus = _workflow_buses.get(workflow_id)
    if bus is not None:
        bus.put_nowait({"event": "restart", "data": {"mode": mode, **wf.to_dict()},
                        "workflow_id": workflow_id, "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
    _workflow_tasks[workflow_id] = asyncio.create_task(wf.run())
    return JSONResponse(wf.to_dict())


@app.delete("/api/workflows/{workflow_id}/task")
async def cancel(workflow_id: str) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    task = _workflow_tasks.get(workflow_id)
    if task and not task.done():
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
    wf.status = "error"
    wf.error_message = "已由用户取消"
    from datetime import datetime
    wf.finished_at = datetime.now().isoformat(timespec="seconds")
    wf._save_state()
    bus = _workflow_buses.get(workflow_id)
    if bus is not None:
        bus.put_nowait({"event": "error", "data": wf.to_dict()})
    return JSONResponse(wf.to_dict())


@app.post("/api/workflows/{workflow_id}/select-chapter")
async def select_chapter(workflow_id: str, payload: ChapterSelectPayload) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    try:
        wf.set_next_chapter(payload.chapter)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    task = _workflow_tasks.get(workflow_id)
    if task is None or task.done():
        _workflow_tasks[workflow_id] = asyncio.create_task(wf.run())
    return JSONResponse(wf.to_dict())


@app.patch("/api/workflows/{workflow_id}/input")
async def update_input(workflow_id: str, payload: RuntimeInputPayload) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    wf.update_input(payload.model_dump(exclude_none=True))
    return JSONResponse(wf.to_dict())


class WaivePayload(BaseModel):
    what: str
    reason: str = ""
    until: int = 0


@app.post("/api/workflows/{workflow_id}/waive")
async def waive_thread(workflow_id: str, payload: WaivePayload) -> JSONResponse:
    """给一条伏笔开豁免单：限期告警跳过它（until>0 为暂时豁免）。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    item = wf.waive_thread(payload.what, payload.reason, payload.until)
    return JSONResponse({"ok": True, "waiver": item, "waivers": wf.list_waivers()})


@app.get("/api/workflows/{workflow_id}/waivers")
async def list_waivers(workflow_id: str) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    return JSONResponse({"waivers": wf.list_waivers()})


@app.get("/api/workflows/{workflow_id}/promises")
async def promise_report(workflow_id: str) -> JSONResponse:
    """伏笔承诺对账视图：细纲承诺 × 当前状态 × 豁免单。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    return JSONResponse(wf.promise_report())


@app.get("/api/workflows")
def list_workflows(light: int = 0, limit: int = 0) -> JSONResponse:
    """列表接口。

    light=1 → 用 to_dict(False) 去掉每个 step 的正文，历史列表不再把
    背景设定 / 卷规划 / 细纲全文一起搬到前端（以前每次加载首页都要传一遍）。
    """
    items = [w.to_dict(include_outputs=not light) for w in _workflows.values()]
    items.sort(key=lambda x: x.get("created_at", ""), reverse=True)
    if limit and limit > 0:
        items = items[:limit]
    return JSONResponse({"workflows": items})


@app.get("/api/workflows/{workflow_id}")
def get_workflow(workflow_id: str) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    return JSONResponse(wf.to_dict())


@app.patch("/api/workflows/{workflow_id}")
def rename_workflow(workflow_id: str, payload: RenamePayload) -> JSONResponse:
    """重命名一部小说：改标题 + 同步改目录名。

    目录名跟着走，用户直接在访达里翻 data/小说创作 也能对上号。
    运行中不给改名 —— 后台正在往旧路径写章节，改名会让写入落到别处。
    """
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    title = (payload.title or "").strip()
    if not title:
        raise HTTPException(status_code=400, detail="标题不能为空")
    task = _workflow_tasks.get(workflow_id)
    if task is not None and not task.done():
        raise HTTPException(status_code=409, detail="正在生成中，请先停止或等待完成再改名")
    if title == wf.input.title:
        return JSONResponse(wf.to_dict())
    old_dir = Path(wf.output_dir)
    old_title = wf.input.title
    _check_workflow_operation(workflow_id)
    wf.input.title = title
    try:
        new_dir = _rename_dir(old_dir, title, "novel")
    except OSError as exc:
        wf.input.title = old_title
        raise HTTPException(status_code=500, detail=f"重命名目录失败：{exc}") from exc
    wf.output_dir = new_dir
    if wf.archive_path:
        wf.archive_path = str(new_dir / "final" / Path(wf.archive_path).name)
    wf._save_project()   # project.json 里写的是标题，得跟着落盘
    wf._save_state()     # state.json 里存了 output_dir 绝对路径
    return JSONResponse(wf.to_dict())


@app.delete("/api/workflows/{workflow_id}")
async def delete_workflow(workflow_id: str) -> JSONResponse:
    """删除创作项目（软删除到 .trash，可在回收站里还原）。

    旧版没有删除入口，写废的项目只能自己去访达里翻目录删。
    """
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    task = _workflow_tasks.get(workflow_id)
    if task is not None and not task.done():
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
    info = {"id": workflow_id, "title": wf.input.title, "output_dir": str(wf.output_dir)}
    try:
        dest = _soft_delete(Path(wf.output_dir), "creation")
        info["trashed_to"] = str(dest)
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"删除失败：{exc}") from exc
    _workflows.pop(workflow_id, None)
    _workflow_tasks.pop(workflow_id, None)
    bus = _workflow_buses.pop(workflow_id, None)
    if bus is not None:
        bus.put_nowait({"event": "deleted", "data": info,
                        "workflow_id": workflow_id, "ts": time.strftime("%Y-%m-%dT%H:%M:%S")})
    return JSONResponse({"ok": True, **info})


@app.get("/api/trash")
def list_trash(kind: str = "") -> JSONResponse:
    """回收站列表。kind 可传 creation / distill 过滤。"""
    return JSONResponse({"items": _list_trash(kind)})


@app.post("/api/trash/{name}/restore")
def restore_trash(name: str, kind: str = "creation") -> JSONResponse:
    """把回收站里的项目放回原位，并重新挂载到运行列表。"""
    if kind not in ("creation", "distill") or name in (".", "..") or Path(name).name != name:
        raise HTTPException(status_code=400, detail="回收站项目无效")
    folder = config.TRASH_DIR / kind / name
    if not folder.is_dir():
        raise HTTPException(status_code=404, detail="回收站里没有这个项目")
    origin = ""
    meta_file = folder / ".origin.json"
    if meta_file.exists():
        try:
            origin = json.loads(meta_file.read_text(encoding="utf-8")).get("origin", "")
        except Exception:
            origin = ""
    default_parent = config.CREATION_DIR if kind == "creation" else config.DISTILL_DIR
    # Origins may refer to a previous location after moving the whole app.
    target = default_parent / (Path(origin).name if origin else folder.name)
    if target.exists():
        # 原位已经有同名的了（删掉后又新建了一本），换个名字进来，谁都不覆盖
        target = target.parent / f"{target.name}-{random.randint(1000, 9999)}"
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(folder), str(target))
    meta_file = target / ".origin.json"
    if meta_file.exists():
        meta_file.unlink()
    if kind == "creation":
        try:
            bus = EventBus()
            wf = NovelWorkflow.restore(target, _load_settings(), bus)
            _workflows[wf.id] = wf
            _workflow_buses[wf.id] = bus
        except Exception as exc:
            return JSONResponse({"ok": True, "restored_to": str(target),
                                 "warning": f"文件已还原，但重新加载失败：{exc}"})
    return JSONResponse({"ok": True, "restored_to": str(target), "kind": kind})


@app.delete("/api/trash/{name}")
def purge_trash(name: str, kind: str = "creation") -> JSONResponse:
    """彻底删除（不可恢复）。回收站清理由用户显式触发。"""
    if kind not in ("creation", "distill") or name in (".", "..") or Path(name).name != name:
        raise HTTPException(status_code=400, detail="回收站项目无效")
    folder = config.TRASH_DIR / kind / name
    if not folder.is_dir():
        raise HTTPException(status_code=404, detail="回收站里没有这个项目")
    shutil.rmtree(folder)
    return JSONResponse({"ok": True, "name": Path(name).name})


class DocPayload(BaseModel):
    kind: str
    text: str = ""
    chapter: int | None = None


@app.get("/api/workflows/{workflow_id}/doc")
def get_doc(workflow_id: str, kind: str, chapter: int | None = None) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    try:
        return JSONResponse({"kind": kind, "text": wf.doc_text(kind, chapter)})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.put("/api/workflows/{workflow_id}/doc")
def put_doc(workflow_id: str, payload: DocPayload) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    try:
        return JSONResponse(wf.update_doc(payload.kind, payload.text, payload.chapter))
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


class CardPayload(BaseModel):
    kind: str = "character"
    title: str = ""
    body: str = ""


# 设定卡片：作者自己写的人物 / 世界观 / 灵感，写章节时按相关度注入提示词。
# 与 `doc` 接口分开，是因为卡片的增删改是常态操作，不该跟「整份文档覆盖」混在一起。
@app.get("/api/workflows/{workflow_id}/cards")
def list_cards(workflow_id: str) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    return JSONResponse({"cards": wf.cards(), "kinds": list(CARD_KINDS), "kind_labels": CARD_KIND_LABEL})


@app.post("/api/workflows/{workflow_id}/cards")
def create_card(workflow_id: str, payload: CardPayload) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    try:
        return JSONResponse(wf.add_card(payload.kind, payload.title, payload.body))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.put("/api/workflows/{workflow_id}/cards/{card_id}")
def edit_card(workflow_id: str, card_id: str, payload: CardPayload) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    try:
        return JSONResponse(wf.update_card(card_id, payload.kind or None, payload.title, payload.body))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.delete("/api/workflows/{workflow_id}/cards/{card_id}")
def remove_card(workflow_id: str, card_id: str) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    try:
        wf.delete_card(card_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return JSONResponse({"ok": True})


@app.get("/api/workflows/{workflow_id}/chapters")
def get_chapters(workflow_id: str, light: int = 0) -> JSONResponse:
    """章节列表。light=1 只回摘要（不含正文），供侧边栏用。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    index = wf.chapter_index()
    chapters = []
    for no in sorted(index):
        e = index[no]
        # 标题和字数来自持久化索引，不读正文 —— 列表刷新因此是 O(1)
        chapters.append({
            "no": no,
            "has_draft": bool(e.get("draft")),
            "has_polished": bool(e.get("polished")),
            "memory_updated": bool(e.get("memory_updated")),
            "words": int(e.get("words") or 0),
            "title": e.get("title") or "",
        })
    return JSONResponse({"chapters": chapters})


@app.get("/api/workflows/{workflow_id}/chapters/{no}")
def get_chapter(workflow_id: str, no: int) -> JSONResponse:
    """单章正文（阅读 / 编辑面板用）。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    if no not in wf.chapter_index():
        raise HTTPException(status_code=404, detail="该章节尚未生成")
    c = wf._chapter(no)     # 点开具体某一章才加载正文
    body = c.get("polished") or c.get("draft") or ""
    outline = wf._read(f"outline/chapters/{no:03d}.md")
    return JSONResponse({
        "no": no, "draft": c.get("draft", ""), "polished": c.get("polished", ""),
        "body": body, "title": _chapter_title(body), "outline": outline,
        "history": _chapter_history(wf, no),
    })


@app.get("/api/workflows/{workflow_id}/chapters/{no}/review")
def get_chapter_review(workflow_id: str, no: int) -> JSONResponse:
    """单章机器审稿报告（R4）：receipts/{no:03d}-review.json；没有就 404。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    path = Path(wf.output_dir) / "receipts" / f"{no:03d}-review.json"
    if not path.exists():
        raise HTTPException(status_code=404, detail="该章尚无机器审稿报告")
    try:
        report = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        raise HTTPException(status_code=500, detail="审稿报告损坏")
    return JSONResponse(report)


@app.get("/api/workflows/{workflow_id}/reviews")
def list_reviews(workflow_id: str) -> JSONResponse:
    """全书审稿摘要（列表页用）：每章一行计数，避免一次拉全部 findings。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    rows: list[dict[str, Any]] = []
    rdir = Path(wf.output_dir) / "receipts"
    if rdir.exists():
        for p in sorted(rdir.glob("*-review.json")):
            try:
                r = json.loads(p.read_text(encoding="utf-8"))
                rows.append({"no": r.get("chapter"), "must": r.get("must_fix_count", 0),
                             "suggest": r.get("suggest_count", 0), "minor": r.get("minor_count", 0)})
            except Exception:
                continue
    return JSONResponse({"rows": rows, "total_must": sum(r["must"] for r in rows)})


@app.put("/api/workflows/{workflow_id}/chapters/{no}")
def save_chapter(workflow_id: str, no: int, payload: ChapterEditPayload) -> JSONResponse:
    """保存对章节正文的手工修改（后端 approve 一直支持 chapter_edits，前端之前没接）。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    if wf.status == "running":
        raise HTTPException(status_code=409, detail="正在生成中，请等当前步骤结束再保存修改")
    if no not in wf.chapter_index():
        raise HTTPException(status_code=404, detail="该章节尚未生成")
    body = (payload.body or "").strip()
    if not body:
        raise HTTPException(status_code=400, detail="正文不能为空")
    wf._chapter(no)["polished"] = body
    wf._write(f"chapters/{no:03d}-polished.md", body)   # 顺带刷新索引里的标题/字数
    if wf.archive_path:
        chapters = [wf._chapter(n) for n in sorted(wf.chapter_index())]
        full = "# " + wf.input.title + "\n\n" + "\n\n".join(c.get("polished") or c.get("draft", "") for c in chapters)
        write_text(Path(wf.archive_path), full.strip() + "\n")
    wf._save_state()
    return JSONResponse({"ok": True, "no": no, "words": len(re.sub(r"\s", "", body))})


def _chapter_title(body: str) -> str:
    """从正文首行抽出章节标题，列表里好认。"""
    for line in (body or "").splitlines():
        line = line.strip().lstrip("#").strip()
        if line:
            return line[:40]
    return ""


def _chapter_history(wf: Any, no: int) -> list[dict[str, Any]]:
    """列出该章保留的历史版本（重新生成一章不再永久丢掉上一版）。"""
    out: list[dict[str, Any]] = []
    hist = Path(wf.output_dir) / ".history"
    if not hist.exists():
        return out
    for p in sorted(hist.glob(f"{no:03d}-*.md"), reverse=True)[:20]:
        try:
            text = p.read_text(encoding="utf-8")
        except Exception:
            continue
        out.append({"name": p.name, "size": p.stat().st_size,
                    "words": len(re.sub(r"\s", "", text)), "preview": text[:400]})
    return out


@app.post("/api/workflows/{workflow_id}/reference")
def set_reference(workflow_id: str, payload: ReferencePayload) -> JSONResponse:
    """给创作项目挂载 / 卸载一份参考蒸馏产物。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    if not payload.path:
        wf.reference, wf.reference_name, wf.reference_path = {}, "", ""
        wf._save_state()
        return JSONResponse({"ok": True, "reference_name": ""})
    try:
        wf.set_reference(payload.path, payload.name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    wf._save_state()
    return JSONResponse({"ok": True, "reference_name": wf.reference_name, "reference_path": wf.reference_path})

# ---------------------------------------------------------------- 素材箱（取材）
# 素材是「复制」进项目目录的，不是引用：挂完以后把蒸馏任务删了，这本书照样能写。
@app.get("/api/workflows/{workflow_id}/material")
def get_material(workflow_id: str) -> JSONResponse:
    """本项目素材箱的现状：哪几块挂了、多少字、有没有被手改、有什么告警。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    idx = material.load_index(wf.output_dir)
    return JSONResponse({
        "blocks": material.status(wf.output_dir),
        "source": idx.get("source") or {},
        "mounted_at": idx.get("mounted_at", ""),
    })


@app.post("/api/workflows/{workflow_id}/material")
def mount_material(workflow_id: str, payload: MaterialPayload) -> JSONResponse:
    """把一份蒸馏产物的若干块复制进本项目素材箱。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    if not payload.job_id:
        raise HTTPException(status_code=400, detail="请先选择一份蒸馏产物")
    folder = _resolve_distill_folder(payload.job_id)
    if not folder:
        raise HTTPException(status_code=404, detail="找不到这份蒸馏产物")
    try:
        idx = material.mount(wf.output_dir, folder, keys=payload.keys,
                             job_id=payload.job_id, title=payload.title,
                             merge=payload.merge)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    wf._save_state()
    return JSONResponse({
        "ok": True,
        "blocks": material.status(wf.output_dir),
        "source": idx.get("source") or {},
        "overwritten": idx.get("overwritten") or [],
        "ignored": idx.get("ignored") or [],
    })


@app.delete("/api/workflows/{workflow_id}/material")
def clear_material(workflow_id: str) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    material.clear(wf.output_dir)
    wf._save_state()
    return JSONResponse({"ok": True, "blocks": material.status(wf.output_dir)})


@app.delete("/api/workflows/{workflow_id}/material/{key}")
def unmount_material(workflow_id: str, key: str) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    material.unmount(wf.output_dir, key)
    wf._save_state()
    return JSONResponse({"ok": True, "blocks": material.status(wf.output_dir)})


@app.get("/api/workflows/{workflow_id}/material/{key}")
def read_material_block(workflow_id: str, key: str) -> JSONResponse:
    """读一块的全文，给界面上的「看一眼 / 手改」用。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    text = material.read_block(wf.output_dir, key)
    if not text:
        raise HTTPException(status_code=404, detail="这一块还没挂载")
    return JSONResponse({"key": key, "content": text, "chars": len(text)})


# ---------------------------------------------------------------- 表单草稿
class DraftPayload(BaseModel):
    """创作准备页的草稿：表单 + 改编意见。

    为什么要有这个接口：意见框原来只活在浏览器内存里（20:32 之前连 localStorage 都没存），
    用户写半小时的意见，页面一刷新就没了 —— 2026-12-10 真出过这事，找不回来。
    现在每次输入都落进项目目录的 draft.json，换浏览器、清缓存、断电都还在。
    """
    input: dict | None = None
    opinions: str = ""
    chapters: int | None = None
    words: int | None = None


def _draft_path(wf) -> str:
    return os.path.join(wf.output_dir, "draft.json")


@app.get("/api/workflows/{workflow_id}/draft")
def get_draft(workflow_id: str) -> JSONResponse:
    """读草稿。没有就返回 draft: null，不是 404 —— 界面好处理。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    p = _draft_path(wf)
    if not os.path.isfile(p):
        return JSONResponse({"draft": None})
    try:
        with open(p, encoding="utf-8") as f:
            return JSONResponse({"draft": json.load(f)})
    except Exception:
        return JSONResponse({"draft": None})


@app.post("/api/workflows/{workflow_id}/draft")
def save_draft(workflow_id: str, payload: DraftPayload) -> JSONResponse:
    """存草稿。先写 .tmp 再原子替换，避免写一半断电留下半截 JSON。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    data = {
        "input": payload.input or {},
        "opinions": payload.opinions or "",
        "chapters": payload.chapters or 0,
        "words": payload.words or 0,
        "saved_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    p = _draft_path(wf)
    tmp = p + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, p)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"草稿保存失败：{exc}") from exc
    return JSONResponse({"ok": True, "saved_at": data["saved_at"]})


@app.delete("/api/workflows/{workflow_id}/draft")
def clear_draft(workflow_id: str) -> JSONResponse:
    """开写/新建作品后把草稿清掉，免得下次打开又冒出上一次的意见。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    p = _draft_path(wf)
    for f in (p, p + ".tmp"):
        try:
            if os.path.isfile(f):
                os.remove(f)
        except Exception:
            pass
    return JSONResponse({"ok": True})


@app.get("/api/distill/{job_id}/parts")
def get_distill_parts(job_id: str) -> JSONResponse:
    """看一份蒸馏产物能拆出哪几块（给「取材」界面的复选框用）。

    不缓存：读七个 md 文件而已，比缓存失效的 bug 便宜。
    """
    folder = _resolve_distill_folder(job_id)
    if not folder:
        raise HTTPException(status_code=404, detail="蒸馏任务不存在")
    built = parts_mod.build_parts(folder)
    return JSONResponse({"job_id": job_id, "blocks": [p.to_dict() for p in built]})


# ---------------------------------------------------------------- 改编
@app.get("/api/workflows/{workflow_id}/adapt")
def get_adapt_plan(workflow_id: str) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    task = _workflow_operations.get(workflow_id)
    job = adapt.load_job(wf.output_dir)
    running = bool(task and not task.done())
    if job.get("status") == "running" and not running:
        job.update(status="interrupted", error="服务已重启，方案生成中断，可点击重新生成",
                   finished_at=time.strftime("%Y-%m-%dT%H:%M:%S"))
        adapt.save_job(wf.output_dir, job)
    return JSONResponse({"plan": adapt.load_plan(wf.output_dir),
                         "running": running, "task": job,
                         "phase": job.get("phase") or getattr(wf, "adapt_phase", "")})


async def _generate_adapt(wf, payload: AdaptPayload) -> dict:
    job = adapt.load_job(wf.output_dir)
    try:
        plan = await adapt.run_adapt(wf, payload.opinions,
            payload.chapters or wf.input.chapters,
            payload.words_per_chapter or wf.input.words_per_chapter)
        job.update(status="done", phase="方案已生成", error="",
                   finished_at=time.strftime("%Y-%m-%dT%H:%M:%S"))
        adapt.save_job(wf.output_dir, job)
        return plan
    except asyncio.CancelledError:
        job = adapt.load_job(wf.output_dir)
        job.update(status="interrupted", error="服务关闭，方案生成中断，可重新生成",
                   finished_at=time.strftime("%Y-%m-%dT%H:%M:%S"))
        adapt.save_job(wf.output_dir, job)
        raise
    except Exception as exc:
        job = adapt.load_job(wf.output_dir)
        job.update(status="error", error=str(exc), finished_at=time.strftime("%Y-%m-%dT%H:%M:%S"))
        adapt.save_job(wf.output_dir, job)
        raise
    finally:
        await wf.llm.close()


async def _run_adapt_background(wf, payload: AdaptPayload) -> None:
    try:
        await _generate_adapt(wf, payload)
    except Exception:
        # Error is persisted and returned by GET /adapt to every browser tab.
        pass
    finally:
        if _workflow_operations.get(wf.id) is asyncio.current_task():
            _workflow_operations.pop(wf.id, None)


@app.post("/api/workflows/{workflow_id}/adapt")
async def run_adapt(workflow_id: str, payload: AdaptPayload) -> JSONResponse:
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    if wf.status not in ("pending", "error") or wf.current_step:
        raise HTTPException(status_code=409, detail="改编需要在开始创作之前完成")
    if not payload.opinions.strip():
        raise HTTPException(status_code=400, detail="请先写下你想怎么改（哪怕一句话也行）")
    _check_workflow_operation(workflow_id)
    missing = [b["name"] for b in material.status(wf.output_dir)
               if b["key"] in adapt.REQUIRED_BLOCKS and not b["mounted"]]
    if missing:
        raise HTTPException(status_code=400, detail="请先挂载素材：" + "、".join(missing))
    job = {"id": uuid.uuid4().hex[:12], "status": "running", "phase": "准备生成新书方案",
           "started_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "error": "", "finished_at": ""}
    adapt.save_job(wf.output_dir, job)
    if payload.background:
        _workflow_operations[workflow_id] = asyncio.create_task(_run_adapt_background(wf, payload))
        return JSONResponse({"ok": True, "workflow_id": wf.id, "task": job, "running": True}, status_code=202)
    try:
        async with _workflow_operation(workflow_id):
            plan = await _generate_adapt(wf, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"改编失败：{exc}") from exc
    return JSONResponse({"ok": True, "plan": plan})


@app.post("/api/workflows/{workflow_id}/adapt/apply")
def apply_adapt_plan(workflow_id: str) -> JSONResponse:
    """把方案落地：素材换成新的、基本信息表填好。"""
    wf = _workflows.get(workflow_id)
    if not wf:
        raise HTTPException(status_code=404, detail="工作流不存在")
    _check_workflow_operation(workflow_id)
    if wf.status not in ("pending", "error") or wf.current_step:
        raise HTTPException(status_code=409, detail="这本书已经开始创作，不能覆盖成改编方案")
    try:
        result = adapt.apply_plan(wf)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return JSONResponse({"ok": True, **{k: v for k, v in result.items() if k != "plan"},
                         "blocks": material.status(wf.output_dir),
                         "input": asdict(wf.input)})



@app.get("/api/workflows/{workflow_id}/stream")
async def stream_workflow(workflow_id: str) -> StreamingResponse:
    bus = _workflow_buses.get(workflow_id)
    if bus is None:
        raise HTTPException(status_code=404, detail="工作流不存在")

    def snapshot():
        wf = _workflows.get(workflow_id)
        return wf.to_dict() if wf else None

    def ended():
        wf = _workflows.get(workflow_id)
        return wf is None or wf.status in ("done", "error")

    return StreamingResponse(_sse_stream(bus, snapshot, ended),
                            media_type="text/event-stream", headers=SSE_HEADERS)


@app.get("/api/workflows/{workflow_id}/download")
def download_archive(workflow_id: str):
    wf = _workflows.get(workflow_id)
    if not wf or not wf.archive_path:
        raise HTTPException(status_code=404, detail="全书尚未生成")
    path = Path(wf.archive_path)
    if not path.exists():
        raise HTTPException(status_code=404, detail="全书文件不存在")
    return FileResponse(path, filename=path.name, media_type="text/markdown; charset=utf-8")


# ============================================================
#  扫榜选题（A6）—— 抓番茄分榜 → 题材热度表
# ============================================================
# 产物写到 <数据目录>/扫榜/{YYYYMMDD-HHMMSS}/，跟 蒸馏/ 小说创作/ 一个层级，
# 这样整个 data/ 一搬就走，不会像以前那样落在「启动时的工作目录」里。
MARKET_DIR = config.BASE_DIR / "扫榜"
# 正在跑的任务只放内存：扫一轮 30 秒左右，跑完结果就落盘了，
# 重启服务后从磁盘读历史即可，不需要恢复内存里的任务。
_market_jobs: dict[str, dict[str, Any]] = {}


class MarketScanPayload(BaseModel):
    """扫榜请求。

    `genders` 用番茄的口径：1=男频、0=女频。
    `categories` 留空 = 该性别的全部分类；填了就按分类名（或 id）过滤。
    `depth` = 每个榜翻几页（1 页 10 本，上限 10 页 = 100 本；默认 3 页）。
    """
    genders: list[int] = [1]
    categories: list[str] = []
    depth: int = market_scan.DEFAULT_DEPTH


def _market_job_public(job: dict[str, Any]) -> dict[str, Any]:
    """只回给前端能序列化的字段（`task` 这类内部引用不能出去）。"""
    return {k: v for k, v in job.items() if k != "task"}


@app.post("/api/market/scan")
async def start_market_scan(payload: MarketScanPayload | None = None) -> JSONResponse:
    """起一轮扫榜。立刻返回 job_id，进度用 GET /api/market/scan/{job_id} 轮询。

    为什么不直接同步返回结果：男频 19 个分类 × 2 个榜 × 3 页 = 114 个请求，
    全量（每榜 10 页）是 380 个，要一两分钟。挂在一次 HTTP 请求上，
    前端只能干等，中途也没有进度可看。
    """
    genders = [g for g in ((payload.genders if payload else None) or [1])
               if g in market_scan.GENDERS] or [1]
    categories = [c.strip() for c in ((payload.categories if payload else None) or []) if c.strip()]
    depth = int((payload.depth if payload else None) or market_scan.DEFAULT_DEPTH)
    depth = max(1, min(market_scan.MAX_PAGES, depth))

    job_id = uuid.uuid4().hex[:12]
    out_dir = MARKET_DIR / (time.strftime("%Y%m%d-%H%M%S") + "-" + job_id[:6])
    job: dict[str, Any] = {
        "id": job_id,
        "status": "running",
        "phase": "准备中",
        "done": 0,
        "total": 0,
        "error": "",
        "dir": str(out_dir),
        "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "result": None,
    }
    _market_jobs[job_id] = job

    def progress(done: int, total: int, label: str) -> None:
        job["done"] = done
        job["total"] = total
        job["phase"] = label

    async def run() -> None:
        try:
            books, notes, meta = await market_scan.fetch_fanqie(
                genders, categories, progress, depth=depth)
            job["result"] = market_scan.write_outputs(books, notes, out_dir, meta)
            job["status"] = "done"
            job["phase"] = "完成"
        except Exception as exc:  # 抓取失败要让人看见原因，不能只留个空白页
            job["status"] = "error"
            job["phase"] = "出错"
            job["error"] = str(exc)

    job["task"] = asyncio.create_task(run())
    return JSONResponse({"job_id": job_id})


@app.get("/api/market/scan/{job_id}")
def get_market_scan(job_id: str) -> JSONResponse:
    job = _market_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="扫榜任务不存在（服务可能重启过）")
    return JSONResponse(_market_job_public(job))


@app.get("/api/market/categories")
async def market_categories(gender: int = 1) -> JSONResponse:
    """某个性别的分类表（页面上的 tab），给「分类多选」用。

    不写死在代码里：番茄的分类会新增/合并，写死的那种表半年后就不准了。
    """
    if gender not in market_scan.GENDERS:
        raise HTTPException(status_code=400, detail="gender 只能是 1（男频）或 0（女频）")
    try:
        cats = await market_scan.fetch_categories(gender)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"拿不到番茄分类表：{exc}") from exc
    return JSONResponse({"gender": gender, "categories": cats})


@app.get("/api/market/book/{book_id}/chapters")
async def market_book_chapters(book_id: str, n: int = 10, content: int = 1) -> JSONResponse:
    """扫榜里点开一本书，看它前 N 章的正文。

    扫榜本身只存书目元信息（一本几百字），正文一律现抓 —— 一轮扫几百本，
    把正文落库既没必要也扛不住，而且扫榜要回答的是「写什么题材」，
    不是「这本写得好不好」。读完题材再来看正文，是两步。

    ⚠️ 番茄未登录只给前 10 章全文（每章 2000 字上下）；第 11 章起接口照返 200，
    但正文只有开头一两百字，`is_preview` 会把这个区别标出来，别当成抓失败。
    `content=0` 只回章名和字数，不拖正文。
    """
    try:
        data = await fanqie_chapter.fetch_free_chapters(
            book_id, n=n, include_content=bool(content))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"抓不到这本书的章节：{exc}") from exc
    return JSONResponse(data)


@app.get("/api/market/book/{book_id}/chapters.txt")
async def market_book_chapters_text(book_id: str, n: int = 10) -> PlainTextResponse:
    """同一份内容的纯文本版 —— 存成 txt，或者整段丢给 AI 看。"""
    try:
        data = await fanqie_chapter.fetch_free_chapters(book_id, n=n, include_content=True)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"抓不到这本书的章节：{exc}") from exc
    return PlainTextResponse(fanqie_chapter.render_text(data))


@app.get("/api/market/scans")
def list_market_scans() -> JSONResponse:
    """历史扫榜：按目录名倒序（目录名就是时间戳，天然可排）。"""
    items: list[dict[str, Any]] = []
    if MARKET_DIR.exists():
        for folder in sorted((p for p in MARKET_DIR.iterdir() if p.is_dir()), reverse=True):
            data = folder / "books.json"
            if not data.exists():
                continue
            try:
                payload = json.loads(data.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            agg = payload.get("aggregate") or {}
            dist = agg.get("distribution") or []
            items.append({
                "id": folder.name,
                "scanned_at": (payload.get("meta") or {}).get("scanned_at", ""),
                "books": agg.get("total_books", 0),
                "categories": len(dist),
                "top": dist[0].get("category", "") if dist else "",
            })
    return JSONResponse({"scans": items[:60]})


@app.get("/api/market/scans/{scan_id}")
def get_market_scan_result(scan_id: str) -> JSONResponse:
    """读一次历史扫榜的完整结果（books.json 原样返回）。"""
    if not re.fullmatch(r"[\w\-.]+", scan_id):
        raise HTTPException(status_code=400, detail="扫榜 id 不合法")
    data = MARKET_DIR / scan_id / "books.json"
    if not data.exists():
        raise HTTPException(status_code=404, detail="这次扫榜不存在")
    try:
        payload = json.loads(data.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=500, detail=f"读取扫榜结果失败：{exc}") from exc
    return JSONResponse(payload)


# ===== 静态页面（多页，最后挂载） =====
@app.get("/distill", include_in_schema=False)
@app.get("/create", include_in_schema=False)
@app.get("/config", include_in_schema=False)
@app.get("/prompts", include_in_schema=False)
@app.get("/read", include_in_schema=False)
@app.get("/market", include_in_schema=False)
def _page_alias(request: Request):
    """便捷短链：/distill -> /distill.html"""
    return RedirectResponse(url=request.url.path + ".html", status_code=307)


if STATIC_DIR.exists():
    app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")


# lifespan 在这里挂上：它依赖上面才建好的任务表，且路由全部注册完后再挂
# 更符合「启动 → 恢复 → 提供服务 → 关闭时收尾」的顺序。
app.router.lifespan_context = lifespan
