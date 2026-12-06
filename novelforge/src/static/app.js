// ===== NovelForge 共享前端工具 =====
function $(id) { return document.getElementById(id); }

const API = {
  async get(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error((await r.json()).detail || r.statusText);
    return r.json();
  },
  async post(url, body) {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    if (!r.ok) {
      let msg = r.statusText;
      try { msg = (await r.json()).detail || msg; } catch (e) {}
      throw new Error(msg);
    }
    return r.json();
  },
  async del(url) {
    const r = await fetch(url, { method: "DELETE" });
    if (!r.ok) throw new Error((await r.json()).detail || r.statusText);
    return r.json();
  },
  async put(url, body) {
    const r = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    if (!r.ok) {
      let msg = r.statusText;
      try { msg = (await r.json()).detail || msg; } catch (e) {}
      throw new Error(msg);
    }
    return r.json();
  },
  async patch(url, body) {
    const r = await fetch(url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    if (!r.ok) throw new Error((await r.json()).detail || r.statusText);
    return r.json();
  },
};

function toast(msg, isErr = false) {
  let t = document.querySelector(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; document.body.appendChild(t); }
  t.textContent = msg;
  t.style.background = isErr ? "#dc2626" : "#1f2329";
  t.classList.add("show");
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove("show"), 2600);
}

function setActiveNav() {
  const page = location.pathname.replace(/\.html$/, "").replace(/^\//, "") || "index";
  document.querySelectorAll(".nav a.link").forEach((a) => {
    const href = (a.getAttribute("href") || "").replace(/\.html$/, "").replace(/^\//, "") || "index";
    a.classList.toggle("active", href === page);
  });
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function statusBadge(status) {
  const map = {
    pending: "待启动", running: "运行中", done: "已完成", error: "出错", interrupted: "已中断",
    awaiting_background_review: "待确认背景", awaiting_review: "待确认卷规划",
    awaiting_chapter_review: "待确认细纲", awaiting_body_review: "待确认正文", awaiting_handoff_review: "待卷末交接",
  };
  const label = map[status] || status;
  return `<span class="badge ${status}">${esc(label)}</span>`;
}

function fmtTime(s) {
  if (!s) return "";
  return String(s).replace("T", " ").slice(0, 16);
}

// ===== 轻量 Markdown 渲染（蒸馏产物 / 设定文档预览用） =====
function mdRender(src) {
  if (!src) return "";
  let s = String(src)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // 行内代码
  s = s.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // 标题
  s = s.replace(/^######\s+(.*)$/gm, "<h6>$1</h6>")
       .replace(/^#####\s+(.*)$/gm, "<h5>$1</h5>")
       .replace(/^####\s+(.*)$/gm, "<h4>$1</h4>")
       .replace(/^###\s+(.*)$/gm, "<h3>$1</h3>")
       .replace(/^##\s+(.*)$/gm, "<h2>$1</h2>")
       .replace(/^#\s+(.*)$/gm, "<h1>$1</h1>");
  // 粗体 / 斜体
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
       .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  // 引用
  s = s.replace(/^&gt;\s?(.*)$/gm, "<blockquote>$1</blockquote>");
  // 无序列表（连续行合并）
  s = s.replace(/(?:^[-*+]\s+.*$\n?)+/gm, (block) => {
    const items = block.trim().split("\n").map((l) => "<li>" + l.replace(/^[-*+]\s+/, "") + "</li>").join("");
    return "<ul>" + items + "</ul>";
  });
  // 有序列表
  s = s.replace(/(?:^\d+\.\s+.*$\n?)+/gm, (block) => {
    const items = block.trim().split("\n").map((l) => "<li>" + l.replace(/^\d+\.\s+/, "") + "</li>").join("");
    return "<ol>" + items + "</ol>";
  });
  // 表格
  s = s.replace(/(^\|.*\|$\n?)+/gm, (block) => {
    const rows = block.trim().split("\n").filter((r) => /^\|/.test(r));
    if (rows.length < 2) return block;
    const cells = (r) => r.split("|").slice(1, -1).map((c) => c.trim());
    const head = cells(rows[0]).map((c) => "<th>" + c + "</th>").join("");
    const body = rows.slice(2).map((r) => "<tr>" + cells(r).map((c) => "<td>" + c + "</td>").join("") + "</tr>").join("");
    return "<table><thead><tr>" + head + "</tr></thead><tbody>" + body + "</tbody></table>";
  });
  // 段落
  s = s.split(/\n{2,}/).map((blk) => {
    if (/^\s*<(h\d|ul|ol|table|blockquote)/.test(blk)) return blk;
    if (!blk.trim()) return "";
    return "<p>" + blk.replace(/\n/g, "<br>") + "</p>";
  }).join("\n");
  return s;
}

// ===== 流式文本缓冲：用 rAF 批量 append，避免每个 token 都写 DOM =====
function createTextBuffer(el) {
  let pending = [];
  let raf = 0;
  const flush = () => {
    raf = 0;
    if (!pending.length) return;
    const chunk = pending.join("");
    pending = [];
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    el.textContent += chunk;
    if (atBottom) el.scrollTop = el.scrollHeight;
  };
  return {
    push(text) {
      if (!text) return;
      if (el.textContent === "—") el.textContent = "";
      pending.push(text);
      if (!raf) raf = requestAnimationFrame(flush);
    },
    clear() { pending = []; if (raf) { cancelAnimationFrame(raf); raf = 0; } el.textContent = ""; },
    flushNow() { if (raf) { cancelAnimationFrame(raf); raf = 0; } flush(); },
  };
}

// ===== SSE：带指数退避自动重连 =====
// 旧实现 es.onerror 直接 es.close()，把 EventSource 自带的自动重连废掉了：
// 休眠唤醒、代理超时都会让界面永久静止而后台还在跑。服务端 stream 一上来就发
// snapshot（且带 output），所以重连成本极低。
function openStream(url, onEvent, onEnd, opts) {
  const options = opts || {};
  const maxRetries = options.maxRetries == null ? 20 : options.maxRetries;
  let es = null;
  let closed = false;
  let retries = 0;
  let timer = 0;
  let opened = false;

  function connect() {
    if (closed) return;
    es = new EventSource(url);
    es.onopen = () => { opened = true; retries = 0; options.onStatus && options.onStatus("online"); };
    es.onmessage = (ev) => {
      opened = true;
      retries = 0;
      let obj;
      try { obj = JSON.parse(ev.data); } catch (e) { return; }
      options.onStatus && options.onStatus("online");
      onEvent(obj);
      if (obj.event === "end") { closed = true; es.close(); onEnd && onEnd(obj.data); }
    };
    es.onerror = () => {
      if (closed) return;
      if (es) es.close();
      if (!opened) {
        // 一次都没连上：多半是任务真的不存在，快速失败
        closed = true;
        options.onStatus && options.onStatus("offline");
        onEnd && onEnd();
        return;
      }
      if (retries >= maxRetries) {
        closed = true;
        options.onStatus && options.onStatus("offline");
        onEnd && onEnd();
        return;
      }
      retries += 1;
      options.onStatus && options.onStatus("reconnecting", retries);
      const delay = Math.min(1000 * Math.pow(2, Math.min(retries, 5)), 30000);
      timer = setTimeout(connect, delay);
    };
  }
  connect();

  return {
    close() { closed = true; if (timer) clearTimeout(timer); if (es) es.close(); },
    get raw() { return es; },
  };
}

// ============================================================
//  主题：浅色 / 深色 / 跟随系统
// ============================================================
// 存在 localStorage，刷新和换页都保持。
const THEME_KEY = "novelforge-theme";

function applyTheme(mode) {
  const root = document.documentElement;
  if (mode === "dark" || mode === "light") {
    root.setAttribute("data-theme", mode);
  } else {
    root.removeAttribute("data-theme");   // 交给系统偏好
  }
  try { localStorage.setItem(THEME_KEY, mode || "auto"); } catch (e) {}
  const btn = document.getElementById("theme-toggle");
  if (btn) btn.textContent = mode === "dark" ? "☀️" : mode === "light" ? "🌙" : "🖥️";
}

function initTheme() {
  let saved = "auto";
  try { saved = localStorage.getItem(THEME_KEY) || "auto"; } catch (e) {}
  applyTheme(saved);
  const btn = document.getElementById("theme-toggle");
  if (btn) {
    btn.title = "切换主题（浅色 / 深色 / 跟随系统）";
    btn.onclick = () => {
      const order = ["auto", "light", "dark"];
      const cur = order.indexOf(
        document.documentElement.getAttribute("data-theme") || "auto");
      applyTheme(order[(cur + 1) % order.length]);
    };
  }
}

// ============================================================
//  历史列表工具：搜索 / 状态筛选 / 回收站
// ============================================================
// 蒸馏页和创作页都要用，统一在这里实现，免得两边各写一遍还长得不一样。
function filterBar(prefix, statuses) {
  const opts = (statuses || []).map((s) => `<option value="${s[0]}">${esc(s[1])}</option>`).join("");
  return `<div class="filter-bar">
    <input id="${prefix}-q" class="search" type="search" placeholder="搜索书名 / 标题…" autocomplete="off">
    <select id="${prefix}-status"><option value="">全部状态</option>${opts}</select>
    <span class="grow"></span>
    <span id="${prefix}-count" class="meta"></span>
    <button class="btn small ghost" id="${prefix}-trash">回收站</button>
  </div>`;
}

function setupFilter(prefix, onChange) {
  const q = document.getElementById(prefix + "-q");
  const st = document.getElementById(prefix + "-status");
  let timer = 0;
  const fire = () => onChange((q ? q.value.trim().toLowerCase() : ""), st ? st.value : "");
  if (q) q.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(fire, 150); });
  if (st) st.addEventListener("change", fire);
  return fire;
}

function setListCount(prefix, shown, total) {
  const el = document.getElementById(prefix + "-count");
  if (el) el.textContent = shown === total ? `共 ${total} 条` : `${shown} / ${total} 条`;
}

// ---------- 回收站面板 ----------
function openTrash(kind, after) {
  let box = document.getElementById("trash-modal");
  if (!box) {
    box = document.createElement("div");
    box.id = "trash-modal";
    box.className = "modal";
    document.body.appendChild(box);
  }
  box.classList.add("show");
  box.innerHTML = `<div class="modal-card">
    <div class="modal-head"><b>回收站</b>
      <button class="btn small ghost" id="trash-close">关闭</button></div>
    <div id="trash-body" class="modal-body"><div class="empty">加载中…</div></div>
  </div>`;
  box.onclick = (e) => { if (e.target === box) closeTrash(); };
  document.getElementById("trash-close").onclick = closeTrash;

  const body = document.getElementById("trash-body");

  async function load() {
    let items = [];
    try { items = (await API.get("/api/trash?kind=" + encodeURIComponent(kind))).items || []; }
    catch (e) { body.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; return; }
    if (!items.length) { body.innerHTML = '<div class="empty">回收站是空的</div>'; return; }
    body.innerHTML = items.map((it) => `<div class="item">
      <div class="grow">
        <div><b>${esc(it.title || it.name)}</b> <span class="meta">${esc(it.kind === "creation" ? "创作" : "蒸馏")}</span></div>
        <div class="meta">删除于 ${fmtTime(it.deleted_at)} · 原位置 ${esc(it.origin || "—")}</div>
      </div>
      <button class="btn small" data-restore="${esc(it.name)}">还原</button>
      <button class="btn small danger" data-purge="${esc(it.name)}">彻底删除</button>
    </div>`).join("");
    body.querySelectorAll("[data-restore]").forEach((b) => b.onclick = async () => {
      try {
        await API.post(`/api/trash/${encodeURIComponent(b.dataset.restore)}/restore?kind=${encodeURIComponent(kind)}`);
        toast("已还原"); load(); after && after();
      } catch (e) { toast("还原失败：" + e.message, true); }
    });
    body.querySelectorAll("[data-purge]").forEach((b) => b.onclick = async () => {
      if (!confirm("彻底删除后无法恢复，确定吗？")) return;
      try {
        await API.del(`/api/trash/${encodeURIComponent(b.dataset.purge)}?kind=${encodeURIComponent(kind)}`);
        toast("已彻底删除"); load();
      } catch (e) { toast("删除失败：" + e.message, true); }
    });
  }
  load();
}

function closeTrash() {
  const box = document.getElementById("trash-modal");
  if (box) box.classList.remove("show");
}

// ============================================================
//  键盘快捷键
// ============================================================
// 只绑两条不会误伤输入的：主操作 + 聚焦搜索。
// 绑在 document 上，但会判断焦点是否在输入框里，避免打字时被劫持。
const HOTKEYS = [
  ["Ctrl/⌘ + Enter", "执行当前页的主操作（开始蒸馏 / 开始创作 / 保存配置）"],
  ["/", "聚焦历史列表的搜索框"],
  ["Esc", "关闭弹层"],
];

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeTrash(); return; }
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(
    (document.activeElement || {}).tagName || "");
  const mod = e.metaKey || e.ctrlKey;

  // 主操作：输入框里也允许（textarea 里 ⌘+Enter 提交是很自然的习惯）
  if (mod && (e.key === "Enter" || e.keyCode === 13)) {
    for (const id of ["start", "save"]) {
      const btn = document.getElementById(id);
      if (btn && !btn.disabled) { e.preventDefault(); btn.click(); return; }
    }
    return;
  }
  // 单独的 "/" 才聚焦搜索，输入框里打 "/" 不拦截
  if (e.key === "/" && !mod && !typing) {
    const q = document.querySelector(".filter-bar .search");
    if (q) { e.preventDefault(); q.focus(); }
  }
});

setActiveNav();
initTheme();

// ===== 数据目录标签 =====
// 页面上不再写死 ~/Desktop/novelforge：整个工具随时可能被整体搬走，
// 写死路径的提示会变成错的。这里统一问一次服务端，把真实数据根填进去。
(function fillBasePaths() {
  const targets = document.querySelectorAll("[data-base-path]");
  if (!targets.length) return;
  fetch("/api/health").then((r) => r.json()).then((d) => {
    const base = String(d.base || "").replace(/^.*\/Users\/[^/]+/, "~");
    targets.forEach((el) => {
      el.textContent = el.textContent.replace("<数据目录>", base || "数据目录");
    });
  }).catch(() => {});
})();
