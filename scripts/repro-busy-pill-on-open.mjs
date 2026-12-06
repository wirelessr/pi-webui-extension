#!/usr/bin/env node
/**
 * Repro + regression: opening a session whose turn is running must not flash
 * "interrupted" in the pill.
 *
 * On a switch, doInit awaits the first /api/status (busy:true) but does not
 * apply it to the pill; the history render then reads a transcript ending on a
 * tool call and sets busy=false => "interrupted", until a SECOND status (or the
 * next 3 s sessions poll) turns the pill busy. A bridge that answers that second
 * status late (replaying a big turn to another viewer) stretches the window.
 *
 * Spawns a test hub on :8797 against an isolated PI_BRIDGE_DIR with one stub
 * bridge (status, history, commands, attach stream), and headless Chrome.
 * The stub tells the browser's proxied requests (Chrome user-agent) from the
 * hub's own 2 s status poll (Node user-agent): the browser's first status is
 * answered at once, every later one only after SECOND_STATUS_DELAY_MS. The last
 * history entry is an assistant tool call (mid-turn transcript).
 *   P1  the pill never shows "interrupted" while the bridge reports busy
 *       (recorded on every pill change from page load until the delayed second
 *       status was answered), and shows "busy"
 *   P2  the bridge then goes idle (turn really cut off): the pill ends on
 *       "interrupted"
 * Red before the fix (P1 sees "interrupted"), green after.
 * Runs the hub from the current directory (run it from a checkout of the
 * baseline for the red verdict). Never touches real sessions.
 *
 * Usage: node scripts/repro-busy-pill-on-open.mjs
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HUB_PORT = 8797;
const STUB_PORT = 17339;
const CDP_PORT = 9226;
const SECOND_STATUS_DELAY_MS = 7000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = mkdtempSync(join(tmpdir(), "repro-pill-"));
const SID = "stub-pill-session";

let busy = true;
let browserStatusCount = 0;
let secondStatusAnsweredAt = null;
const open = new Set();

const statusBody = () => ({
  status: "ok", busy, sessionFile: null, sessionId: SID, sessionName: "pill", port: STUB_PORT, pid: process.pid,
  startedAt: 1, historyRev: 0, model: "m", cwd: "/tmp",
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null, totalCost: 0 },
  context: { tokens: null, contextWindow: 1000, percent: null },
});
const history = [
  { id: "1", role: "user", text: "run the long job" },
  { id: "2", role: "assistant", toolCalls: [{ id: "tc1", name: "bash", arguments: { command: "sleep 600" } }] },
];

const stub = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const fromBrowser = /Mozilla/.test(req.headers["user-agent"] || "");
  const json = (o, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  if (url.pathname === "/api/status") {
    if (!fromBrowser) return json(statusBody()); // the hub's own poll
    browserStatusCount++;
    if (browserStatusCount === 1) return json(statusBody());
    open.add(res);
    setTimeout(() => {
      open.delete(res);
      if (secondStatusAnsweredAt === null) secondStatusAnsweredAt = Date.now();
      json(statusBody());
    }, SECOND_STATUS_DELAY_MS);
    return;
  }
  if (url.pathname === "/api/history") return json({ history, total: history.length, start: 0 });
  if (url.pathname === "/api/commands") return json({ commands: [] });
  if (url.pathname === "/api/stream/attach") {
    if (!busy) return json({ error: "No active stream to attach" }, 409);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write(": open\n\n");
    open.add(res);
    return;
  }
  json({ error: "not stubbed" }, 404);
});
await new Promise((r) => stub.listen(STUB_PORT, "127.0.0.1", r));

writeFileSync(join(iso, `${SID}.json`), JSON.stringify({
  port: STUB_PORT, host: "127.0.0.1", sessionId: SID, sessionName: "pill",
  cwd: "/tmp", pid: process.pid, piPid: process.pid, startedAt: Date.now(),
}));

const hub = spawn("node", ["packages/hub/src/server.js"], {
  env: { HOME: process.env.HOME, PATH: process.env.PATH, PI_BRIDGE_DIR: iso, PI_HUB_PORT: String(HUB_PORT), PI_HUB_HOST: "127.0.0.1", PI_HTTP_HOST: "127.0.0.1", PI_HTTP_PORT: "18430" },
  stdio: "ignore",
});
const chrome = spawn(CHROME, [`--remote-debugging-port=${CDP_PORT}`, "--headless=new", "--no-first-run", `--user-data-dir=${join(iso, "chrome")}`, "about:blank"], { stdio: "ignore" });

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws open failed")); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  const evalPage = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
  return { send, evalPage, close: () => ws.close() };
}

// Every pill change from document start, with a timestamp.
const RECORDER = `
  window.__pill = [];
  new MutationObserver(() => {
    const el = document.getElementById('busy-indicator');
    if (!el) return;
    const t = el.textContent;
    const last = window.__pill[window.__pill.length - 1];
    if (!last || last.text !== t) window.__pill.push({ text: t, at: Date.now() });
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });`;

const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`); };
let tab;
try {
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${HUB_PORT}/api/sessions`); break; } catch { await sleep(200); } }
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    try { target = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: "PUT" })).json(); } catch { await sleep(250); }
  }
  tab = await cdpConnect(target.webSocketDebuggerUrl);
  await tab.send("Page.enable");
  await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER });
  await sleep(2500); // let the hub's poll see the session as busy
  await tab.send("Page.navigate", { url: `http://127.0.0.1:${HUB_PORT}/` });

  for (let i = 0; i < 100 && secondStatusAnsweredAt === null; i++) await sleep(100);
  await sleep(300);
  const pill1 = await tab.evalPage("JSON.stringify(window.__pill)");
  const seen1 = JSON.parse(pill1 || "[]");
  const rendered = await tab.evalPage("document.querySelectorAll('#messages .tool-block, #messages .message').length");
  const inWindow = seen1.filter((p) => p.at <= secondStatusAnsweredAt);
  const texts = inWindow.map((p) => p.text);
  const t0 = inWindow[0]?.at ?? 0;
  const timeline = inWindow.map((p) => `${p.text}@+${p.at - t0}ms`).join(" -> ");
  check("P0 history rendered and the second status was delayed", rendered > 0 && secondStatusAnsweredAt !== null && browserStatusCount >= 2, `rendered=${rendered} browserStatus=${browserStatusCount}`);
  check("P1 no \"interrupted\" while the bridge reports busy", texts.includes("busy") && !texts.includes("interrupted"), `pill (until the delayed status, +${secondStatusAnsweredAt - t0}ms): ${timeline}`);

  busy = false;
  for (const r of open) { try { r.end(); } catch {} }
  open.clear();
  let final = null;
  for (let i = 0; i < 80; i++) {
    final = await tab.evalPage("document.getElementById('busy-indicator')?.textContent");
    if (final === "interrupted") break;
    await sleep(200);
  }
  check("P2 bridge idle + transcript ends mid-turn => \"interrupted\"", final === "interrupted", `final pill=${final}`);
} catch (e) {
  console.error(e);
  results.push(false);
} finally {
  try { tab?.close(); } catch {}
  for (const r of open) { try { r.destroy(); } catch {} }
  chrome.kill("SIGKILL");
  hub.kill("SIGKILL");
  stub.close();
  await sleep(300);
  rmSync(iso, { recursive: true, force: true });
}
const ok = results.length === 3 && results.every(Boolean);
console.log(ok ? "VERDICT: GREEN" : "VERDICT: RED");
process.exit(ok ? 0 : 1);
