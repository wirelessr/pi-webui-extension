#!/usr/bin/env node
/**
 * Repro + regression: a page left open (hidden tab) misses a turn whose done
 * event was consumed by another viewer (the Telegram-style held /api/prompt
 * stream). Red before the fix (historyRev only bumps on scg:status), green
 * after (finalizeTurn bumps historyRev, so the idle 5s poll reloads history).
 *
 * Builds the extension flat twice (git HEAD and the working tree), then per
 * build runs throwaway pi sessions under an isolated PI_BRIDGE_DIR with a
 * local OpenAI-compatible stub model:
 *   A  8729-equivalent (bridge UI): page open in a background tab, external
 *      held POST /api/prompt (Telegram-like viewer) runs a turn, tab returns:
 *      the reply must appear within 10s without reload.
 *   B  8730-equivalent (hub page): same with the hub page active on the session.
 *   C  pendingDone regression: idle /api/steer (no viewer) while the page is
 *      hidden, then return: the reply must appear (attach consumes buffered done).
 * Also checks the busy pill is idle, no duplicate reply bubbles, default model
 * unchanged, and that no live session/port is touched. Self-cleaning.
 *
 * Usage: node scripts/repro-stale-chat.mjs   (ONLY=base|cand runs one build)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HOST = "127.0.0.1";
const HUB_PORT = 8799;
const BRIDGE_BASE_PORT = 18520;
const MODEL_PORT = 18391;
const CDP_PORT = 9228;
const REPO = process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const groups = [];
const procs = [];
const dirs = [];
const sessionFiles = [];
const recordedIds = [];
const projectDirs = [];
let chrome = null;
let failed = false;
const checks = {};
const check = (label, name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label} ${name} ${detail}`);
  checks[`${label} ${name}`] = ok;
};

// ── Stub model (OpenAI completions, SSE) ──
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x.text || "").join("") : "");
const modelServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => { raw += d; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    let lastUser = -1;
    msgs.forEach((m, i) => { if (m.role === "user") lastUser = i; });
    const reply = `ACK ${textOf(msgs[lastUser]?.content).trim()}`;
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(chunk({ role: "assistant", content: reply }));
    res.write(chunk({}, "stop"));
    res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});

const FAKE_EXT = `export default function (pi) {
  pi.registerProvider("e2efake", {
    baseUrl: "http://${HOST}:${MODEL_PORT}/v1",
    apiKey: "stub",
    api: "openai-completions",
    models: [{ type: "chat", id: "fake", name: "Fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
  });
}
`;

function assertPortsFree() {
  for (const port of [HUB_PORT, BRIDGE_BASE_PORT, MODEL_PORT, CDP_PORT]) {
    const r = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
    if ((r.stdout || "").trim()) throw new Error(`port ${port} already in use (${r.stdout.trim().split("\n")[0]}); refusing to run`);
  }
}

// ── CDP ──
async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws open failed")); });
  let id = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  return { send: (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); }) };
}
async function newTab(url) {
  const t = await (await fetch(`http://${HOST}:${CDP_PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const cdp = await cdpConnect(t.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  return {
    cdp,
    targetId: t.id,
    eval: async (body) => {
      const r = await cdp.send("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
      return r.result?.result?.value;
    },
  };
}
async function closeTab(tab) {
  try { await fetch(`http://${HOST}:${CDP_PORT}/json/close/${tab.targetId}`); } catch {}
}
const text = (tab) => tab.eval(`return document.body.innerText;`);
async function waitForText(tab, needle, ms) {
  for (let i = 0; i < ms / 250; i++) {
    const t = await text(tab).catch(() => "");
    if (t.includes(needle)) return true;
    await sleep(250);
  }
  return false;
}

// ── Harness ──
function minimalEnv(extra) {
  return { HOME: process.env.HOME, USER: process.env.USER, PATH: process.env.PATH, LANG: process.env.LANG || "en_US.UTF-8", PI_AUTO_NAME: "0", PI_HTTP_HOST: HOST, PI_HTTP_PORT: String(BRIDGE_BASE_PORT), ...extra };
}
function buildExtension(srcRoot, label) {
  const out = mkdtempSync(join(tmpdir(), `repro-stale-build-${label}-`));
  dirs.push(out);
  const b = spawnSync("node", ["scripts/build-dist.mjs", "0.0.0", out], { cwd: srcRoot, stdio: "ignore" });
  const n = spawnSync("npm", ["install", "--omit=dev"], { cwd: out, stdio: "ignore" });
  if (b.status !== 0 || n.status !== 0) throw new Error(`build failed for ${label}`);
  return out;
}
function baselineSource() {
  const base = mkdtempSync(join(tmpdir(), "repro-stale-head-"));
  dirs.push(base);
  spawnSync("sh", ["-c", `git archive HEAD | tar -x -C '${base}'`], { cwd: REPO });
  mkdirSync(join(base, "node_modules", "@wirelessr"), { recursive: true });
  for (const e of readdirSync(join(REPO, "node_modules"))) {
    if (e === "@wirelessr") continue;
    symlinkSync(join(REPO, "node_modules", e), join(base, "node_modules", e));
  }
  symlinkSync(join(base, "packages", "components"), join(base, "node_modules", "@wirelessr", "pi-webui-components"));
  return base;
}
async function startSession(buildDir) {
  const iso = mkdtempSync(join(tmpdir(), "repro-stale-iso-"));
  const work = mkdtempSync(join(tmpdir(), "repro-stale-work-"));
  dirs.push(iso, work);
  const zdot = join(iso, "zdot");
  mkdirSync(zdot, { recursive: true });
  writeFileSync(join(zdot, ".zshenv"), "");
  projectDirs.push(join(homedir(), ".pi", "agent", "sessions", `--${realpathSync(work).slice(1).replace(/\//g, "-")}--`));
  const fake = join(iso, "fake.ts");
  writeFileSync(fake, FAKE_EXT);
  const piCmd = `tail -f /dev/null | pi --no-extensions -e '${buildDir}/index.ts' -e '${fake}' --model e2efake/fake --mode rpc 2>&1 1>/dev/null >> '${iso}/bridge.log'`;
  const sh = spawn("zsh", ["-c", piCmd], { cwd: work, env: minimalEnv({ PI_BRIDGE_DIR: iso, ZDOTDIR: zdot }), stdio: "ignore", detached: true });
  groups.push(sh.pid);
  let disc;
  for (let i = 0; i < 80 && !disc; i++) {
    await sleep(500);
    const f = readdirSync(iso).filter((x) => x.endsWith(".json") && !x.startsWith("hub"));
    if (f.length) disc = JSON.parse(readFileSync(join(iso, f[0]), "utf8"));
  }
  if (!disc) throw new Error(`session never came up; log: ${existsSync(`${iso}/bridge.log`) ? readFileSync(`${iso}/bridge.log`, "utf8").slice(-800) : "(none)"}`);
  // Record the session file path immediately (the file appears on the first
  // message, but the path is already known), so cleanup finds it on an early
  // throw/signal.
  try {
    const st = await (await fetch(`http://${HOST}:${disc.port}/api/status`)).json();
    if (st.sessionFile && !sessionFiles.includes(st.sessionFile)) sessionFiles.push(st.sessionFile);
  } catch {}
  recordedIds.push(disc.sessionId);
  const hub = spawn("node", ["packages/hub/src/server.js"], { cwd: REPO, env: minimalEnv({ PI_HUB_PORT: String(HUB_PORT), PI_HUB_HOST: HOST, PI_BRIDGE_DIR: iso, ZDOTDIR: zdot }), stdio: "ignore" });
  procs.push(hub);
  let listed = false;
  for (let i = 0; i < 20 && !listed; i++) {
    try {
      const j = await (await fetch(`http://${HOST}:${HUB_PORT}/api/sessions`)).json();
      listed = !!j.sessions?.some((s) => s.sessionId === disc.sessionId);
    } catch {}
    if (!listed) await sleep(500);
  }
  if (!listed) throw new Error(`hub on ${HUB_PORT} did not list the session; hub.log: ${existsSync(`${iso}/hub.log`) ? readFileSync(`${iso}/hub.log`, "utf8").slice(-400) : "(none)"}`);
  return { iso, disc, hub, work };
}
const bridge = (s, p) => `http://${HOST}:${s.disc.port}${p}`;
async function status(s) { return (await (await fetch(bridge(s, "/api/status"))).json()); }
async function waitIdle(s, ms = 30000) {
  for (let i = 0; i < ms / 250; i++) { if (!(await status(s)).busy) return true; await sleep(250); }
  return false;
}
async function stopBuild(s) {
  try { const st = await status(s); if (st.sessionFile && !sessionFiles.includes(st.sessionFile)) sessionFiles.push(st.sessionFile); } catch {}
  // Record this run's session file(s) by this session's id (never a blind directory sweep).
  try {
    const dir = projectDirs[projectDirs.length - 1];
    for (const f of readdirSync(dir)) {
      if (f.endsWith(".jsonl") && f.includes(s.disc.sessionId)) { const p = join(dir, f); if (!sessionFiles.includes(p)) sessionFiles.push(p); }
    }
  } catch {}
  for (const p of procs.splice(0)) { try { p.kill("SIGKILL"); } catch {} }
  for (const g of groups.splice(0)) { try { process.kill(-g, "SIGKILL"); } catch {} }
  await sleep(500);
}

// Held prompt stream (Telegram-like viewer: keeps the SSE open until done).
async function heldPrompt(url, textMsg) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ message: textMsg }),
  });
  const body = await res.text();
  return { status: res.status, doneSeen: /"type":"done"/.test(body) };
}

async function runBuild(label, buildDir) {
  const s = await startSession(buildDir);
  const bridgePage = `http://${HOST}:${s.disc.port}/`;
  const hubPage = `http://${HOST}:${HUB_PORT}/`;
  const hiddenTab = await newTab("about:blank");
  await hiddenTab.cdp.send("Page.bringToFront");
  const out = {};

  // A: 8729-equivalent bridge UI page, hidden while an external held prompt runs
  {
    const tab = await newTab(bridgePage);
    await sleep(6500); // let the 5s status poll record the historyRev baseline
    await tab.cdp.send("Page.bringToFront");
    await sleep(500);
    await hiddenTab.cdp.send("Page.bringToFront"); // tab is now hidden
    await sleep(500);
    const code = await heldPrompt(bridge(s, "/api/prompt"), "turn A");
    const idle = await waitIdle(s);
    await tab.cdp.send("Page.bringToFront"); // real visibilitychange on return
    const seen = await waitForText(tab, "ACK turn A", 10000);
    const t = await text(tab).catch(() => "");
    const hist = await (await fetch(bridge(s, "/api/history?limit=20"))).json().catch(() => ({}));
    if (!t.includes("ACK turn A")) {
      const dom = await tab.eval(`return { n: document.querySelectorAll("#messages > *").length, msg: (document.getElementById("messages")?.innerText || "").slice(0, 300), err: document.getElementById("busy-indicator")?.className };`).catch((e) => String(e));
      console.log(`[debug A] dom=${JSON.stringify(dom)} hist=${JSON.stringify((hist.history || []).map((h) => h.text || h.role))}`);
    }
    const count = (t.match(/ACK turn A/g) || []).length;
    const pill = await tab.eval(`return document.getElementById("busy-indicator")?.textContent || "";`).catch(() => "");
    out.A = { seen, count, idle, pill, code };
    check(label, "A bridge UI: reply appears within 10s after return", seen, `prompt=${code.status} done=${code.doneSeen} idle=${idle} pill=${pill}`);
    check(label, "A bridge UI: no duplicate reply", count === 1, `count=${count}`);
    check(label, "A bridge UI: busy pill idle after return", pill === "idle", `pill=${pill}`);
    await closeTab(tab);
  }

  // B: 8730-equivalent hub page active on the session, hidden meanwhile
  {
    const tab = await newTab(hubPage);
    await sleep(7000); // let the 5s historyRev poll record its baseline
    await tab.cdp.send("Page.bringToFront");
    await hiddenTab.cdp.send("Page.bringToFront");
    await sleep(500);
    const code = await heldPrompt(`http://${HOST}:${HUB_PORT}/s/${encodeURIComponent(s.disc.sessionId)}/api/prompt`, "turn B");
    const idle = await waitIdle(s);
    await tab.cdp.send("Page.bringToFront");
    const seen = await waitForText(tab, "ACK turn B", 10000);
    const t = await text(tab).catch(() => "");
    const count = (t.match(/ACK turn B/g) || []).length;
    const pill = await tab.eval(`return document.querySelector("#busy-indicator")?.textContent || document.getElementById("busy-indicator")?.textContent || "";`).catch(() => "");
    out.B = { seen, count, idle, pill, code };
    check(label, "B hub page: reply appears within 10s after return", seen, `prompt=${code.status} done=${code.doneSeen} idle=${idle} pill=${pill}`);
    check(label, "B hub page: no duplicate reply", count === 1, `count=${count}`);
    check(label, "B hub page: busy pill idle after return", pill === "idle", `pill=${pill}`);
    await closeTab(tab);
  }

  // C: pendingDone regression: no-viewer steer (buffered done) then return
  {
    const tab = await newTab(bridgePage);
    await sleep(6500); // let the 5s status poll record the historyRev baseline
    await tab.cdp.send("Page.bringToFront");
    await hiddenTab.cdp.send("Page.bringToFront");
    await sleep(500);
    const r = await fetch(bridge(s, "/api/steer"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "turn C", mode: "followUp" }) });
    const idle = await waitIdle(s);
    await tab.cdp.send("Page.bringToFront");
    // Headless tabs do not emit a real visibilitychange on bringToFront; dispatch
    // the same synthetic event the 8729 REFRESH_SCRIPT does, to exercise the
    // visibilitychange -> tryReattach -> buffered done path.
    await tab.eval(`document.dispatchEvent(new Event("visibilitychange")); return 1;`);
    const seen = await waitForText(tab, "ACK turn C", 10000);
    const t = await text(tab).catch(() => "");
    if (!t.includes("ACK turn C")) {
      const dom = await tab.eval(`return { n: document.querySelectorAll("#messages > *").length };`).catch((e) => String(e));
      const hist = await (await fetch(bridge(s, "/api/history?limit=20"))).json().catch(() => ({}));
      console.log(`[debug C] dom=${JSON.stringify(dom)} hist=${JSON.stringify((hist.history || []).map((h) => h.text || h.role))}`);
    }
    const count = (t.match(/ACK turn C/g) || []).length;
    out.C = { seen, count, idle, steer: r.status };
    check(label, "C pendingDone steer replay: reply appears within 10s after return", seen, `steer=${r.status} idle=${idle}`);
    check(label, "C pendingDone steer replay: no duplicate reply", count === 1, `count=${count}`);
    await closeTab(tab);
  }

  // D: own single-loop turn on a visible hub page: reply renders live and no
  // full transcript rebuild happens after done (c0007d9 preserved).
  {
    const tab = await newTab(hubPage);
    await sleep(7000);
    await tab.cdp.send("Page.bringToFront");
    await tab.eval(`document.getElementById("message-input").focus(); return 1;`);
    await tab.cdp.send("Input.insertText", { text: "turn D" });
    await tab.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await tab.eval(`window.__first = document.querySelector("#messages > *") || null; if (window.__first) window.__first.__keep = 1; return 1;`);
    const seen = await waitForText(tab, "ACK turn D", 15000);
    await sleep(6500); // one 5s poll with the idle historyRev advanced
    const kept = await tab.eval(`return !!(window.__first && window.__first.__keep === 1 && document.querySelector("#messages > *") === window.__first);`).catch(() => false);
    const t = await text(tab).catch(() => "");
    const count = (t.match(/ACK turn D/g) || []).length;
    out.D = { seen, kept, count };
    check(label, "D own single-loop turn on hub: reply appears live", seen);
    check(label, "D own single-loop turn on hub: transcript not rebuilt after done", kept);
    check(label, "D own single-loop turn on hub: no duplicate reply", count === 1, `count=${count}`);
    await closeTab(tab);
  }

  await closeTab(hiddenTab);
  await stopBuild(s);
  return out;
}

const settingsPath = join(homedir(), ".pi", "agent", "settings.json");
const defaultModel = () => { try { const j = JSON.parse(readFileSync(settingsPath, "utf8")); return `${j.defaultProvider}/${j.defaultModel}`; } catch { return null; } };

function cleanup() {
  for (const g of groups.splice(0)) { try { process.kill(-g, "SIGKILL"); } catch {} }
  for (const p of procs.splice(0)) { try { p.kill("SIGKILL"); } catch {} }
  try { chrome?.kill("SIGKILL"); } catch {}
  try { modelServer.close(); } catch {}
  for (const d of projectDirs) {
    try {
      for (const f of readdirSync(d)) {
        if (f.endsWith(".jsonl") && recordedIds.some((id) => f.includes(id))) { const fp = join(d, f); if (!sessionFiles.includes(fp)) sessionFiles.push(fp); }
      }
    } catch {}
  }
  for (const f of sessionFiles) { try { unlinkSync(f); console.log("deleted session file", f); } catch {} }
  for (const d of new Set([...projectDirs, ...sessionFiles.map((f) => dirname(f))])) {
    try {
      if (readdirSync(d).length === 0) { rmdirSync(d); console.log("removed empty project dir", basename(d)); }
    } catch {}
  }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}
const onSignal = (code) => { cleanup(); process.exit(code); };
process.on("SIGINT", () => onSignal(130));
process.on("SIGTERM", () => onSignal(143));

async function main() {
  assertPortsFree();
  const modelBefore = defaultModel();
  await new Promise((r) => modelServer.listen(MODEL_PORT, HOST, r));
  const only = process.env.ONLY;
  const baseSrc = baselineSource();
  const baseBuild = only === "cand" ? null : buildExtension(baseSrc, "base");
  const candBuild = only === "base" ? null : buildExtension(REPO, "cand");
  const profile = mkdtempSync(join(tmpdir(), "repro-stale-chrome-"));
  dirs.push(profile);
  chrome = spawn(CHROME, [`--remote-debugging-port=${CDP_PORT}`, "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 40; i++) { try { await fetch(`http://${HOST}:${CDP_PORT}/json/version`); break; } catch { await sleep(500); } }

  const base = baseBuild ? await runBuild("baseline(HEAD)", baseBuild) : null;
  const cand = candBuild ? await runBuild("candidate(working tree)", candBuild) : null;
  if (base && cand) {
    check("red-before-green", "baseline A is stale (red) and candidate A is fixed (green)", base.A.seen === false && cand.A.seen === true, `base.A=${base.A.seen} cand.A=${cand.A.seen}`);
    check("red-before-green", "baseline B is stale (red) and candidate B is fixed (green)", base.B.seen === false && cand.B.seen === true, `base.B=${base.B.seen} cand.B=${cand.B.seen}`);
    check("red-before-green", "C pendingDone replay works in both builds", base.C.seen === true && cand.C.seen === true, `base.C=${base.C.seen} cand.C=${cand.C.seen}`);
  }
  const modelAfter = defaultModel();
  check("all", "default model in settings.json unchanged", modelBefore === modelAfter, `${modelBefore} -> ${modelAfter}`);
  if (base && cand) {
    check("red-before-green", "baseline D (no reload either way): own turn not rebuilt", base.D.seen && base.D.kept === true, JSON.stringify(base.D));
  }
}

try { await main(); } catch (e) { console.error(e); failed = true; }
cleanup();
if (!failed && (!process.env.ONLY || process.env.ONLY === "cand")) {
  const bad = Object.entries(checks).filter(([k, v]) => !v && (k.startsWith("candidate") || k.startsWith("red-before-green") || k.startsWith("all ")));
  if (bad.length) { failed = true; console.log("candidate failures:", bad.map(([k]) => k).join("; ")); }
}
console.log(failed ? "VERDICT: RED" : "VERDICT: GREEN");
process.exit(failed ? 1 : 0);
