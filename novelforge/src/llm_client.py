"""通用 LLM 客户端：兼容所有 OpenAI 风格 API。

传输层可切换：
    httpx     —— 默认，标准 Python HTTP 客户端
    curl_cffi —— 伪装浏览器 TLS/HTTP2 指纹，用于穿过 Cloudflare 等 bot 防护

健壮性增强：
    - base_url 归一化（OpenAI / DeepSeek / Kimi / Ollama / LM Studio / vLLM / Azure 等变体）
    - 显式代理（proxy_url）与环境代理自动识别
    - 瞬态失败（5xx / 429 / 连接重置 / 超时）指数退避自动重试
    - 每个角色可配置「备用端点」，主端点失败时自动切换
    - SSE 容错解析（兼容 \\r\\n、缺换行、多 JSON 挤行、delta.text 等）
    - 每次测试 / 调用失败写入本地历史（config/api_log.jsonl）
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from dataclasses import asdict, dataclass
from typing import Any, AsyncIterator

import httpx

try:
    from curl_cffi.requests import AsyncSession as CurlSession
    CURL_CFFI_AVAILABLE = True
except ImportError:  # 未安装时保持可用，仅 httpx 传输
    CurlSession = None  # type: ignore[assignment]
    CURL_CFFI_AVAILABLE = False


SDK_UA = "OpenAI/Python 1.55.0"
BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

# 视为「可重试」的 HTTP 状态；0 表示网络层错误（无响应）
RETRYABLE_STATUS = frozenset({0, 429, 500, 502, 503, 504})

# 拉模型列表是轻量 GET，不该沿用创作的 300 秒超时；死域名要能快速报错
_MODELS_TIMEOUT = 30.0


def _host(url: str) -> str:
    try:
        return url.split("/", 3)[2] if "//" in url else url
    except Exception:
        return str(url)


def _short(text: Any, n: int = 240) -> str:
    s = str(text or "")
    return s if len(s) <= n else s[:n] + "…"


def _is_retryable_status(status: int) -> bool:
    return status in RETRYABLE_STATUS


def _extract_model_ids(data: Any) -> list[str] | None:
    """从各家 /models 返回体里挖出模型 id 列表。

    各家的形状并不统一，这里统一兜住：
        OpenAI / DeepSeek / 中转站 → {"data": [{"id": "..."}]}
        Ollama                     → {"models": [{"name": "..."}]}
        LM Studio / vLLM           → {"data": [{"id": "..."}]} 或 [{"id": ...}]
        少数网关                    → {"result": [...]} / {"items": [...]}
    认不出结构时返回 None（调用方据此报「端点没有返回模型列表」）。
    """
    def rows(x: Any) -> list[Any] | None:
        if isinstance(x, dict):
            for k in ("data", "models", "result", "items"):
                v = x.get(k)
                if isinstance(v, (list, tuple)):
                    return list(v)
            return None
        if isinstance(x, (list, tuple)):
            return list(x)
        return None

    items = rows(data)
    if items is None:
        return None
    out: list[str] = []
    for it in items:
        name = ""
        if isinstance(it, str):
            name = it.strip()
        elif isinstance(it, dict):
            for k in ("id", "name", "model"):
                v = it.get(k)
                if isinstance(v, str) and v.strip():
                    name = v.strip()
                    break
        if name and name not in out:   # 去重保序
            out.append(name)
    return out


@dataclass
class LLMConfig:
    """单个角色的 LLM 配置"""
    api_key: str = ""
    base_url: str = "https://api.openai.com/v1"
    model: str = "gpt-4o-mini"
    temperature: float = 0.8
    max_tokens: int = 4096
    timeout: int = 300
    transport: str = "httpx"          # httpx | curl_cffi
    impersonate: str = "chrome124"    # 仅 curl_cffi 生效
    user_agent: str = ""              # 留空则按传输层自动选择
    proxy_url: str = ""              # 显式代理；留空则读取环境变量
    retries: int = 2                 # 瞬态失败重试次数
    fallback: "LLMConfig | None" = None  # 备用端点，主端点失败时自动切换

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any] | None) -> "LLMConfig":
        data = data or {}
        transport = str(data.get("transport", "httpx")).strip().lower()
        if transport not in {"httpx", "curl_cffi"}:
            transport = "httpx"
        try:
            retries = max(0, min(int(data.get("retries", 2)), 5))
        except (TypeError, ValueError):
            retries = 2
        raw_fb = data.get("fallback")
        fallback = None
        if isinstance(raw_fb, dict) and (raw_fb.get("base_url") or raw_fb.get("api_key")):
            # 只用备用端点的显式字段，避免把 fallback 再次回灌自身造成递归
            #
            # api_key 留空时回落主端点的 Key：只为兼容「同一服务商换备用域名」
            # （中转/镜像常有多个域名共用一把 Key）。换了服务商就必须在配置页
            # 给备用端点单独填 Key —— 配置页会在这种情况下给出提示。
            fallback = cls(
                api_key=str(raw_fb.get("api_key", "")).strip() or (str(data.get("api_key", "")).strip()),
                base_url=str(raw_fb.get("base_url", "")).strip().rstrip("/"),
                model=str(raw_fb.get("model", "") or data.get("model", "gpt-4o-mini")).strip(),
                temperature=float(raw_fb.get("temperature", data.get("temperature", 0.8))),
                max_tokens=int(raw_fb.get("max_tokens", data.get("max_tokens", 4096))),
                timeout=int(raw_fb.get("timeout", data.get("timeout", 300))),
                transport=str(raw_fb.get("transport", data.get("transport", "httpx"))).strip().lower() or "httpx",
                impersonate=str(raw_fb.get("impersonate", data.get("impersonate", "chrome124"))).strip() or "chrome124",
                user_agent=str(raw_fb.get("user_agent", "")).strip(),
                proxy_url=str(raw_fb.get("proxy_url", "") or data.get("proxy_url", "")).strip(),
                retries=max(0, min(int(raw_fb.get("retries", data.get("retries", 2))), 5)),
            )
        return cls(
            api_key=str(data.get("api_key", "")).strip(),
            base_url=str(data.get("base_url", "https://api.openai.com/v1")).strip().rstrip("/"),
            model=str(data.get("model", "gpt-4o-mini")).strip(),
            temperature=float(data.get("temperature", 0.8)),
            max_tokens=int(data.get("max_tokens", 4096)),
            timeout=int(data.get("timeout", 300)),
            transport=transport,
            impersonate=str(data.get("impersonate", "chrome124")).strip() or "chrome124",
            user_agent=str(data.get("user_agent", "")).strip(),
            proxy_url=str(data.get("proxy_url", "")).strip(),
            retries=retries,
            fallback=fallback,
        )


class LLMError(Exception):
    """LLM 调用错误（含不可重试的业务错误）"""


class RetryableError(LLMError):
    """瞬态错误，应触发重试 / 备用切换"""


def _parse_api_error(body: str) -> tuple[str, str, str] | None:
    """从 4xx/5xx 的 JSON 错误体里取 (message, code, action_url)。

    中转 / 网关（new-api、one-api 一类）几乎都用 JSON 说清真实原因，例如
    `{"code":"ACCESS_DENIED","message":"...当前 IP 不在白名单...","add_whitelist_url":"..."}`。
    这类响应仍然带着 `server: cloudflare` 头（回源路径经过 CF），只看头部就会误判成
    WAF 拦截，于是把「Key 的 IP 白名单没放行」错报成「出口被边缘防护拒绝」。
    所以必须先看 body，取不到有效文案才归因到 Cloudflare。
    """
    text = (body or "").strip()
    if not text.startswith("{"):
        return None
    try:
        obj = json.loads(text)
    except Exception:
        return None
    if not isinstance(obj, dict):
        return None
    code = str(obj.get("code") or obj.get("error_code") or "").strip()
    msg = ""
    err = obj.get("error")
    if isinstance(err, dict):
        msg = str(err.get("message") or err.get("msg") or "")
        code = code or str(err.get("code") or err.get("type") or "")
    elif isinstance(err, str):
        msg = err
    if not msg.strip():
        for k in ("message", "msg", "detail", "error_description"):
            v = obj.get(k)
            if isinstance(v, str) and v.strip():
                msg = v
                break
    if not msg.strip():
        return None
    action = ""
    for k in ("add_whitelist_url", "help_url", "docs_url", "console_url", "url"):
        v = obj.get(k)
        if isinstance(v, str) and v.startswith("http"):
            action = v
            break
    return msg.strip(), code.strip(), action


def _describe_http_error(status: int, headers: dict[str, str], body: str) -> str:
    """把 HTTP 错误转成人能看懂的诊断信息。

    判定顺序（顺序本身就是修复的一部分）：
      1) 端点用 JSON 说明了原因 → 原样转述，绝大多数 4xx 属于这类
      2) 返回 HTML 挑战页 → Cloudflare / 反向代理拦截
      3) 403 + cloudflare 且 body 为空 → 才认定为边缘防护直接拒绝
    """
    lower = {k.lower(): v for k, v in (headers or {}).items()}
    content_type = lower.get("content-type", "")
    server = lower.get("server", "")
    text = (body or "").strip()
    is_html = "text/html" in content_type or text[:1] == "<"
    cf_marks = [k for k in ("cf-ray", "cf-mitigated", "cf-chl-bypass") if k in lower]

    biz = _parse_api_error(text)
    if biz:
        msg, code, action = biz
        line = f"端点拒绝了请求 [{status}]" + (f"（{code}）" if code else "") + f"：{_short(msg, 600)}"
        if action:
            line += f"\n按提示处理后重试：{action}"
        return line

    if is_html and (server.startswith("cloudflare") or cf_marks):
        title = ""
        if "<title>" in text:
            title = text.split("<title>", 1)[1].split("</title>", 1)[0].strip()[:120]
        return (
            f"请求被 Cloudflare 防护拦截 [{status}]"
            + (f"：{title}" if title else "")
            + f"（server={server or '?'}, {', '.join(cf_marks) or '无 cf 标记'}）\n"
            "服务端返回的是网页挑战页而不是 API 响应。可尝试：\n"
            "  1) 向服务商索取专用 API 域名（通常形如 api.xxx.com）\n"
            "  2) 该角色开启「浏览器兼容模式」(transport=curl_cffi)\n"
            "  3) 配置或关闭系统代理后重试"
        )
    if is_html:
        return (
            f"端点返回 HTML 而不是 JSON [{status}]，base_url 可能填错"
            f"（server={server or '?'}）\n{text[:300]}"
        )
    if status == 403 and server.startswith("cloudflare"):
        return (
            "请求被 Cloudflare 拦截 [403]：响应体为空，没有业务错误信息（"
            f"cf-ray={lower.get('cf-ray', '?')}）。\n"
            "这不是模型名或 API Key 格式错误；当前出口 IP/请求特征被边缘防护拒绝。"
            "请使用供应商提供的专用 API 域名，或让供应商放行当前出口。"
        )
    return f"LLM 请求失败 [{status}]: {text[:800]}"


class LLMClient:
    """异步 OpenAI 兼容客户端，支持双传输层 + 重试 + 备用切换。"""

    def __init__(self) -> None:
        self._httpx: dict[str, httpx.AsyncClient] = {}   # proxy_url -> client
        self._curl: dict[Any, Any] = {}   # (impersonate, proxy) -> AsyncSession

    # ---------- 请求构造 ----------
    def _endpoint(self, config: LLMConfig) -> str:
        """把各种形态的 base_url 归一化为 …/chat/completions。"""
        base = (config.base_url or "").strip().rstrip("/")
        if not base:
            return "https://api.openai.com/v1/chat/completions"
        low = base.lower()
        if low.endswith("/chat/completions"):
            return base
        if low.endswith("/completions"):
            return base
        if low.endswith("/chat"):
            return base + "/completions"
        # 已经带有版本 / 兼容段，直接补 chat/completions
        segs = [s for s in base.split("/") if s]
        versionish = {"v1", "v1beta", "v1beta1", "v2", "openai", "api", "compatible-mode", "oaicompat"}
        if any(s.lower() in versionish for s in segs):
            return base + "/chat/completions"
        return base + "/v1/chat/completions"

    def _headers(self, config: LLMConfig, *, stream: bool) -> dict[str, str]:
        ua = config.user_agent or (
            BROWSER_UA if config.transport == "curl_cffi" else SDK_UA
        )
        headers = {
            "Content-Type": "application/json",
            "Accept": "text/event-stream" if stream else "application/json",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "User-Agent": ua,
        }
        if config.transport == "curl_cffi":
            # 让请求更像来自浏览器页面的 fetch
            origin = "/".join(config.base_url.split("/")[:3])
            headers["Origin"] = origin
            headers["Referer"] = origin + "/"
        key = (config.api_key or "").strip()
        if key:
            host = ""
            try:
                host = config.base_url.split("/", 3)[2].lower()
            except Exception:
                pass
            if host.endswith("openai.azure.com"):
                headers["api-key"] = key
            else:
                headers["Authorization"] = f"Bearer {key}"
        return headers

    def _payload(
        self, config: LLMConfig, messages: list[dict[str, str]], *, stream: bool, json_mode: bool
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": config.model,
            "messages": messages,
            "temperature": config.temperature,
            "stream": stream,
        }
        if config.max_tokens > 0:
            payload["max_tokens"] = config.max_tokens
        if json_mode:
            payload["response_format"] = {"type": "json_object"}
        return payload

    @staticmethod
    def _proxies(config: LLMConfig) -> str:
        url = (config.proxy_url or "").strip()
        if url:
            return url
        return (
            os.getenv("HTTPS_PROXY") or os.getenv("https_proxy")
            or os.getenv("HTTP_PROXY") or os.getenv("http_proxy") or ""
        ).strip()

    # ---------- 连接管理 ----------
    async def _httpx_client(self, proxy: str = "") -> httpx.AsyncClient:
        # httpx >= 0.27 取消了请求级的 proxies= 参数，代理必须在构造器用 proxy= 指定，
        # 故按代理 URL 复用 client，既修掉 0.27 的 TypeError，也保留每角色独立代理。
        key = proxy or ""
        client = self._httpx.get(key)
        if client is None or client.is_closed:
            kwargs: dict[str, Any] = {
                "timeout": httpx.Timeout(600.0, connect=15.0),
                "follow_redirects": True,
                "http2": True,
            }
            if key:
                kwargs["proxy"] = key
            client = httpx.AsyncClient(**kwargs)
            self._httpx[key] = client
        return client

    def _curl_session(self, config: LLMConfig) -> Any:
        if not CURL_CFFI_AVAILABLE:
            raise LLMError(
                "该角色启用了「浏览器兼容模式」，但未安装 curl_cffi。\n"
                "请执行：pip install curl_cffi==0.7.4"
            )
        proxy = self._proxies(config)
        key = (config.impersonate, proxy)
        session = self._curl.get(key)
        if session is None:
            kwargs: dict[str, Any] = {"impersonate": config.impersonate, "timeout": max(config.timeout, 600)}
            if proxy:
                kwargs["proxies"] = {"https": proxy, "http": proxy}
            session = CurlSession(**kwargs)
            self._curl[key] = session
        return session

    async def close(self) -> None:
        for client in self._httpx.values():
            try:
                if not client.is_closed:
                    await client.aclose()
            except Exception:
                pass
        self._httpx.clear()
        for session in self._curl.values():
            try:
                await session.close()
            except Exception:
                pass
        self._curl.clear()

    # ---------- 模型列表（GET /models） ----------
    @staticmethod
    def _models_candidates(config: LLMConfig) -> list[str]:
        """由 base_url 推导 /models 候选地址，按可能性排序。

        用户填的 base_url 形态五花八门：`https://x/v1`、`https://x`、
        `https://x/v1/chat/completions`，甚至带 `/compatible-mode` 这种兼容段。
        这里只做最小假设：先按「base + /models」，再不济试「base + /v1/models」。
        """
        base = (config.base_url or "").strip().rstrip("/")
        if not base:
            base = "https://api.openai.com/v1"
        low = base.lower()
        out: list[str] = []
        if low.endswith("/models"):
            out.append(base)
        elif low.endswith("/chat/completions"):
            out.append(base[: -len("/chat/completions")] + "/models")
        elif low.endswith("/completions"):
            out.append(base[: -len("/completions")] + "/models")
        else:
            out.append(base + "/models")
            segs = [s for s in base.split("/") if s]
            versionish = {"v1", "v1beta", "v1beta1", "v2", "openai", "api",
                          "compatible-mode", "oaicompat"}
            if not any(s.lower() in versionish for s in segs):
                # 只填了域名的情况：OpenAI 约定在 /v1 下
                out.append(base + "/v1/models")
        seen: set[str] = set()
        uniq: list[str] = []
        for u in out:
            if u not in seen:
                seen.add(u)
                uniq.append(u)
        return uniq

    async def list_models(self, config: LLMConfig) -> dict[str, Any]:
        """拉取端点支持的模型列表（OpenAI 兼容 GET /models）。

        复用与创作完全相同的传输层、代理、鉴权头 —— 否则会出现「取模型能取到、
        真写的时候 401」的假阴性。401/403 视为端点或 Key 的问题，不再换路径重试。
        """
        headers = self._headers(config, stream=False)
        last_err = "无法获取模型列表"
        for url in self._models_candidates(config):
            status, text, resp_headers = 0, "", {}
            try:
                if config.transport == "curl_cffi":
                    session = self._curl_session(config)
                    resp = await session.request("GET", url, headers=headers)
                    status, text = resp.status_code, resp.text
                    resp_headers = dict(resp.headers)
                else:
                    client = await self._httpx_client(self._proxies(config))
                    resp = await client.request(
                        "GET", url, headers=headers,
                        timeout=httpx.Timeout(_MODELS_TIMEOUT, connect=10.0),
                    )
                    status, text = resp.status_code, resp.text
                    resp_headers = dict(resp.headers)
            except Exception as exc:   # 网络层失败：换下一个候选路径再试
                last_err = f"{_host(url)} 请求失败: {type(exc).__name__}: {_short(str(exc))}"
                continue
            if status >= 400:
                last_err = _describe_http_error(status, resp_headers, text)
                if status in (401, 403):
                    raise LLMError(last_err)
                continue
            try:
                data = json.loads(text)
            except Exception:
                last_err = (f"{_host(url)} 返回的不是 JSON，base_url 可能填成了网页地址"
                            f"（应以 /v1 这类接口路径结尾）")
                continue
            ids = _extract_model_ids(data)
            if ids is None:
                last_err = f"{_host(url)} 的返回里找不到模型列表字段（data / models）"
                continue
            return {"models": ids, "url": url, "count": len(ids), "host": _host(url)}
        raise LLMError(last_err)

    # ---------- SSE 解析（两个传输层共用） ----------
    @staticmethod
    async def _lines(chunks: AsyncIterator[bytes]) -> AsyncIterator[str]:
        """把字节块流切成文本行，正确处理跨块断行与 \\r\\n。"""
        buffer = b""
        async for chunk in chunks:
            if not chunk:
                continue
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                yield line.replace(b"\r", b"").decode("utf-8", errors="ignore")
        if buffer:
            yield buffer.replace(b"\r", b"").decode("utf-8", errors="ignore")

    @staticmethod
    def _parse_sse_line(line: str) -> list[tuple[str, str]]:
        """返回 [(kind, text), ...]；kind 为 content / reasoning / done。"""
        line = line.strip()
        if not line or line.startswith(":") or not line.startswith("data:"):
            return []
        data = line[5:].strip()
        if data == "[DONE]":
            return [("done", "")]
        # 部分网关把多个 JSON 对象挤在一行，逐行解析
        results: list[tuple[str, str]] = []
        for part in data.split("\n"):
            part = part.strip()
            if not part:
                continue
            try:
                obj = json.loads(part)
            except json.JSONDecodeError:
                continue
            # 网关会在流中途塞一条 {"error": {...}}（上游 HTTP/2 断流、限流、余额不足）。
            # 旧实现取不到 choices 就 continue，把它当空气：流正常结束、正文为空，
            # 上层只能报「没有返回内容，请检查配置」，真正的原因全丢了，也不会重试。
            if isinstance(obj, dict) and obj.get("error"):
                err = obj["error"]
                msg = err.get("message") if isinstance(err, dict) else str(err)
                return [("error", str(msg or "上游返回错误"))]
            try:
                choice = obj["choices"][0]
            except (KeyError, IndexError, TypeError):
                continue
            if choice.get("finish_reason") in ("length", "content_filter"):
                reason = "输出达到 Token 上限，请调高最大 Token 后重试" if choice["finish_reason"] == "length" else "模型过滤了输出内容"
                results.append(("error", reason))
                continue
            delta = choice.get("delta") or choice.get("message") or {}
            if not isinstance(delta, dict):
                continue
            reasoning = delta.get("reasoning_content") or delta.get("reasoning")
            if reasoning:
                results.append(("reasoning", str(reasoning)))
            content = delta.get("content")
            if content is None:
                content = delta.get("text")  # 部分 Anthropic 代理用 text
            if content:
                results.append(("content", str(content)))
        return results

    # ---------- 历史埋点 ----------
    async def _record(self, ok: bool, cfg: LLMConfig, role: str, status: int, latency_ms: float, error: str = "") -> None:
        try:
            from . import api_history
            await api_history.record({
                "role": role or "default",
                "host": _host(cfg.base_url),
                "model": cfg.model,
                "transport": cfg.transport,
                "ok": ok,
                "status": status,
                "latency_ms": int(latency_ms),
                "error": _short(error, 400),
            })
        except Exception:
            pass

    # ---------- 单次请求（无重试） ----------
    async def _stream_one_shot(
        self, cfg: LLMConfig, messages: list[dict[str, str]], *, json_mode: bool = False
    ) -> AsyncIterator[str]:
        payload = self._payload(cfg, messages, stream=True, json_mode=json_mode)
        headers = self._headers(cfg, stream=True)
        url = self._endpoint(cfg)
        saw_content = False

        if cfg.transport == "curl_cffi":
            session = self._curl_session(cfg)
            resp = await session.request("POST", url, headers=headers, json=payload, stream=True)
            try:
                if resp.status_code != 200:
                    body = (await resp.acontent()).decode("utf-8", errors="ignore")
                    if _is_retryable_status(resp.status_code):
                        raise RetryableError(_describe_http_error(resp.status_code, dict(resp.headers), body))
                    raise LLMError(_describe_http_error(resp.status_code, dict(resp.headers), body))
                async for line in self._lines(resp.aiter_content()):
                    for kind, text in self._parse_sse_line(line):
                        if kind == "done":
                            if not saw_content:
                                raise RetryableError("流式响应没有返回正文，请检查模型与最大 Token 设置")
                            return
                        if kind == "reasoning":
                            continue
                        if kind == "error":
                            raise RetryableError(f"上游流中断：{text}")
                        saw_content = True
                        yield text
            finally:
                try:
                    await resp.aclose()
                except Exception:
                    pass
        else:
            client = await self._httpx_client(self._proxies(cfg))
            async with client.stream(
                "POST", url, headers=headers, json=payload,
                timeout=httpx.Timeout(cfg.timeout, connect=15.0),
            ) as resp:
                if resp.status_code != 200:
                    body = (await resp.aread()).decode("utf-8", errors="ignore")
                    if _is_retryable_status(resp.status_code):
                        raise RetryableError(_describe_http_error(resp.status_code, dict(resp.headers), body))
                    raise LLMError(_describe_http_error(resp.status_code, dict(resp.headers), body))
                async for line in resp.aiter_lines():
                    for kind, text in self._parse_sse_line(line):
                        if kind == "done":
                            if not saw_content:
                                raise RetryableError("流式响应没有返回正文，请检查模型与最大 Token 设置")
                            return
                        if kind == "reasoning":
                            continue
                        if kind == "error":
                            raise RetryableError(f"上游流中断：{text}")
                        saw_content = True
                        yield text

        if not saw_content:
            raise RetryableError("流式响应未返回任何正文（可能 max_tokens 过小、模型名不被支持或网关改写）")

    async def _stream_with_retry(
        self, cfg: LLMConfig, messages: list[dict[str, str]], *, json_mode: bool = False
    ) -> AsyncIterator[str]:
        started = False
        for attempt in range(cfg.retries + 1):
            try:
                async for text in self._stream_one_shot(cfg, messages, json_mode=json_mode):
                    started = True
                    yield text
                return
            except (RetryableError, httpx.HTTPError, asyncio.TimeoutError) as exc:
                if started:
                    # 已开始输出则保留已生成内容，不再重试 / 切换，避免重复片段
                    raise LLMError(f"流式输出中断：{_short(str(exc))}") from exc
                if attempt < cfg.retries:
                    await asyncio.sleep(min(3.0, 0.4 * (2 ** attempt)))
                    continue
                raise LLMError(_short(str(exc))) from exc

    async def _chat_one_shot(self, cfg: LLMConfig, messages: list[dict[str, str]], json_mode: bool) -> str:
        payload = self._payload(cfg, messages, stream=False, json_mode=json_mode)
        headers = self._headers(cfg, stream=False)
        url = self._endpoint(cfg)

        if cfg.transport == "curl_cffi":
            session = self._curl_session(cfg)
            resp = await session.request("POST", url, headers=headers, json=payload)
            if resp.status_code != 200:
                body = resp.text
                if _is_retryable_status(resp.status_code):
                    raise RetryableError(_describe_http_error(resp.status_code, dict(resp.headers), body))
                raise LLMError(_describe_http_error(resp.status_code, dict(resp.headers), body))
            data = resp.json()
        else:
            client = await self._httpx_client(self._proxies(cfg))
            resp = await client.post(
                url, headers=headers, json=payload,
                timeout=httpx.Timeout(cfg.timeout, connect=15.0),
            )
            if resp.status_code != 200:
                body = resp.text
                if _is_retryable_status(resp.status_code):
                    raise RetryableError(_describe_http_error(resp.status_code, dict(resp.headers), body))
                raise LLMError(_describe_http_error(resp.status_code, dict(resp.headers), body))
            data = resp.json()

        try:
            message = data["choices"][0]["message"]
            if data["choices"][0].get("finish_reason") == "length":
                raise RetryableError("输出达到 Token 上限，请调高最大 Token 后重试")
            content = message.get("content") or ""
            if not isinstance(content, str) or not content.strip():
                raise RetryableError("模型没有返回正文，请检查模型与最大 Token 设置")
            return content
        except (KeyError, IndexError, TypeError) as exc:
            raise LLMError(f"LLM 响应格式异常: {json.dumps(data, ensure_ascii=False)[:500]}") from exc

    async def _chat_with_retry(self, cfg: LLMConfig, messages: list[dict[str, str]], json_mode: bool) -> str:
        last: Exception | None = None
        for attempt in range(cfg.retries + 1):
            try:
                return await self._chat_one_shot(cfg, messages, json_mode)
            except (RetryableError, httpx.HTTPError, asyncio.TimeoutError) as exc:
                last = exc
                if attempt < cfg.retries:
                    await asyncio.sleep(min(3.0, 0.4 * (2 ** attempt)))
                    continue
                raise LLMError(_short(str(exc))) from exc
        if last:
            raise LLMError(_short(str(last)))
        raise LLMError("未知错误")

    # ---------- 公开接口（含重试 + 备用切换） ----------
    async def chat(
        self,
        config: LLMConfig,
        messages: list[dict[str, str]],
        *,
        json_mode: bool = False,
        role: str = "",
    ) -> str:
        cfgs = [c for c in (config, getattr(config, "fallback", None)) if isinstance(c, LLMConfig)]
        if not cfgs:
            await self._record(False, config, role, 0, 0, "缺少可用的 LLM 配置")
            raise LLMError("缺少可用的 LLM 配置")
        t0 = time.monotonic()
        errors: list[str] = []
        for cfg in cfgs:
            try:
                text = await self._chat_with_retry(cfg, messages, json_mode)
                await self._record(True, cfg, role, 200, (time.monotonic() - t0) * 1000)
                return text
            except LLMError as exc:
                errors.append(f"{_host(cfg.base_url)} -> {_short(str(exc))}")
                continue
        await self._record(False, config, role, 0, (time.monotonic() - t0) * 1000, "; ".join(errors))
        raise LLMError("所有端点均失败:\n" + "\n".join(errors))

    async def chat_stream(
        self,
        config: LLMConfig,
        messages: list[dict[str, str]],
        *,
        role: str = "",
        json_mode: bool = False,
    ) -> AsyncIterator[str]:
        cfgs = [c for c in (config, getattr(config, "fallback", None)) if isinstance(c, LLMConfig)]
        if not cfgs:
            await self._record(False, config, role, 0, 0, "缺少可用的 LLM 配置")
            raise LLMError("缺少可用的 LLM 配置")
        t0 = time.monotonic()
        errors: list[str] = []
        for cfg in cfgs:
            yielded = False
            try:
                async for text in self._stream_with_retry(cfg, messages, json_mode=json_mode):
                    yielded = True
                    yield text
                if role == "test":
                    await self._record(True, cfg, role, 200, (time.monotonic() - t0) * 1000)
                return
            except LLMError as exc:
                if yielded:
                    await self._record(False, cfg, role, 0, (time.monotonic() - t0) * 1000, str(exc))
                    raise
                errors.append(f"{_host(cfg.base_url)} -> {_short(str(exc))}")
                continue
        await self._record(False, config, role, 0, (time.monotonic() - t0) * 1000, "; ".join(errors))
        raise LLMError("所有端点均失败:\n" + "\n".join(errors))
