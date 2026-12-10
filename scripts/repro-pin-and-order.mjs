#!/usr/bin/env node
/**
 * Repro + regression for the sidebar's ordering key and Pin. No real pi needed:
 * fake discovery files (live pid = a throwaway `sleep`) pointing at JSONL files
 * we control, an isolated hub on :8796 against its own PI_BRIDGE_DIR, headless
 * Chrome over raw CDP. Never touches the user's sessions or live hub.
 *   S1  an assistant entry streamed into a session does not reorder the list
 *   S2  a user entry does move it up (the key is user input)
 *   S3  Pin (right-click menu) moves the row into a "Pinned" section, and the
 *       group still lists it as a member
 *   S4  pinned rows are ordered by pin time
 *   S5  dragstart/dragover/dragend dispatched on a pinned row keeps its group
 *   S6  a PUT without `pinned` (old client) keeps the pins
 *   S7  Unpin returns the row to its group
 * Red before the change (S1 reorders, no Pin item), green after.
 *
 * Usage: node scripts/repro-pin-and-order.mjs
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CDP_PORT = 9228;
const HUB_PORT = 8796;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
const entry = (role, sec) => JSON.stringify({ type: "message", timestamp: new Date(sec * 1000).toISOString(), message: { role } });
let iso;
// Wait for each killed process to exit before removing $iso: Chrome keeps writing its profile until then.
const cleanup = async () => {
  await Promise.all(procs.map((p) => new Promise((res) => { if (p.exitCode !== null || p.signalCode !== null) return res(); p.once("exit", res); try { p.kill("SIGKILL"); } catch { res(); } })));
  await sleep(300);
  try { if (iso) rmSync(iso, { recursive: true, force: true }); } catch {}
};
process.on("SIGINT", () => { cleanup().then(() => process.exit(1)); });

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws open failed")); });
  let id = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  return { send: (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); }) };
}
async function page(cdp, body) {
  const r = await cdp.send("Runtime.evaluate", { expression: `(async () => { ${HELPERS} ${body} })()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
}

// Sidebar as a string: "[Pinned] B,C | [Last 2 days] A,g:g1[BA]".
const HELPERS = `
  window.alert = () => {};
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const list = document.getElementById("sessions-list");
  const ids = (root) => [...root.querySelectorAll(":scope > .session-item")].map(e => e.dataset.sid);
  const top = () => {
    const parts = []; let cur = null;
    for (const c of list.children) {
      if (c.classList.contains("sidebar-divider")) { cur = { label: c.textContent, rows: [] }; parts.push(cur); continue; }
      const r = c.classList.contains("group") ? "g:" + c.dataset.gid + "[" + ids(c.querySelector(".group-body")).join("") + "]" : c.dataset.sid;
      if (cur) cur.rows.push(r); else parts.push({ label: "", rows: [r] });
    }
    return parts.map(p => "[" + p.label + "] " + p.rows.join(",")).join(" | ");
  };
  const row = (sid) => list.querySelector('.session-item[data-sid="' + sid + '"]');
  const menuClick = async (sid, label) => {
    row(sid).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await sleep(50);
    const item = [...document.querySelectorAll(".ctx-menu .ctx-item")].find(i => i.textContent === label);
    if (!item) { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); return false; }
    item.click();
    await sleep(800);
    return true;
  };
  const hubState = async () => (await fetch("/api/hub-state")).json();
  const members = (hs, gid) => hs.items.find(i => i.id === gid)?.members ?? null;
`;

async function main() {
  iso = mkdtempSync(join(tmpdir(), "repro-pin-"));
  const now = Date.now() / 1000;
  const files = {};
  const spec = [["A", 17401, 300], ["B", 17402, 200], ["C", 17403, 100]]; // [name, port, age of last user entry in s]
  for (const [name, port, age] of spec) {
    const sleeper = spawn("sleep", ["600"], { stdio: "ignore" }); procs.push(sleeper);
    const f = join(iso, `${name}.jsonl`); files[name] = f;
    writeFileSync(f, `${entry("user", now - age)}\n${entry("assistant", now - age + 1)}\n`);
    writeFileSync(join(iso, `${name}.json`), JSON.stringify({ port, sessionId: name, sessionName: `sess-${name}`, cwd: "/tmp", pid: sleeper.pid, piPid: sleeper.pid, startedAt: 1, sessionFile: f }));
  }
  // A and B in group g1; expected: C(100s), g1[B(200s) A(300s)]
  writeFileSync(join(iso, "hub-state.json"), JSON.stringify({ items: [{ type: "group", id: "g1", name: "G", collapsed: false, members: ["A", "B"] }] }));
  procs.push(spawn("node", ["packages/hub/src/server.js"], { env: { ...process.env, PI_HUB_PORT: String(HUB_PORT), PI_HUB_HOST: "127.0.0.1", PI_BRIDGE_DIR: iso }, stdio: "ignore" }));
  await sleep(1500);
  procs.push(spawn(CHROME, [`--remote-debugging-port=${CDP_PORT}`, "--headless=new", "--no-first-run", `--user-data-dir=${join(iso, "chrome")}`, `http://127.0.0.1:${HUB_PORT}/`], { stdio: "ignore" }));
  let wsUrl;
  for (let i = 0; i < 30 && !wsUrl; i++) { await sleep(500); try { const t = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json(); wsUrl = t.find((x) => x.type === "page" && x.url.includes(`:${HUB_PORT}`))?.webSocketDebuggerUrl; } catch {} }
  if (!wsUrl) throw new Error("chrome page target not found");
  const cdp = await cdpConnect(wsUrl);
  await cdp.send("Runtime.enable");
  await sleep(2500);

  const r = {};
  r.initial = await page(cdp, "return top();");

  // S1: the agent streams an assistant entry into A
  appendFileSync(files.A, `${entry("assistant", Date.now() / 1000)}\n`);
  await sleep(3500); // page polls every 3s
  r.afterAssistant = await page(cdp, "return top();");

  // S2: the user sends into A
  appendFileSync(files.A, `${entry("user", Date.now() / 1000)}\n`);
  await sleep(3500);
  r.afterUser = await page(cdp, "return top();");

  Object.assign(r, await page(cdp, `
    const out = {};
    out.pinFound = await menuClick("B", "Pin");
    out.afterPinB = top();
    out.hsAfterPinB = await hubState();
    await menuClick("C", "Pin");
    out.afterPinC = top();
    out.hsAfterPinC = await hubState();
    const el = row("B");
    out.pinnedDraggable = el ? el.draggable : null;
    if (el) {
      el.dispatchEvent(new DragEvent("dragstart", { bubbles: true }));
      list.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true }));
      el.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
      await sleep(800);
    }
    out.afterDrag = top();
    out.hsAfterDrag = await hubState();
    await fetch("/api/hub-state", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: out.hsAfterDrag.items }) });
    out.hsAfterOldPut = await hubState();
    out.unpinFound = await menuClick("B", "Unpin");
    out.afterUnpinB = top();
    return out;
  `));

  // S8: a fresh load with no remembered session auto-selects the live pin (C),
  // not the first layout item (g1's A).
  await page(cdp, `localStorage.removeItem("pi-hub-active-session"); setTimeout(() => location.reload(), 0); return true;`);
  await sleep(3000);
  r.autoSelected = await page(cdp, `return document.querySelector(".session-item.current")?.dataset.sid ?? null;`);

  const pinned = (hs) => JSON.stringify(hs?.pinned ?? null);
  const g1 = (hs) => JSON.stringify(hs?.items?.find((i) => i.id === "g1")?.members ?? null);
  const checks = {
    "initial: C, g1[BA]": r.initial === "[Last 2 days] C,g:g1[BA]",
    "S1 assistant entry does not reorder": r.afterAssistant === r.initial,
    "S2 user entry moves A up": r.afterUser === "[Last 2 days] g:g1[AB],C",
    "S3 Pin moves B into Pinned, group keeps it": r.pinFound && r.afterPinB === "[Pinned] B | [Last 2 days] g:g1[A],C" && pinned(r.hsAfterPinB) === '["B"]' && g1(r.hsAfterPinB) === '["A","B"]',
    "S4 pinned rows in pin order": r.afterPinC?.startsWith("[Pinned] B,C |") && pinned(r.hsAfterPinC) === '["B","C"]',
    "S5 drag on pinned row keeps its group": r.pinnedDraggable === false && r.afterDrag === r.afterPinC && g1(r.hsAfterDrag) === '["A","B"]',
    "S6 PUT without pinned keeps pins": pinned(r.hsAfterOldPut) === '["B","C"]',
    "S7 Unpin returns B to its group": r.unpinFound && r.afterUnpinB === "[Pinned] C | [Last 2 days] g:g1[AB]",
    "S8 fresh load auto-selects the live pin": r.autoSelected === "C",
  };
  console.log(JSON.stringify({ result: r, checks }, null, 2));
  const ok = Object.values(checks).every(Boolean);
  console.log(ok ? "VERDICT: PASS" : "VERDICT: FAIL");
  return ok;
}
main().then(async (ok) => { await cleanup(); process.exit(ok ? 0 : 1); }).catch(async (e) => { console.error(e); await cleanup(); process.exit(2); });
