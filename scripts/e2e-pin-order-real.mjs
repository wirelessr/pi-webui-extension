#!/usr/bin/env node
/**
 * Real end-to-end for the sidebar ordering key (last USER input) and Pin, with
 * real pi sessions streaming real agent output. Shadow procedure per
 * .pi/skills/pi-webui-shadow/SKILL.md: an isolated $ISO (PI_BRIDGE_DIR), a
 * working-tree hub on a spare loopback port, sessions spawned by that hub via
 * POST /api/new-session on their own spare loopback port range, an env -i
 * style environment with an empty isolated ZDOTDIR, headless Chrome over raw
 * CDP driving the real sidebar with real mouse events.
 *
 *   1  prompt B, then A (short prompts): /api/sessions order is A,B
 *   2  prompt B with a multi-step bash task (stream:true); a user prompt is
 *      itself input, so B moves up first (recorded, by design); then a short
 *      prompt to A while B is busy: A,B. From then until B has finished and
 *      shows done/unread, /api/sessions and the sidebar stay A,B on every
 *      sample, while B's jsonl keeps receiving assistant/toolResult entries
 *   3  a new user prompt to B moves B above A (B,A)
 *   4  B in a group (UI "New group…"); Pin B through the context menu: a
 *      "Pinned" section above the age sections, hub-state pinned:[B], group
 *      membership kept; an old-client PUT without `pinned` keeps it; a PUT
 *      with pinned:[] clears it; re-pin then Unpin via menu restores the
 *      sidebar and the membership exactly
 *   5  pin A then B (reverse of activity order): Pinned shows A,B, pinned:[A,B]
 *
 * Self-cleaning on any exit: kill-session for each recorded session, then
 * group kills of only the recorded process groups (sessions, hub, Chrome);
 * deletes only its own discovery files and the session jsonl of recorded ids
 * (copied into $ISO/evidence first); restores the default-model keys of
 * ~/.pi/agent/settings.json if the model switch changed them. Keeps $ISO and
 * prints its path. Never touches the live hub, live sessions or real data/.
 *
 * Usage: node scripts/e2e-pin-order-real.mjs   (from the repo root)
 *   E2E_MODEL  provider/id for the sessions (default: a cheap Fireworks model)
 *   CHROME     Chrome executable (default: the macOS app path)
 * Prints PASS/FAIL lines, one ITEM line per item and a VERDICT line; exit 0
 * green, 1 red, 2 setup error.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const REPO = process.cwd();
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const MODEL = process.env.E2E_MODEL || "fireworks/accounts/fireworks/models/deepseek-v4p1-flash";
const [MODEL_PROVIDER, ...modelRest] = MODEL.split("/");
const MODEL_ID = modelRest.join("/");
const SETTINGS = join(homedir(), ".pi", "agent", "settings.json");
const SETTINGS_KEYS = ["defaultProvider", "defaultModel", "defaultThinkingLevel"];
const SESSIONS_ROOT = join(homedir(), ".pi", "agent", "sessions");
const LONG_TASK =
  "Use the bash tool to run these four commands as four separate tool calls, one after another, waiting for each result before making the next call: " +
  "`echo step1; sleep 3`, then `echo step2; sleep 3`, then `echo step3; sleep 3`, then `echo step4; sleep 3`. After the last one, reply with the single word: finished.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const groups = new Map(); // pgid -> label, every process group this script started or learned from its own records
const sessions = []; // { label, pid, sessionId, sessionFile, port }
const streams = []; // AbortControllers of open SSE prompts
const items = {}; // item -> [ok, ...]
let iso, hubPort, settingsBefore = null, cleaned = false, setupError = false;

function check(item, name, ok, detail = "") {
  (items[item] ??= []).push(!!ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${item} ${name}${detail ? ` ${detail}` : ""}`);
}
const info = (msg) => console.log(`INFO ${msg}`);

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}
const listening = (port) => spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).stdout.trim();
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
// Members by pgid with their state; a not-yet-reaped child of this script shows as Z.
const groupMembers = (pgid) => spawnSync("ps", ["-axo", "pid=,pgid=,stat="], { encoding: "utf8" }).stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f[1] === String(pgid)).map((f) => `${f[0]}(${f[2]})`).join(" ");

// Poll an observable condition until it holds or the bound passes.
async function waitFor(fn, timeoutMs, everyMs = 250) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(everyMs);
  }
}

const hub = async (path, init) => {
  const r = await fetch(`http://127.0.0.1:${hubPort}${path}`, init);
  return r.json();
};
const hubJson = (path, method, body) => hub(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const listOrder = async () => (await hub("/api/sessions")).sessions;

function readEntries(file) {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
const lastAssistant = (s) => readEntries(s.sessionFile).filter((e) => e.type === "message" && e.message?.role === "assistant").at(-1)?.message;

function readSettingsKeys() {
  try { const d = JSON.parse(readFileSync(SETTINGS, "utf8")); return Object.fromEntries(SETTINGS_KEYS.map((k) => [k, d[k]])); } catch { return null; }
}

function sessionFilesOf(rec) {
  const out = new Set();
  if (rec.sessionFile?.startsWith(SESSIONS_ROOT) && rec.sessionFile.endsWith(`_${rec.sessionId}.jsonl`) && existsSync(rec.sessionFile)) out.add(rec.sessionFile);
  let dirs = [];
  try { dirs = readdirSync(SESSIONS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch {}
  for (const d of dirs) {
    let files = [];
    try { files = readdirSync(join(SESSIONS_ROOT, d.name)); } catch {}
    for (const f of files) if (f.endsWith(`_${rec.sessionId}.jsonl`)) out.add(join(SESSIONS_ROOT, d.name, f));
  }
  return [...out];
}

// ── CDP ──
async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws open failed")); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  const evalPage = async (body) => {
    const r = await send("Runtime.evaluate", { expression: `(async () => { ${PAGE_HELPERS} ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result?.result?.value;
  };
  return { send, evalPage, close: () => ws.close() };
}

// Sidebar as data: sections [{label, rows}] where a row is an id or "g:<gid>[id,id]".
const PAGE_HELPERS = `
  const list = document.getElementById("sessions-list");
  const ids = (root) => [...root.querySelectorAll(":scope > .session-item")].map((e) => e.dataset.sid);
  const sidebar = () => {
    const parts = []; let cur = null;
    for (const c of list.children) {
      if (c.classList.contains("sidebar-divider")) { cur = { label: c.textContent, rows: [] }; parts.push(cur); continue; }
      if (!c.classList.contains("session-item") && !c.classList.contains("group")) continue;
      const r = c.classList.contains("group") ? "g:" + c.dataset.gid + "[" + ids(c.querySelector(".group-body")).join(",") + "]" : c.dataset.sid;
      if (cur) cur.rows.push(r); else parts.push({ label: "", rows: [r] });
    }
    const rows = [...list.querySelectorAll(".session-item")].map((e) => ({ sid: e.dataset.sid, unread: e.classList.contains("session-unread"), busy: e.classList.contains("session-busy"), meta: e.querySelector(".item-meta")?.textContent ?? "" }));
    return { parts, order: rows.map((r) => r.sid), rows, active: document.querySelector(".session-item.current")?.dataset.sid ?? null };
  };
  const rect = (sel) => { const el = document.querySelector(sel); if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 }; };
`;

async function main() {
  if (!process.env.FIREWORKS_API_KEY) { console.error("ERROR FIREWORKS_API_KEY is not set"); setupError = true; return; }
  if (!existsSync(CHROME)) { console.error(`ERROR Chrome not found at ${CHROME}`); setupError = true; return; }
  for (const bin of ["pi", "zsh", "tail", "lsof"]) if (spawnSync("sh", ["-c", `command -v ${bin}`]).status !== 0) { console.error(`ERROR ${bin} not on PATH`); setupError = true; return; }

  iso = mkdtempSync("/tmp/pi-shadow-pin-");
  const work = join(iso, "work");
  const zdot = join(iso, "zdot");
  const shots = join(iso, "shots");
  const evidence = join(iso, "evidence");
  for (const d of [work, zdot, shots, evidence]) mkdirSync(d, { recursive: true });
  writeFileSync(join(zdot, ".zshenv"), "export E2E_SHADOW_SENTINEL=1\n");
  settingsBefore = readSettingsKeys();
  writeFileSync(join(iso, "settings-keys.before.json"), JSON.stringify(settingsBefore, null, 2));

  hubPort = await freePort();
  const cdpPort = await freePort();
  const sessionBase = await freePort();
  for (const p of [hubPort, cdpPort, ...Array.from({ length: 6 }, (_, i) => sessionBase + i)]) {
    const l = listening(p);
    if (l) { console.error(`ERROR port ${p} is not free:\n${l}`); setupError = true; return; }
  }
  info(`isolated dir ${iso}; hub 127.0.0.1:${hubPort}; session ports from ${sessionBase}; CDP ${cdpPort}; model ${MODEL}`);

  const env = {
    PI_BRIDGE_DIR: iso, PI_HUB_PORT: String(hubPort), PI_HUB_HOST: "127.0.0.1", PI_HTTP_HOST: "127.0.0.1", PI_HTTP_PORT: String(sessionBase),
    ZDOTDIR: zdot, PI_AUTO_NAME: "0",
  };
  for (const k of ["HOME", "USER", "PATH", "LANG", "FIREWORKS_API_KEY"]) if (process.env[k] !== undefined) env[k] = process.env[k];
  const hubLog = openSync(join(iso, "hub.log"), "a");
  const hubProc = spawn("node", ["packages/hub/src/server.js"], { cwd: REPO, env, detached: true, stdio: ["ignore", hubLog, hubLog] });
  groups.set(hubProc.pid, "hub");
  writeFileSync(join(iso, "hub.pid"), String(hubProc.pid));
  const up = await waitFor(async () => (await fetch(`http://127.0.0.1:${hubPort}/api/sessions`)).ok, 15000);
  const owner = listening(hubPort);
  if (!up || !owner.split("\n").slice(1).every((l) => l.split(/\s+/)[1] === String(hubProc.pid))) {
    console.error(`ERROR shadow hub not up on ${hubPort} as pid ${hubProc.pid}:\n${owner}\n${readFileSync(join(iso, "hub.log"), "utf8").slice(-600)}`);
    setupError = true; return;
  }
  const initial = await listOrder();
  if (initial.length) { console.error(`ERROR shadow hub lists sessions before any were started: ${JSON.stringify(initial)}`); setupError = true; return; }
  info(`shadow hub pid ${hubProc.pid} listening alone on ${hubPort}, {"sessions":[]}`);

  // ── Two real sessions through the hub ──
  for (const label of ["A", "B"]) {
    const r = await hubJson("/api/new-session", "POST", { cwd: work });
    if (!r.pid) throw new Error(`new-session ${label}: ${JSON.stringify(r)}`);
    groups.set(r.pid, `session ${label}`);
    const s = await waitFor(async () => (await listOrder()).find((x) => x.pid === r.pid), 60000);
    if (!s) throw new Error(`session ${label} (pid ${r.pid}) never appeared in /api/sessions; see ${iso}/hub-spawn.log`);
    const disc = JSON.parse(readFileSync(join(iso, `${s.sessionId}.json`), "utf8"));
    const rec = { label, pid: r.pid, sessionId: s.sessionId, sessionFile: disc.sessionFile, port: s.port };
    sessions.push(rec);
    const ok = await waitFor(async () => (await fetch(`http://127.0.0.1:${hubPort}/s/${rec.sessionId}/api/status`)).ok, 30000);
    if (!ok) throw new Error(`session ${label}: status never answered through the hub`);
    info(`session ${label}: pid/pgid ${rec.pid}, port ${rec.port}, id ${rec.sessionId}`);
  }
  const [A, B] = sessions;
  const name = (id) => (id === A.sessionId ? "A" : id === B.sessionId ? "B" : id);
  const ss = (s, path, body) => hubJson(`/s/${s.sessionId}${path}`, "POST", body);
  const status = async (s) => hub(`/s/${s.sessionId}/api/status`);
  const promptSync = (s, message) => ss(s, "/api/prompt", { message, timeout: 180000 });
  const apiOrder = async () => (await listOrder()).map((x) => name(x.sessionId)).join(",");

  for (const s of sessions) {
    const before = (await status(s)).model;
    const m = await ss(s, "/api/model", { provider: MODEL_PROVIDER, id: MODEL_ID });
    const after = (await status(s)).model;
    info(`session ${s.label}: model ${before} -> ${after} (${m.ok ? "ok" : JSON.stringify(m)})`);
    if (!after?.includes(MODEL_ID)) throw new Error(`session ${s.label} did not switch to ${MODEL}`);
  }
  // Prove the model answers before building on it (a rejected id only shows as stopReason: error).
  for (const s of sessions) {
    const r = await promptSync(s, "Reply with exactly the single word: pong");
    const last = lastAssistant(s);
    if (!/pong/i.test(r.text ?? "") || last?.stopReason === "error") throw new Error(`model preflight failed on ${s.label}: text ${JSON.stringify(r.text)}, stopReason ${last?.stopReason}, ${last?.errorMessage ?? ""}`);
  }
  info("model preflight: both sessions answered pong");

  // ── Item 1: order by user input ──
  await promptSync(B, "Reply with exactly: b1");
  await promptSync(A, "Reply with exactly: a1");
  const order1 = await waitFor(async () => ((await apiOrder()) === "A,B" ? "A,B" : null), 10000);
  check("1", "prompt B then A -> /api/sessions is A,B", order1 === "A,B", `(${order1 ?? await apiOrder()})`);

  // ── Browser ──
  const chrome = spawn(CHROME, [`--remote-debugging-port=${cdpPort}`, "--headless=new", "--no-first-run", "--window-size=1400,900", `--user-data-dir=${join(iso, "chrome-profile")}`, "about:blank"], { detached: true, stdio: "ignore" });
  groups.set(chrome.pid, "chrome");
  const wsUrl = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((t) => t.type === "page")?.webSocketDebuggerUrl, 20000, 500);
  if (!wsUrl) throw new Error("Chrome DevTools page target not found");
  const page = await cdpConnect(wsUrl);
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.alert = () => {}; window.prompt = () => 'G'; window.confirm = () => true;" });
  await page.send("Page.navigate", { url: `http://127.0.0.1:${hubPort}/` });
  const sidebar = () => page.evalPage("return sidebar();");
  const shot = async (n) => { const r = await page.send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(shots, `${n}.png`), Buffer.from(r.result.data, "base64")); };
  const mouse = async (sel, button) => {
    const p = await page.evalPage(`return rect(${JSON.stringify(sel)});`);
    if (!p) return false;
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button, buttons: button === "right" ? 2 : 1, clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button, buttons: 0, clickCount: 1 });
    return true;
  };
  const clickRow = (s) => mouse(`#sessions-list .session-item[data-sid="${s.sessionId}"] .item-name`, "left");
  // Right-click the row, then left-click the menu item with this exact label.
  const menu = async (s, label) => {
    if (!(await mouse(`#sessions-list .session-item[data-sid="${s.sessionId}"] .item-name`, "right"))) return false;
    const found = await waitFor(() => page.evalPage(`const el = [...document.querySelectorAll(".ctx-menu .ctx-item")].find((e) => e.textContent === ${JSON.stringify(label)}); if (el) el.dataset.e2eTarget = "1"; return !!el;`), 3000);
    if (!found) { await page.evalPage(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); return true;`); return false; }
    return mouse(`.ctx-menu .ctx-item[data-e2e-target="1"]`, "left");
  };
  const fmt = (sb) => sb.parts.map((p) => `[${p.label}] ${p.rows.map((r) => r.replace(new RegExp(A.sessionId, "g"), "A").replace(new RegExp(B.sessionId, "g"), "B")).join(",")}`).join(" | ");
  const domOrder = (sb) => sb.order.map(name).join(",");

  if (!(await waitFor(async () => (await sidebar()).order.length === 2, 20000))) throw new Error("sidebar never listed both sessions");
  // View A, with B seen first, so a later "done" on B is its own.
  await clickRow(B);
  await waitFor(async () => !(await listOrder()).find((x) => x.sessionId === B.sessionId)?.unread && (await sidebar()).active === B.sessionId, 15000);
  await clickRow(A);
  const viewingA = await waitFor(async () => { const l = await listOrder(); return (await sidebar()).active === A.sessionId && !l.some((x) => x.unread) ? true : null; }, 15000);
  info(`viewing A, nothing unread: ${!!viewingA}; sidebar ${fmt(await sidebar())}`);
  await shot("1-order-AB");

  // ── Item 2: stability while B streams agent output ──
  const ac = new AbortController();
  streams.push(ac);
  const streamLog = join(iso, "stream-B.log");
  const bStream = fetch(`http://127.0.0.1:${hubPort}/s/${B.sessionId}/api/prompt`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: LONG_TASK, stream: true }), signal: ac.signal })
    .then(async (r) => { const dec = new TextDecoder(); let n = 0; for await (const chunk of r.body) { writeFileSync(streamLog, dec.decode(chunk), { flag: "a" }); n += chunk.length; } return n; })
    .catch((e) => ({ streamError: e.message }));
  const bBusy = await waitFor(async () => (await status(B)).busy, 30000);
  check("2", "B is busy with the multi-step task", !!bBusy);
  const bUp = await waitFor(async () => ((await apiOrder()) === "B,A" ? true : null), 10000);
  info(`B's new prompt is user input, so B moved up first (by design): ${bUp ? "B,A seen" : `not seen (${await apiOrder()})`}`);
  await promptSync(A, "Reply with exactly: a2");
  const aUser = readEntries(A.sessionFile).filter((e) => e.type === "message" && e.message?.role === "user").at(-1);
  const aUserAt = Date.parse(aUser?.timestamp);
  const stillBusyAfterA = (await status(B)).busy;
  info(`A's reply done; A's user entry at ${aUser?.timestamp}; B still busy: ${stillBusyAfterA}`);
  const settledAB = await waitFor(async () => (await apiOrder()) === "A,B" && domOrder(await sidebar()) === "A,B", 8000);
  check("2", "A's prompt while B busy -> A,B (api and sidebar)", !!settledAB, `(api ${await apiOrder()}, dom ${domOrder(await sidebar())})`);
  const windowStart = Date.now();
  const samples = [];
  const bAgentCount = () => readEntries(B.sessionFile).filter((e) => e.type === "message" && ["assistant", "toolResult"].includes(e.message?.role)).length;
  const deadline = Date.now() + 180000;
  for (;;) {
    const sb = await sidebar();
    const bRow = sb.rows.find((r) => r.sid === B.sessionId);
    const st = await status(B);
    const listed = await listOrder();
    samples.push({ t: Date.now() - windowStart, api: listed.map((x) => name(x.sessionId)).join(","), dom: domOrder(sb), bBusy: st.busy, bUnreadApi: !!listed.find((x) => x.sessionId === B.sessionId)?.unread, bUnreadDom: !!bRow?.unread, bMeta: bRow?.meta, bAgentEntries: bAgentCount() });
    if (!st.busy && bRow?.unread && bRow.meta.includes("done")) break;
    if (Date.now() > deadline) break;
    await sleep(400);
  }
  writeFileSync(join(evidence, "item2-samples.json"), JSON.stringify(samples, null, 2));
  await shot("2-after-B-done");
  const agentInWindow = readEntries(B.sessionFile).filter((e) => e.type === "message" && ["assistant", "toolResult"].includes(e.message?.role) && Date.parse(e.timestamp) > aUserAt);
  const toolResultsInWindow = agentInWindow.filter((e) => e.message.role === "toolResult").length;
  const bUserAfterA = readEntries(B.sessionFile).filter((e) => e.type === "message" && e.message?.role === "user" && Date.parse(e.timestamp) > aUserAt).length;
  const last = samples.at(-1);
  const growth = new Set(samples.filter((s) => s.bBusy).map((s) => s.bAgentEntries)).size;
  info(`stability window: ${samples.length} samples over ${last?.t}ms; B agent entries after A's input: ${agentInWindow.length} (${toolResultsInWindow} toolResult); distinct B entry counts while busy: ${growth}`);
  check("2", "B kept producing agent output after A's input (window is meaningful)", toolResultsInWindow >= 1 && growth >= 2 && bUserAfterA === 0, `(${agentInWindow.length} agent entries, ${toolResultsInWindow} toolResult, ${growth} distinct counts while busy, ${bUserAfterA} B user entries)`);
  check("2", "every /api/sessions sample stays A,B", samples.length > 0 && samples.every((s) => s.api === "A,B"), `(${[...new Set(samples.map((s) => s.api))].join(" / ")})`);
  check("2", "every sidebar sample stays A,B", samples.length > 0 && samples.every((s) => s.dom === "A,B"), `(${[...new Set(samples.map((s) => s.dom))].join(" / ")})`);
  check("2", "B finished and shows done/unread without moving", !!last && !last.bBusy && last.bUnreadApi && last.bUnreadDom && /done/.test(last.bMeta) && last.api === "A,B" && last.dom === "A,B", `(${JSON.stringify(last)})`);
  const streamResult = await Promise.race([bStream, sleep(10000).then(() => ({ stillOpen: true }))]);
  info(`B stream: ${JSON.stringify(streamResult)}; reply ${JSON.stringify(lastAssistant(B)?.content?.filter?.((c) => c.type === "text").map((c) => c.text).join("").slice(0, 80))}`);

  // ── Item 3: a new user prompt to B moves it up ──
  await promptSync(B, "Reply with exactly: b3");
  const order3 = await waitFor(async () => ((await apiOrder()) === "B,A" && domOrder(await sidebar()) === "B,A" ? true : null), 10000);
  check("3", "new user prompt to B -> B,A (api and sidebar)", !!order3, `(api ${await apiOrder()}, dom ${domOrder(await sidebar())})`);
  await shot("3-order-BA");

  // ── Item 4: Pin through the real UI ──
  const hubState = () => hub("/api/hub-state");
  const membersOf = (hs, gid) => hs.items.find((i) => i.type === "group" && i.id === gid)?.members ?? null;
  await menu(B, "New group…");
  const grouped = await waitFor(async () => (await hubState()).items.find((i) => i.type === "group" && i.members.includes(B.sessionId)), 8000);
  const gid = grouped?.id;
  const beforePin = await waitFor(async () => { const sb = await sidebar(); return sb.parts.some((p) => p.rows.includes(`g:${gid}[${B.sessionId}]`)) ? sb : null; }, 8000);
  check("4", "setup: B in group G through the menu", !!gid && !!beforePin, `(${beforePin ? fmt(beforePin) : "no group row"})`);
  const beforePinFmt = beforePin ? fmt(beforePin) : null;

  const pinB = await menu(B, "Pin");
  const hsPinned = await waitFor(async () => { const hs = await hubState(); return JSON.stringify(hs.pinned) === JSON.stringify([B.sessionId]) ? hs : null; }, 8000);
  const sbPinned = await waitFor(async () => { const sb = await sidebar(); return sb.parts[0]?.label === "Pinned" ? sb : null; }, 8000);
  await shot("4-pinned-B");
  check("4", "Pin via context menu: Pinned section first, holding B, above the age sections", pinB && !!sbPinned && JSON.stringify(sbPinned.parts[0].rows) === JSON.stringify([B.sessionId]) && sbPinned.parts.slice(1).length > 0 && sbPinned.parts.slice(1).every((p) => p.label !== "Pinned" && !p.rows.includes(B.sessionId)), `(${sbPinned ? fmt(sbPinned) : "no Pinned section"})`);
  check("4", "GET /api/hub-state has pinned:[B], group G still lists B", !!hsPinned && JSON.stringify(membersOf(hsPinned, gid)) === JSON.stringify([B.sessionId]), `(${JSON.stringify(hsPinned ? { pinned: hsPinned.pinned.map(name), G: membersOf(hsPinned, gid)?.map(name) } : null)})`);

  const oldPut = await hubJson("/api/hub-state", "PUT", { items: hsPinned?.items ?? [] });
  const afterOld = await hubState();
  check("4", "old-client PUT {items} (no pinned) keeps pinned", JSON.stringify(oldPut.pinned) === JSON.stringify([B.sessionId]) && JSON.stringify(afterOld.pinned) === JSON.stringify([B.sessionId]), `(PUT -> ${JSON.stringify(oldPut.pinned?.map(name))}, GET -> ${JSON.stringify(afterOld.pinned?.map(name))})`);

  const clearPut = await hubJson("/api/hub-state", "PUT", { items: afterOld.items, pinned: [] });
  const afterClear = await hubState();
  const sbCleared = await waitFor(async () => { const sb = await sidebar(); return sb.parts.every((p) => p.label !== "Pinned") ? sb : null; }, 8000);
  check("4", "PUT pinned:[] clears it (server and, after a poll, the sidebar)", JSON.stringify(clearPut.pinned) === "[]" && JSON.stringify(afterClear.pinned) === "[]" && !!sbCleared && fmt(sbCleared) === beforePinFmt, `(${sbCleared ? fmt(sbCleared) : "Pinned still shown"})`);

  const repin = await menu(B, "Pin");
  const sbRepinned = await waitFor(async () => { const sb = await sidebar(); return sb.parts[0]?.label === "Pinned" ? sb : null; }, 8000);
  const unpin = await menu(B, "Unpin");
  const hsUnpinned = await waitFor(async () => { const hs = await hubState(); return JSON.stringify(hs.pinned) === "[]" ? hs : null; }, 8000);
  const sbUnpinned = await waitFor(async () => { const sb = await sidebar(); return sb.parts.every((p) => p.label !== "Pinned") ? sb : null; }, 8000);
  await shot("4-unpinned");
  check("4", "re-pin then Unpin via menu: row back in its place and its group", repin && !!sbRepinned && unpin && !!hsUnpinned && !!sbUnpinned && fmt(sbUnpinned) === beforePinFmt && JSON.stringify(membersOf(hsUnpinned, gid)) === JSON.stringify([B.sessionId]), `(before ${beforePinFmt}, after ${sbUnpinned ? fmt(sbUnpinned) : "Pinned still shown"}, G ${JSON.stringify(membersOf(hsUnpinned ?? { items: [] }, gid)?.map(name))})`);

  // ── Item 5: pinned order is pin order ──
  const activity = await apiOrder();
  const pA = await menu(A, "Pin");
  await waitFor(async () => JSON.stringify((await hubState()).pinned) === JSON.stringify([A.sessionId]), 8000);
  const pB = await menu(B, "Pin");
  const hsTwo = await waitFor(async () => { const hs = await hubState(); return hs.pinned?.length === 2 ? hs : null; }, 8000);
  const sbTwo = await waitFor(async () => { const sb = await sidebar(); return sb.parts[0]?.label === "Pinned" && sb.parts[0].rows.length === 2 ? sb : null; }, 8000);
  await shot("5-two-pins");
  check("5", "pin A then B (activity order is B,A): Pinned shows A,B, pinned:[A,B]", activity === "B,A" && pA && pB && !!sbTwo && JSON.stringify(sbTwo.parts[0].rows) === JSON.stringify([A.sessionId, B.sessionId]) && JSON.stringify(hsTwo?.pinned) === JSON.stringify([A.sessionId, B.sessionId]), `(activity ${activity}, sidebar ${sbTwo ? fmt(sbTwo) : "?"}, pinned ${JSON.stringify(hsTwo?.pinned?.map(name))})`);
  writeFileSync(join(evidence, "hub-state.final.json"), JSON.stringify(await hubState(), null, 2));
  page.close();
}

// ── Cleanup ──
async function stopSessions() {
  for (const ac of streams) ac.abort();
  for (const s of sessions) {
    let r = null;
    try { r = await hubJson(`/s/${s.sessionId}/api/kill-session`, "POST", { pid: s.pid }); } catch (e) { r = { error: e.message }; }
    const gone = await waitFor(() => !groupAlive(s.pid), 10000);
    info(`kill-session ${s.label} (pid ${s.pid}): ${JSON.stringify(r)}, group gone: ${!!gone}`);
  }
}

// Sync so it also runs from signal handlers.
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const ac of streams) { try { ac.abort(); } catch {} }
  for (const [g] of groups) if (groupAlive(g)) { try { process.kill(-g, "SIGTERM"); } catch {} }
  for (let i = 0; i < 20 && [...groups.keys()].some(groupAlive); i++) sleepSync(250);
  for (const [g] of groups) if (groupAlive(g)) { try { process.kill(-g, "SIGKILL"); } catch {} }
  sleepSync(300);
  const report = [];
  for (const [g, label] of groups) report.push(`${label} pgid ${g}: ${groupAlive(g) ? "STILL ALIVE" : "gone"}${groupMembers(g) ? `, members ${groupMembers(g)}` : ", no members"}`);
  console.log(`cleanup: process groups:\n  ${report.join("\n  ")}`);
  if (iso) {
    for (const s of sessions) for (const f of [`${s.sessionId}.json`, `${s.sessionId}.json.recovering`]) { try { rmSync(join(iso, f)); console.log(`cleanup: removed discovery ${f}`); } catch {} }
    const leftDisc = sessions.flatMap((s) => [`${s.sessionId}.json`, `${s.sessionId}.json.recovering`]).filter((f) => existsSync(join(iso, f)));
    console.log(`cleanup: discovery files of recorded ids left: ${leftDisc.length ? leftDisc.join(",") : "none"}`);
    const others = readdirSync(iso).filter((f) => f.endsWith(".json") && !f.startsWith("hub-state") && !f.startsWith("settings"));
    if (others.length) console.log(`cleanup: OTHER discovery-like files in $ISO (not deleted): ${others.join(",")}`);
  }
  const deleted = [];
  for (const s of sessions) {
    for (const f of sessionFilesOf(s)) {
      try { copyFileSync(f, join(iso, "evidence", `${s.label}-${basename(f)}`)); } catch {}
      try { rmSync(f); deleted.push(f); } catch {}
      try { if (readdirSync(dirname(f)).length === 0) { rmdirSync(dirname(f)); deleted.push(`${dirname(f)}/ (empty project dir)`); } } catch {}
    }
  }
  console.log(`cleanup: deleted session files of recorded ids (${sessions.map((s) => `${s.label}=${s.sessionId}`).join(", ")}):${deleted.map((f) => `\n  ${f}`).join("") || " none"}`);
  const leftFiles = sessions.flatMap(sessionFilesOf);
  if (leftFiles.length) console.log(`cleanup: COULD NOT DELETE ${leftFiles.join(", ")}`);
  if (hubPort) console.log(`cleanup: hub port ${hubPort} listening: ${listening(hubPort) ? "YES" : "no"}`);
  for (const s of sessions) console.log(`cleanup: session ${s.label} port ${s.port} listening: ${listening(s.port) ? "YES" : "no"}`);
  // pi's setModel writes the global default; put back only the keys it owns.
  const now = readSettingsKeys();
  if (settingsBefore && now && JSON.stringify(now) !== JSON.stringify(settingsBefore)) {
    try {
      const full = JSON.parse(readFileSync(SETTINGS, "utf8"));
      for (const k of SETTINGS_KEYS) { if (settingsBefore[k] === undefined) delete full[k]; else full[k] = settingsBefore[k]; }
      const tmp = `${SETTINGS}.e2e-pin.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(full, null, 2)}\n`);
      renameSync(tmp, SETTINGS);
      console.log(`cleanup: settings.json default model changed (${JSON.stringify(now)}), restored to ${JSON.stringify(readSettingsKeys())}`);
    } catch (e) { console.log(`cleanup: COULD NOT RESTORE settings.json (${e.message}); before: ${JSON.stringify(settingsBefore)}`); }
  } else console.log(`cleanup: settings.json default model unchanged ${JSON.stringify(now)}`);
  if (iso) console.log(`evidence kept in ${iso}`);
}

function finish() {
  cleanup();
  const order = ["1", "2", "3", "4", "5"];
  for (const it of order) console.log(`ITEM ${it}: ${items[it]?.length ? (items[it].every(Boolean) ? "PASS" : "FAIL") : "NOT RUN"}`);
  const green = !setupError && order.every((it) => items[it]?.length && items[it].every(Boolean));
  console.log(`VERDICT: ${setupError ? "SETUP ERROR" : green ? "GREEN" : "RED"}`);
  process.exit(setupError ? 2 : green ? 0 : 1);
}

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { console.log(`interrupted by ${sig}`); finish(); });
for (const ev of ["unhandledRejection", "uncaughtException"]) process.on(ev, (e) => { console.log(`FAIL harness ${ev}: ${e?.message ?? e}`); finish(); });
main()
  .catch((e) => { console.log(`FAIL harness error: ${e.message}`); })
  .then(() => (hubPort && sessions.length ? stopSessions() : null))
  .catch(() => {})
  .finally(finish);
