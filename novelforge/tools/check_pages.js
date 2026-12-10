#!/usr/bin/env node
/**
 * 前端页面自检：用 vm + 极简 DOM 桩，在 Node 里真实执行 app.js + 各页面内联脚本。
 * 能抓出「整段脚本 SyntaxError / 变量名冲突 / 引用了不存在的全局」这类
 * 只返回 200 但页面实际全瘫的问题（例如重复声明 $）。
 *
 * 用法： node tools/check_pages.js
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const STATIC = path.join(__dirname, "..", "src", "static");
const PAGES = ["index.html", "distill.html", "create.html", "config.html", "prompts.html", "read.html", "market.html"];

function makeEl(id) {
  const el = {
    id, tagName: "DIV", value: "", checked: false, disabled: false,
    textContent: "", innerHTML: "", className: "", href: "", scrollTop: 0, scrollHeight: 0,
    style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {},
    focus() {}, getAttribute: () => "", setAttribute() {}, closest: () => null,
    querySelector: () => null, querySelectorAll: () => [],
  };
  return el;
}

function makeDocument() {
  const els = new Map();
  // 主题切换要读写 <html> 的 data-theme，真实浏览器里一定有 documentElement
  const root = makeEl("html");
  root.tagName = "HTML";
  root.setAttribute = function (k, v) { root.dataset[k.replace(/^data-/, "")] = v; };
  root.removeAttribute = function (k) { delete root.dataset[k.replace(/^data-/, "")]; };
  root.getAttribute = function (k) { return root.dataset[k.replace(/^data-/, "")] ?? ""; };
  const doc = {
    body: makeEl("body"),
    documentElement: root,
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeEl(id));
      return els.get(id);
    },
    createElement: (tag) => Object.assign(makeEl(""), { tagName: String(tag).toUpperCase() }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  doc.__els = els;
  return doc;
}

function extractInlineScripts(html) {
  const out = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

function runPage(name, appJs, html) {
  const doc = makeDocument();
  const calls = [];
  const sandbox = {
    console,
    document: doc,
    location: { pathname: "/" + name, search: "", href: "http://127.0.0.1:8050/" + name },
    URLSearchParams,
    setTimeout, clearTimeout, setInterval, clearInterval,
    EventSource: class { constructor(u) { this.url = u; } close() {} addEventListener() {} },
    fetch: async (u, o) => { calls.push(String(u)); return { ok: true, json: async () => ({}) }; },
    alert() {}, confirm: () => true,
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    __calls: calls,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const errs = [];
  try {
    vm.runInContext(appJs, ctx, { filename: "app.js" });
  } catch (e) { errs.push(`[app.js] ${e.name}: ${e.message}`); return { errs, doc, calls }; }

  for (const [i, code] of extractInlineScripts(html).entries()) {
    try {
      vm.runInContext(code, ctx, { filename: `${name}#inline${i + 1}` });
    } catch (e) { errs.push(`[${name} 内联脚本#${i + 1}] ${e.name}: ${e.message}`); }
  }
  return { errs, doc, calls, ctx };
}

let fail = 0;
const appJs = fs.readFileSync(path.join(STATIC, "app.js"), "utf8");
console.log("前端页面自检（vm + DOM 桩）\n" + "=".repeat(56));
for (const p of PAGES) {
  const html = fs.readFileSync(path.join(STATIC, p), "utf8");
  const { errs, doc, calls } = runPage(p, appJs, html);
  const handlers = [];
  for (const [id, el] of doc.__els) {
    for (const k of ["onclick", "onchange", "onsubmit"]) if (typeof el[k] === "function") handlers.push(`${id}.${k.replace("on", "")}`);
  }
  const st = errs.length ? "❌ 脚本错误" : "✅ 脚本执行通过";
  if (errs.length) fail++;
  console.log(`\n${p.padEnd(14)} ${st}`);
  errs.forEach((e) => console.log("   " + e));
  console.log(`   绑定事件 ${handlers.length} 个：${handlers.slice(0, 12).join(", ") || "（无）"}`);
  if (calls.length) console.log(`   已发起请求：${[...new Set(calls)].join(", ")}`);
}
console.log("\n" + "=".repeat(56));
console.log(fail ? `❌ ${fail} 个页面存在脚本错误` : "✅ 全部页面脚本正常");
process.exit(fail ? 1 : 0);
