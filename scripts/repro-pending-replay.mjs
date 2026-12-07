#!/usr/bin/env node
/**
 * Repro: does a pending follow-up chip vanish after switching away and back,
 * while the message is still queued in pi?
 *
 * Hypothesis: re-attach replays the turn buffer, including a user_message echo
 * for an already-injected steer; makeStreamHandler drains one pending chip per
 * echo (pendingDrainIndex falls back to the oldest entry), so the replayed old
 * echo eats the unrelated follow-up chip.
 *
 * Scenario on session A (hub UI): slow tool; steer S1 (asks for another slow
 * tool) + follow-up F1 sent during the first tool. S1 is injected and its chip
 * drains live; the second tool keeps the turn busy with only F1 pending. Switch
 * to B and back to A. Verdict: chip count after returning vs F1 not yet in
 * history (still queued). PASS = chip still shown; FAIL = chip lost while F1 queued.
 *
 * Isolated bridge dir, loopback-only bridges on a spare port range; never touches real sessions.
 * Usage: node scripts/repro-pending-replay.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CDP_PORT = 9226;
const HUB_PORT = 8799;
const REPO = process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
let iso, build, work, failed = false;

const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); if (!ok) failed = true; };

function cleanup() {
  // Each pi shell leads its own group (detached): kill the group so the pipeline's
  // `tail -f /dev/null` goes with it. Non-leaders (hub, Chrome) just get ESRCH.
  for (const p of procs) { try { process.kill(-p.pid, "SIGKILL"); } catch {} }
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  try {
    for (const f of readdirSync(iso).filter((f) => f.endsWith(".json"))) {
      try {
        const d = JSON.parse(readFileSync(join(iso, f), "utf8"));
        for (const pid of [d.pid, d.piPid]) { if (pid) process.kill(pid, "SIGKILL"); }
      } catch {}
    }
  } catch {}
  for (const d of [iso, build, work]) { try { if (d) rmSync(d, { recursive: true, force: true }); } catch {} }
  try {
    for (const d of readdirSync(join(process.env.HOME, ".pi/agent/sessions"))) {
      if (d.includes("e2e-pending-replay-work")) rmSync(join(process.env.HOME, ".pi/agent/sessions", d), { recursive: true, force: true });
    }
  } catch {}
}

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws open failed")); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  const evalPage = async (body) => {
    const r = await send("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  return { send, evalPage };
}

async function openPage(match) {
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try {
      const t = (await (await fetch(`http://localhost:${CDP_PORT}/json`)).json()).find((x) => x.type === "page" && x.url.includes(match));
      if (t?.webSocketDebuggerUrl) {
        const page = await cdpConnect(t.webSocketDebuggerUrl);
        await page.send("Runtime.enable");
        await page.send("Page.enable");
        return page;
      }
    } catch {}
  }
  throw new Error(`page target not found: ${match}`);
}

// mods: { altKey, metaKey, ctrlKey } — a real keydown through createInput's handler.
const typeAndEnter = (text, mods = {}) => `
  const ta = document.getElementById("message-input");
  ta.value = ${JSON.stringify(text)};
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...${JSON.stringify(mods)} }));
  return true;
`;
const clickSession = (port) => `
  for (const el of document.querySelectorAll(".session-item")) {
    if ((el.querySelector(".item-meta")?.textContent || "").startsWith(":${port}")) { el.click(); return true; }
  }
  return false;
`;

const busy = async (port) => !!(await (await fetch(`http://localhost:${port}/api/status`)).json()).busy;
const history = async (port) => (await (await fetch(`http://localhost:${port}/api/history`)).json()).history || [];
const waitIdle = async (port) => { for (let i = 0; i < 360; i++) { await sleep(500); if (!(await busy(port))) return true; } return false; };
const waitBusy = async (port) => { for (let i = 0; i < 60; i++) { await sleep(500); if (await busy(port)) return true; } return false; };
const userIdx = (h, marker) => h.findIndex((m) => m.role === "user" && (m.text || "").includes(marker));

const OPEN2 = "Use the bash tool to run exactly `sleep 15 && echo slept`. After it returns, reply with the single word FIRSTDONE.";
const S1 = "STEER-S1: after that, use the bash tool to run exactly `sleep 25 && echo slept2`, then reply STEERED.";
const F1 = "FOLLOW-F1: now reply with the single word FOLLOWED.";
const chips = `return [...document.querySelectorAll("#queue-chips .queue-chip")].map((c) => (c.querySelector(".queue-chip-kind")?.textContent || "steer") + ":" + (c.querySelector(".queue-chip-text")?.textContent || ""));`;

async function main() {
  iso = mkdtempSync(join(tmpdir(), "e2e-pending-replay-iso-"));
  build = mkdtempSync(join(tmpdir(), "e2e-pending-replay-build-"));
  work = mkdtempSync(join(tmpdir(), "e2e-pending-replay-work-"));
  console.log("iso:", iso);

  spawnSync("node", ["scripts/build-dist.mjs", "0.0.0", build], { cwd: REPO, stdio: "ignore" });
  spawnSync("npm", ["install", "--omit=dev"], { cwd: build, stdio: "ignore" });

  const benv = { ...process.env, PI_BRIDGE_DIR: iso, PI_HTTP_HOST: "127.0.0.1", PI_HTTP_PORT: "18331" };
  const spawnPi = (name) => procs.push(spawn("sh", ["-c",
    `tail -f /dev/null | pi --no-extensions -e '${build}/index.ts' --mode rpc -n '${name}' >> '${iso}/bridge.log' 2>&1`],
    { cwd: work, env: benv, detached: true, stdio: "ignore" }));
  spawnPi("replay-A");
  await sleep(1200);
  spawnPi("replay-B");
  let sessions = [];
  for (let i = 0; i < 40 && sessions.length < 2; i++) {
    await sleep(500);
    sessions = readdirSync(iso).filter((f) => f.endsWith(".json") && !f.startsWith("hub"))
      .map((f) => { try { return JSON.parse(readFileSync(join(iso, f), "utf8")); } catch { return null; } }).filter(Boolean);
  }
  const A = sessions.find((s) => s.sessionName === "replay-A");
  const B = sessions.find((s) => s.sessionName === "replay-B");
  if (!A || !B) throw new Error("sessions A/B not found by name");

  procs.push(spawn("node", ["packages/hub/src/server.js"], { cwd: REPO, env: { ...benv, PI_HUB_PORT: String(HUB_PORT), PI_HUB_HOST: "127.0.0.1" }, stdio: "ignore" }));
  await sleep(1500);
  procs.push(spawn(CHROME, [`--remote-debugging-port=${CDP_PORT}`, "--headless=new", "--no-first-run", `--user-data-dir=${join(build, "chrome-profile")}`, `http://localhost:${HUB_PORT}/`], { stdio: "ignore" }));

  const hub = await openPage(`localhost:${HUB_PORT}`);
  await sleep(2000);
  await hub.evalPage("window.alert = () => {};");
  check("hub: switched to A", await hub.evalPage(clickSession(A.port)));
  await sleep(1500);
  await hub.evalPage(typeAndEnter(OPEN2));
  check("A: turn started", await waitBusy(A.port));
  await sleep(5000);

  await hub.evalPage(typeAndEnter(S1));
  await hub.evalPage(typeAndEnter(F1, { altKey: true }));
  await sleep(500);
  console.log("chips after send:", JSON.stringify(await hub.evalPage(chips)));

  // Wait until the steer chip drains (S1 injected, echoed live) while F1 is still pending.
  let only = false;
  for (let i = 0; i < 90 && !only; i++) {
    await sleep(500);
    const c = await hub.evalPage(chips);
    only = c.length === 1 && c[0].startsWith("follow-up:");
  }
  check("precondition: steer chip drained, follow-up chip remains, A busy", only && (await busy(A.port)));
  let h = await history(A.port);
  check("precondition: S1 in history, F1 not yet injected", userIdx(h, "STEER-S1") > 0 && userIdx(h, "FOLLOW-F1") < 0);

  // Switch away and back while F1 is still queued.
  await hub.evalPage(clickSession(B.port));
  await sleep(1500);
  await hub.evalPage(clickSession(A.port));
  await sleep(2500);
  const after = await hub.evalPage(chips);
  console.log("chips after switch away/back:", JSON.stringify(after));
  h = await history(A.port);
  const stillQueued = (await busy(A.port)) && userIdx(h, "FOLLOW-F1") < 0;
  check("F1 still queued (A busy, F1 not in history) at check time", stillQueued);
  check("follow-up chip still shown after switching back", after.length === 1 && after[0].startsWith("follow-up:"), JSON.stringify(after));

  check("A: turn finished", await waitIdle(A.port));
  h = await history(A.port);
  check("A: F1 was eventually delivered (message not lost)", userIdx(h, "FOLLOW-F1") > 0);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { cleanup(); process.exit(130); });
main().catch((e) => { console.error("FAIL harness error:", e.message); failed = true; }).finally(() => { cleanup(); process.exit(failed ? 1 : 0); });
