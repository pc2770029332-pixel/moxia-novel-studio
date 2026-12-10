#!/usr/bin/env node
/* Browser regression tests. Uses temporary data and an in-process fake model.
   Run with NODE_PATH pointing to a Playwright installation, then:
     node tools/verify_ui.js
   Override NOVELFORGE_PYTHON / NOVELFORGE_TEST_CODE to test another checkout. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { chromium } = require("playwright");

const root = process.env.NOVELFORGE_TEST_CODE || path.resolve(__dirname, "..");
const python = process.env.NOVELFORGE_PYTHON || "/Users/pengzhi/NovelFlow/.venv312/bin/python";
const data = fs.mkdtempSync(path.join(os.tmpdir(), "novelforge-ui-"));
const port = Number(process.env.NOVELFORGE_TEST_PORT || 18051);
const origin = `http://127.0.0.1:${port}`;
const errors = [];
let browser;

const fixture = String.raw`
import asyncio, json
from pathlib import Path
import uvicorn
from src.creation import engine, adapt, material
from src.distill.engine import DistillJob

adapt_calls = []
class FakeModel:
    async def chat_stream(self, cfg, messages, *, role="", **kwargs):
        await asyncio.sleep(0.02)
        if role.startswith("adapt_"):
            adapt_calls.append(role)
            (main.config.BASE_DIR / "test-adapt-calls.json").write_text(json.dumps(adapt_calls))
            await asyncio.sleep(3)
        if role == "chapter_outline":
            yield "\n\n".join(f"## 第 {n} 章\n本章功能：推进主线\n主角寻找线索。" for n in range(1, 13))
        elif role in ("writer", "polisher"):
            yield "# 寻找线索\n\n" + "他推开门，桌上多了一张陌生的纸。" * 180
        elif role == "continuity":
            yield json.dumps({"summary": "找到线索", "characters": {}, "open_threads": [], "facts": []})
        elif role == "adapt_plan":
            yield json.dumps({"title": "新城旧事", "genre": "悬疑", "premise": "在新城追查旧案", "changes": [{"kind": "背景", "from": "旧城", "to": "新城", "why": "按作者要求"}]})
        elif role.startswith("adapt_"):
            sections = adapt.PLAN_SECTIONS if role == "adapt_setting" else adapt.STRUCT_SECTIONS
            yield "\n\n".join("## " + s + "\n主角在新城追查旧案，找到一张纸。" for s in sections)
        else:
            yield "# 设定与规划\n\n主角寻找失物，逐步揭开真相。"
    async def chat(self, cfg, messages, **kwargs):
        return json.dumps({"findings": [], "summary": "通过"})
    async def close(self):
        pass

engine.LLMClient = FakeModel
import src.main as main
async def categories(gender):
    return [{"id": "1", "name": "悬疑"}]
main.market_scan.fetch_categories = categories
for ident, title, chapter in (("ui-a", "测试作品甲", True), ("ui-b", "测试作品乙", True), ("ui-empty", "空白作品", False)):
    wf = engine.NovelWorkflow(ident, engine.NovelInput.from_dict({"title": title, "total_words": 4000, "machine_review": False}), {"default": {}}, main.config.CREATION_DIR / ident)
    if not chapter:
        for key in adapt.REQUIRED_BLOCKS:
            material.replace_block(wf.output_dir, key, "主角在旧城追查失物。")
    if chapter:
        wf._write("chapters/001-polished.md", "# " + title + "第一章\n\n" + title + "的正文。")
        wf._write("chapters/001-polished.md", "# " + title + "第一章\n\n" + title + "的新正文。")
        wf.status, wf.current_step = "done", "archiver"
        wf.archive_path = str(wf._write("final/全书.md", title + "的新正文。"))
        wf._save_state()
uvicorn.run(main.app, host="127.0.0.1", port=${port}, log_level="error")
`;
const server = spawn(python, ["-c", fixture], {
  cwd: root,
  env: { ...process.env, NOVELFORGE_HOME: data, NOVELFORGE_LOG: path.join(data, "logs") },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (chunk) => { serverLog += chunk; });
server.stderr.on("data", (chunk) => { serverLog += chunk; });

async function ready() {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null) throw new Error(serverLog);
    try { if ((await fetch(origin + "/api/health")).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("测试服务未启动\n" + serverLog);
}

async function run() {
  await ready();
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  const pages = ["index", "distill", "create", "config", "prompts", "read", "market"];
  for (const name of pages) {
    await page.goto(`${origin}/${name}.html`);
    await page.waitForLoadState("networkidle");
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => applyTheme(value), theme);
      for (const width of [320, 375, 414, 768, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        const overflowing = await page.evaluate(() => [...document.querySelectorAll("body *")].filter((el) => {
          const rect = el.getBoundingClientRect();
          if (!rect.width || !rect.height || getComputedStyle(el).position === "fixed") return false;
          for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
            if (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(parent).overflowX)) return false;
          }
          return rect.right > innerWidth + 1 || rect.left < -1;
        }).map((el) => `${el.tagName}#${el.id}.${el.className}`).slice(0, 6));
        assert.deepEqual(overflowing, [], `${name} ${theme} ${width}px 横向溢出`);
      }
    }
    await page.screenshot({ path: path.join(data, `${name}.png`), fullPage: true });
  }
  console.log("✅ 七个页面，浅深主题与五种宽度，未发现运行错误和横向溢出");

  await page.goto(origin + "/create.html?wf=ui-a");
  await page.locator("#chapter-list [data-no='1']").click();
  await page.locator(".tab[data-tab='history']").click();
  await page.locator("#reader-history [data-hist]").waitFor();
  assert.equal(await page.locator("#history [data-wf]").count(), 3);
  await page.locator(".tab[data-tab='edit']").click();
  await page.locator("#reader-edit").fill("# 手改测试\n\n正确保存这一段。");
  await page.locator("#save-chapter").click();
  await page.waitForFunction(() => document.querySelector("#save-chapter").disabled);
  let response = await page.request.get(origin + "/api/workflows/ui-a/chapters/1");
  assert.match((await response.json()).body, /正确保存/);
  await page.route("**/api/workflows/ui-a/chapters/1", (route) => route.request().method() === "PUT"
    ? route.fulfill({ status: 500, contentType: "application/json", body: '{"detail":"模拟写盘失败"}' }) : route.continue());
  await page.locator("#reader-edit").fill("保存失败时保留输入");
  await page.locator("#save-chapter").click();
  await page.waitForFunction(() => document.querySelector(".toast").textContent.includes("模拟写盘失败"));
  assert.equal(await page.locator("#save-chapter").isEnabled(), true);
  await page.unroute("**/api/workflows/ui-a/chapters/1");
  console.log("✅ 章节历史可查看，保存成功落盘，保存失败保留修改并明确报错");

  await page.goto(origin + "/prompts.html");
  await page.locator("textarea[data-group]").first().waitFor();
  const first = page.locator("textarea[data-kind='system']").first();
  const second = page.locator("textarea[data-kind='system']").nth(1);
  await first.fill((await first.inputValue()) + "\n第一处修改");
  await second.fill((await second.inputValue()) + "\n第二处未保存修改");
  await page.locator("[data-save]").first().click();
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("已保存"));
  assert.match(await second.inputValue(), /第二处未保存修改/);
  await page.locator("#save-all").click();
  await page.waitForFunction(() => document.querySelector("#msg").textContent.includes("已保存"));
  assert.match(await second.inputValue(), /第二处未保存修改/);
  console.log("✅ 提示词逐项保存保留其他修改，保存全部成功");

  await page.goto(origin + "/config.html");
  await page.locator("[data-role='default'][data-field='fb_base_url']").fill("https://fallback.invalid/v1");
  await page.locator("[data-role='default'][data-field='fb_api_key']").fill("test-only-key");
  await page.locator("#save").click();
  await page.waitForFunction(() => document.querySelector("#save-msg").textContent.includes("已保存"));
  response = await page.request.get(origin + "/api/settings");
  assert.equal((await response.json()).settings.default.fallback.base_url, "https://fallback.invalid/v1");
  await page.locator("[data-role='default'][data-field='fb_base_url']").fill("");
  await page.locator("[data-role='default'][data-field='fb_api_key']").fill("");
  await page.locator("#save-default").click();
  await page.waitForFunction(() => document.querySelector("#default-msg").textContent.includes("已保存"));
  response = await page.request.get(origin + "/api/settings");
  assert.deepEqual((await response.json()).settings.default.fallback, {});
  console.log("✅ 备用模型配置可保存及清空");

  await page.goto(origin + "/read.html");
  await page.locator("[data-wf='ui-b']").click();
  await page.waitForFunction(() => document.querySelector("#reader-body").textContent.includes("测试作品乙"));
  await page.locator("[data-wf='ui-empty']").click();
  await page.waitForFunction(() => document.querySelector("#reader-body").textContent.includes("这本书还没有正文"));
  assert.equal(await page.locator("#next-ch").isDisabled(), true);
  assert.equal(await page.locator("#prev-ch").isDisabled(), true);
  console.log("✅ 书房切换空作品清掉旧正文，首尾翻页按钮状态正确");

  await page.goto(origin + "/create.html?wf=ui-empty");
  await page.waitForFunction(() => document.querySelector("#source-state").textContent.includes("已挂 3 块"));
  await page.locator("#adapt-opinions").fill("把旧城改成新城，保留人物关系。");
  const queued = page.waitForResponse((r) => r.url().endsWith("/ui-empty/adapt") && r.request().method() === "POST");
  await page.locator("#adapt-run").click();
  assert.equal((await queued).status(), 202);
  await page.locator(".nav a[href='/config.html']").click();
  await page.locator("[data-role='default'][data-field='model']").waitFor();
  await page.locator(".nav a[href='/create.html']").click();
  await page.waitForFunction(() => document.querySelector("#adapt-msg").textContent.includes("可以切换页面"));
  assert.equal(await page.locator("#adapt-run").isDisabled(), true);
  assert.equal(await page.locator("#start").isDisabled(), true);
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#adapt-msg").textContent.includes("方案已生成"), { timeout: 20000 });
  assert.equal(await page.locator("#adapt-apply").isEnabled(), true);
  assert.equal(await page.locator("#adapt-result").isVisible(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "test-adapt-calls.json"))),
    ["adapt_plan", "adapt_setting", "adapt_structure"]);
  console.log("✅ 方案生成中切配置页、返回、刷新后自动恢复，完成后显示结果，三次模型调用各执行一次");
  await page.locator("#start").click();
  await page.locator("#new-book").waitFor();
  await page.locator("#new-book").click();
  await page.goto(origin + "/create.html");
  await page.locator("#title").fill("自动验收新书");
  await page.locator("#adapt-opinions").fill("把城市改为新城");
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#title").value === "自动验收新书");
  assert.equal(await page.locator("#adapt-opinions").inputValue(), "把城市改为新城");
  await page.locator("#total_words").fill("4000");
  await page.locator("#start").click();
  for (let n = 0; n < 5; n++) {
    const result = await Promise.race([
      page.locator("#approve").waitFor({ timeout: 10000 }).then(() => "review"),
      page.waitForFunction(() => document.querySelector("#download a") !== null, { timeout: 10000 }).then(() => "done"),
    ]);
    if (result === "done") break;
    await page.locator("#approve").click();
    await page.locator("#approve").waitFor({ state: "detached" });
  }
  await page.locator("#download a").waitFor();
  console.log("✅ 新书表单与改编意见刷新恢复，创作、审核、生成正文、归档下载全流程");
  assert.deepEqual(errors, [], "页面运行错误");
  console.log(`截图与测试数据保存在 ${data}`);
}

run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  server.kill("SIGTERM");
});
