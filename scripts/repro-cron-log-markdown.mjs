#!/usr/bin/env node
/**
 * Repro/verdict for the Cron panel log overlay rendering markdown.
 *
 * Fabricates two finished runs under an isolated PI_BRIDGE_DIR (no pi, no model):
 *   plain   - a markdown report with a table
 *   fenced  - the same report wrapped by the model in one ``` fence + a trailer line
 * Starts a shadow hub from the working tree (or REPRO_REPO), opens each run's Log
 * in headless Chrome and asserts the overlay shows a real <table> and no <pre><code>
 * wrapping it. Red before the fix (the log is a plain <pre>), green after.
 *
 * Self-cleaning: kills only the process groups it started, keeps the isolated dir.
 * Never touches the real hub or data/. Prints PASS/FAIL lines and a VERDICT line.
 *
 * Usage: node scripts/repro-cron-log-markdown.mjs   (CHROME=<exe> overrides Chrome)
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const REPO = process.env.REPRO_REPO || process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const groups = new Set();
let iso;
let failed = false;

const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
  if (!ok) failed = true;
};

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

function cleanup() {
  for (const g of groups) {
    try {
      process.kill(-g, "SIGTERM");
    } catch {}
  }
  if (iso) console.log(`evidence kept in ${iso}`);
}

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error("ws open failed"));
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((res) => {
      const n = ++id;
      pending.set(n, res);
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  const evalPage = async (body) => {
    const r = await send("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  return { send, evalPage };
}

const REPORT = "## Report\n\n| item | count |\n|---|---|\n| **mail** | 3 |\n| [link](https://example.com) | 4 |\n";
const RUNS = [
  { runId: "repro-20260101T000000Z-aaaa", text: `${REPORT}\nExit code: 0\n` },
  { runId: "repro-20260101T000100Z-bbbb", text: `Warning: No project session found with id 'x'; creating a new session with that id.\n\`\`\`\n${REPORT}\`\`\`\n\nExit code: 0\n` },
];

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME} (set CHROME=<path>)`);
  iso = mkdtempSync(join(tmpdir(), "repro-cron-log-"));
  const cronDir = join(iso, "cron");
  const runsDir = join(cronDir, "runs");
  mkdirSync(runsDir, { recursive: true });
  const job = { id: "repro", name: "repro job", schedule: "0 0 1 1 *", model: "x/y", cwd: iso, enabled: false, prompt: "-" };
  writeFileSync(join(cronDir, "cron-jobs.json"), JSON.stringify({ jobs: [job] }));
  RUNS.forEach((r, i) => {
    const dir = join(runsDir, r.runId);
    mkdirSync(dir);
    const at = `2026-01-01T00:0${i}:00.000Z`;
    writeFileSync(join(dir, "run.json"), JSON.stringify({ runId: r.runId, jobId: "repro", sessionId: `00000000-0000-4000-8000-00000000000${i}`, name: `cron: repro ${i}`, scheduledFor: at, createdAt: at, trigger: "schedule", state: "ok", shellPid: 1, startedAt: at, endedAt: at, exitCode: 0 }));
    writeFileSync(join(dir, "out.log"), r.text);
    writeFileSync(join(dir, "exit"), "0\n");
  });

  const hubPort = await freePort();
  const cdpPort = await freePort();
  const sessionPortBase = await freePort();
  const env = { PI_BRIDGE_DIR: iso, PI_HUB_PORT: String(hubPort), PI_HUB_HOST: "127.0.0.1", PI_HTTP_HOST: "127.0.0.1", PI_HTTP_PORT: String(sessionPortBase), PI_CRON_TICK_MS: "5000" };
  for (const k of ["HOME", "USER", "PATH", "LANG"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  const hubLog = openSync(join(iso, "hub.log"), "a");
  const hub = spawn("node", ["packages/hub/src/server.js"], { cwd: REPO, env, detached: true, stdio: ["ignore", hubLog, hubLog] });
  groups.add(hub.pid);
  const chrome = spawn(CHROME, [`--remote-debugging-port=${cdpPort}`, "--headless=new", "--no-first-run", "--window-size=1400,900", `--user-data-dir=${join(iso, "chrome-profile")}`, "about:blank"], { detached: true, stdio: "ignore" });
  groups.add(chrome.pid);

  let wsUrl;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(500);
    try {
      wsUrl = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl;
    } catch {}
  }
  if (!wsUrl) throw new Error("Chrome DevTools target not found");
  const page = await cdpConnect(wsUrl);
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.alert = () => {}; localStorage.setItem('pi-hub-cron-collapsed', 'false');" });
  await page.send("Page.navigate", { url: `http://127.0.0.1:${hubPort}/` });
  const waitFor = (cond, ms) => page.evalPage(`for (let i = 0; i < ${ms / 250}; i++) { if (${cond}) return true; await new Promise((r) => setTimeout(r, 250)); } return false;`);

  if (!(await waitFor("document.querySelector('.cron-job')", 20000))) throw new Error(`hub page did not load the cron panel (see ${join(iso, "hub.log")})`);
  await page.evalPage("[...document.querySelectorAll('.cron-job-name')].find((e) => e.textContent.includes('repro job')).click();");
  check("setup: both fabricated runs are listed", await waitFor("document.querySelectorAll('.cron-run').length === 2", 15000));

  // Newest first: row 0 is the fenced run, row 1 the plain one.
  for (const [row, label] of [[1, "plain"], [0, "fenced"]]) {
    await page.evalPage(`[...document.querySelectorAll('.cron-run')[${row}].querySelectorAll('.cron-btn')].find((b) => b.textContent === 'Log').click();`);
    await waitFor("document.querySelector('.cron-log-view .cron-log-md')?.textContent.includes('mail')", 10000);
    const r = await page.evalPage(`
      const v = document.querySelector('.cron-log-view');
      const md = v.querySelector('.cron-log-md');
      return {
        tables: md ? md.querySelectorAll('table').length : 0,
        cells: md ? md.querySelectorAll('td').length : 0,
        bold: md ? md.querySelectorAll('td strong').length : 0,
        link: md ? md.querySelectorAll('td a[href="https://example.com"]').length : 0,
        codeBlocks: md ? md.querySelectorAll('pre').length : 0,
        mdVisible: !!md && getComputedStyle(md).display !== 'none',
      };`);
    check(`${label}: the log renders a markdown table (not a code block)`, r.tables === 1 && r.cells === 4 && r.bold === 1 && r.link === 1 && r.codeBlocks === 0 && r.mdVisible, JSON.stringify(r));
    await page.evalPage("document.querySelector('.cron-log-view .tree-view-close:last-child').click();");
    await sleep(300);
  }
}

process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(130));
main()
  .catch((e) => {
    console.error("FAIL harness error:", e.message);
    failed = true;
  })
  .finally(() => {
    console.log(`VERDICT: ${failed ? "RED" : "GREEN"}`);
    process.exit(failed ? 1 : 0);
  });
