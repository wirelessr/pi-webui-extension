#!/usr/bin/env node
/**
 * Real end-to-end for the attach replay buffer and the subagent payload on
 * session open: real pi + the extension built flat (like a deploy) + the real
 * hub + headless Chrome, run TWICE: once from `git HEAD` (baseline: its built
 * extension AND its hub/client) and once from the working tree (candidate).
 *
 * The model is a local OpenAI-compatible stub (registered by a throwaway
 * extension as provider `e2efake`) that answers with a fixed script of tool
 * calls, so the turn layout is deterministic and no provider is called. The
 * same extension registers a `subagent`-shaped tool (each call streams
 * cumulative updates of TWO results with growing transcripts, shared mutated
 * `details` like the real subagent, then waits for a release file, appends a
 * FINAL message to each transcript and returns) and a `hold` tool (waits for a
 * release file).
 *
 * Fixture "seq" (sequential): subagent(seq) -> hold -> text.
 *   S1/S2 seq running: late hub tab == live tab (sender, attached all along);
 *         replay keeps exactly one update for the call, no toolcall_*
 *   S6    bridge UI (app.js) with the running view open, attach dropped, the
 *         call finishes, tab re-attaches: the FINAL transcript is shown
 *   S3    seq finished + persisted, hold running: late hub tab == live tab;
 *         replay and history bytes measured (baseline vs candidate)
 *   S5    active lazy view + slim replay end, re-attach without loadHistory
 *         (hub ensureActiveAttached; app.js tryReattach on visibilitychange):
 *         the transcript is not blanked and /api/subagent-messages is fetched
 *         again (candidate)
 *   S7    stale fetch: open view 0 (fetch held), back, open view 1: view 1
 *         stays (candidate)
 *   S8    /api/subagent-messages answers 404 (CDP Fetch): error line (candidate)
 * Fixture "sib" (parallel siblings): subagent(fast) + subagent(slow) in one
 *   assistant message -> text.
 *   S4    fast finished (its toolResult not yet persisted), slow running: late
 *         hub tab == live tab for all four views; the transcript of the
 *         finished one comes from the bridge's buffer
 * Every candidate late-tab snapshot is also compared with the baseline one.
 *
 * Isolated: own bridge dirs, ports (hub 8799, bridges from 18400, model stub
 * 18390, CDP 9227), Chrome profile, minimal environment; pi runs with
 * --no-extensions. Never touches real sessions. Deletes the session files it
 * created (by the paths its own bridges reported) and checks that the default
 * model in ~/.pi/agent/settings.json did not change.
 *
 * Usage: node scripts/e2e-replay-buffer.mjs   (ONLY=base|cand runs one build)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CDP_PORT = 9227;
const HUB_PORT = 8799;
const BRIDGE_BASE_PORT = 18400;
const MODEL_PORT = 18390;
const REPO = process.cwd();
const STEPS = 120;
const STEP_BYTES = 3000;
const HOST = "127.0.0.1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
let chrome = null;
const groups = [];
const dirs = [];
const sessionFiles = [];
const projectDirs = [];
let failed = false;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); if (!ok) failed = true; };
const log = (...a) => console.log("[e2e-replay]", ...a);
const MB = (n) => `${(n / 1e6).toFixed(3)} MB`;

// ── Model stub (OpenAI chat completions, streaming) ─────────────────

const SCRIPTS = {
  seq: [
    [{ id: "call_seq", name: "subagent", args: { task: "seq" } }],
    [{ id: "call_hold", name: "hold", args: {} }],
    "finished",
  ],
  sib: [
    [{ id: "call_fast", name: "subagent", args: { task: "fast" } }, { id: "call_slow", name: "subagent", args: { task: "slow" } }],
    "finished",
  ],
};
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || "").join("") : "");
const modelServer = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => { raw += d; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw); } catch {}
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    let lastUser = -1;
    msgs.forEach((m, i) => { if (m.role === "user") lastUser = i; });
    const fixture = /FIXTURE:(\w+)/.exec(textOf(msgs[lastUser]?.content))?.[1];
    const step = msgs.slice(lastUser + 1).filter((m) => m.role === "assistant").length;
    const reply = SCRIPTS[fixture]?.[step] ?? "finished";
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (typeof reply === "string") {
      res.write(chunk({ role: "assistant", content: reply }));
      res.write(chunk({}, "stop"));
    } else {
      res.write(chunk({ role: "assistant", tool_calls: reply.map((c, i) => ({ index: i, id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) }));
      res.write(chunk({}, "tool_calls"));
    }
    res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "fake", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});

const FAKE_EXT = (iso) => `
import * as fs from "node:fs";

export default function (pi) {
  pi.registerProvider("e2efake", {
    baseUrl: "http://${HOST}:${MODEL_PORT}/v1",
    apiKey: "stub",
    api: "openai-completions",
    models: [{ type: "chat", id: "fake", name: "Fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
  });
  const mark = (n) => fs.writeFileSync(${JSON.stringify(iso)} + "/" + n, "1");
  const waitFor = async (n, signal) => { while (!fs.existsSync(${JSON.stringify(iso)} + "/" + n)) { if (signal?.aborted) throw new Error("aborted"); await new Promise((r) => setTimeout(r, 100)); } };
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "Synthetic subagent.",
    parameters: { type: "object", properties: { task: { type: "string" } } },
    async execute(_id, params, signal, onUpdate) {
      const task = params.task;
      const results = ["A", "B"].map((agent) => ({ agent: task + "-" + agent, task: "synthetic " + task + " " + agent, exitCode: -1, messages: [], model: "m",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 } }));
      const details = { mode: "parallel", agentScope: "user", projectAgentsDir: null, results };
      for (let i = 0; i < ${STEPS}; i++) {
        for (const r of results) {
          r.messages.push({ role: "assistant", content: [{ type: "text", text: r.agent + " step" + i + " " + "x".repeat(${STEP_BYTES}) }] });
          r.usage.turns = i + 1;
        }
        onUpdate?.({ content: [{ type: "text", text: "step" + i }], details });
        await new Promise((r) => setTimeout(r, 10));
      }
      mark("updated-" + task);
      await waitFor("release-" + task, signal);
      for (const r of results) {
        r.messages.push({ role: "assistant", content: [{ type: "text", text: "FINAL " + r.agent }] });
        r.exitCode = 0;
      }
      mark("ended-" + task);
      return { content: [{ type: "text", text: "final " + task }], details };
    },
  });
  pi.registerTool({
    name: "hold",
    label: "Hold",
    description: "Waits.",
    parameters: { type: "object", properties: {} },
    async execute(_id, _params, signal) {
      mark("updated-hold");
      await waitFor("release-hold", signal);
      return { content: [{ type: "text", text: "held" }], details: {} };
    },
  });
}
`;

// ── CDP ─────────────────────────────────────────────────────────────

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("ws open failed")); });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method) for (const fn of listeners.get(m.method) || []) fn(m.params);
  };
  const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  const evalPage = async (body) => {
    const r = await send("Runtime.evaluate", { expression: `(async () => { ${PAGE_LIB}\n${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
    return r.result?.result?.value;
  };
  const on = (method, fn) => { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(fn); };
  return { send, evalPage, on, close: () => ws.close() };
}

// Installed before any page script: counts /api/subagent-messages requests and
// lets the test block attach requests or drop the open attach stream.
const FETCH_WRAPPER = (blockAttach) => `(() => {
  const orig = window.fetch.bind(window);
  window.__sam = 0; window.__attachBlocked = ${blockAttach}; window.__attachCtl = null;
  window.alert = () => {};
  window.fetch = (url, init = {}) => {
    const u = typeof url === "string" ? url : url.url;
    if (u.includes("/api/subagent-messages")) window.__sam++;
    if (u.includes("/api/stream/attach")) {
      if (window.__attachBlocked) return Promise.reject(new TypeError("attach blocked by the test"));
      const ctl = new AbortController();
      if (init.signal) init.signal.addEventListener("abort", () => ctl.abort(), { once: true });
      window.__attachCtl = ctl;
      return orig(url, { ...init, signal: ctl.signal });
    }
    return orig(url, init);
  };
  window.__dropAttach = () => { window.__attachBlocked = true; window.__attachCtl?.abort(); };
})();`;

async function newTab(url, { blockAttach = false } = {}) {
  const r = await fetch(`http://${HOST}:${CDP_PORT}/json/new?about:blank`, { method: "PUT" });
  const t = await r.json();
  const c = await cdpConnect(t.webSocketDebuggerUrl);
  await c.send("Runtime.enable");
  await c.send("Page.enable");
  await c.send("Page.addScriptToEvaluateOnNewDocument", { source: FETCH_WRAPPER(blockAttach) });
  await c.send("Page.navigate", { url });
  // Close the target itself (not just the socket): an orphaned tab keeps SSE
  // connections open and starves a later tab's connection pool for this host.
  return { ...c, close: async () => { c.close(); await fetch(`http://${HOST}:${CDP_PORT}/json/close/${t.id}`).catch(() => {}); } };
}

const PAGE_LIB = `
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const txt = (e) => (e ? e.innerText.replace(/\\s+/g, " ").trim() : null);
  const hash = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
  const $view = () => document.querySelector(".subagent-view");
  async function readView() {
    const view = $view();
    for (let i = 0; i < 200; i++) { const st = view.querySelector(".subagent-view-status"); if (!st || st.classList.contains("error")) break; await sleep(50); }
    const body = [...view.children].filter((c) => !c.classList.contains("subagent-view-header")).map((c) => c.innerText).join("\\n");
    const st = view.querySelector(".subagent-view-status");
    return { shown: view.style.display !== "none", title: txt(view.querySelector(".subagent-view-title")), len: body.length, hash: await hash(body),
      steps: (body.match(/ step\\d+ /g) || []).length, final: body.includes("FINAL "), status: st ? txt(st) : null };
  }
  function openView(id) { document.querySelector('#messages .subagent-block[data-subagent-id="' + id + '"] .subagent-open-btn').click(); }
  function back() { document.querySelector(".subagent-back-btn")?.click(); }
  async function snapAll() {
    const out = {};
    for (const b of document.querySelectorAll("#messages .subagent-block")) {
      const id = b.dataset.subagentId;
      if (out[id]) { out[id].blocks++; continue; }
      out[id] = { blocks: 1, header: txt(b.querySelector(".subagent-header")) };
    }
    for (const id of Object.keys(out).sort()) {
      openView(id);
      Object.assign(out[id], await readView());
      back();
      await sleep(50);
    }
    return out;
  }`;

// The comparable part of a snapshot (block counts differ by design: a late
// joiner renders the persisted part of the turn from history AND the replay).
const comparable = (snap) => Object.fromEntries(Object.entries(snap || {}).map(([id, v]) => [id, { header: v.header, title: v.title, hash: v.hash, len: v.len, steps: v.steps, final: v.final, status: v.status }]));
const same = (a, b) => JSON.stringify(comparable(a)) === JSON.stringify(comparable(b));
// Live vs late joiner: the live stream only ever renders a block for result 0
// of a call (the tool_execution_start placeholder) with the agent unknown, while
// history renders one block per result with its agent; both are today's
// behavior in either build. So the live comparison is on the transcripts of the
// views both tabs have.
const transcript = (v) => ({ title: v.title, hash: v.hash, len: v.len, steps: v.steps, final: v.final, status: v.status });
const sameTranscripts = (late, live) => {
  const ids = Object.keys(live || {}).filter((id) => late?.[id]);
  return ids.length > 0 && ids.length === Object.keys(live).length && ids.every((id) => JSON.stringify(transcript(late[id])) === JSON.stringify(transcript(live[id])));
};

// ── Harness ─────────────────────────────────────────────────────────

function minimalEnv(extra) {
  const env = { HOME: process.env.HOME, USER: process.env.USER, PATH: process.env.PATH, LANG: process.env.LANG || "en_US.UTF-8", PI_AUTO_NAME: "0", PI_HTTP_HOST: HOST, PI_HTTP_PORT: String(BRIDGE_BASE_PORT) };
  return { ...env, ...extra };
}

function buildExtension(srcRoot, label) {
  const out = mkdtempSync(join(tmpdir(), `e2e-replay-build-${label}-`));
  dirs.push(out);
  const b = spawnSync("node", ["scripts/build-dist.mjs", "0.0.0", out], { cwd: srcRoot, stdio: "ignore" });
  const n = spawnSync("npm", ["install", "--omit=dev"], { cwd: out, stdio: "ignore" });
  if (b.status !== 0 || n.status !== 0) throw new Error(`build failed for ${label}`);
  return out;
}

// HEAD as a runnable tree: the hub there must serve HEAD's client, so its
// workspace package link points at the archive's own components.
function baselineSource() {
  const base = mkdtempSync(join(tmpdir(), "e2e-replay-head-"));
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

async function startSession(label, buildDir) {
  const iso = mkdtempSync(join(tmpdir(), `e2e-replay-iso-${label}-`));
  const work = mkdtempSync(join(tmpdir(), `e2e-replay-work-${label}-`));
  dirs.push(iso, work);
  // pi's session directory for this (unique, throwaway) cwd.
  projectDirs.push(join(homedir(), ".pi", "agent", "sessions", `--${realpathSync(work).slice(1).replace(/\//g, "-")}--`));
  const fake = join(iso, "fakesub.ts");
  writeFileSync(fake, FAKE_EXT(iso));
  const piCmd = `tail -f /dev/null | pi --no-extensions -e '${buildDir}/index.ts' -e '${fake}' --model e2efake/fake --mode rpc 2>&1 1>/dev/null >> '${iso}/bridge.log'`;
  const sh = spawn("sh", ["-c", piCmd], { cwd: work, env: minimalEnv({ PI_BRIDGE_DIR: iso }), stdio: "ignore", detached: true });
  groups.push(sh.pid);
  let disc;
  for (let i = 0; i < 80 && !disc; i++) {
    await sleep(500);
    const f = readdirSync(iso).filter((x) => x.endsWith(".json") && !x.startsWith("hub"));
    if (f.length) disc = JSON.parse(readFileSync(join(iso, f[0]), "utf8"));
  }
  if (!disc) throw new Error(`session never came up; bridge.log:\n${existsSync(`${iso}/bridge.log`) ? readFileSync(`${iso}/bridge.log`, "utf8").slice(-800) : "(none)"}`);
  if (disc.sessionFile) sessionFiles.push(disc.sessionFile);
  return { iso, disc, pgid: sh.pid };
}

async function stopSession(s) {
  // Record the session file this bridge reports (created on the first message).
  try {
    const st = await (await fetch(bridgeUrl(s, "/api/status"))).json();
    if (st.sessionFile && !sessionFiles.includes(st.sessionFile)) sessionFiles.push(st.sessionFile);
  } catch {}
  try { process.kill(-s.pgid, "SIGKILL"); } catch {}
  groups.splice(groups.indexOf(s.pgid), 1);
  for (const f of readdirSync(s.iso)) if (f.endsWith(".json") || f.endsWith(".recovering")) { try { unlinkSync(join(s.iso, f)); } catch {} }
}

function startHub(srcRoot, iso) {
  const hub = spawn("node", ["packages/hub/src/server.js"], { cwd: srcRoot, env: minimalEnv({ PI_HUB_PORT: String(HUB_PORT), PI_HUB_HOST: HOST, PI_BRIDGE_DIR: iso }), stdio: "ignore" });
  procs.push(hub);
  return hub;
}

const bridgeUrl = (s, path) => `http://${HOST}:${s.disc.port}${path}`;
async function historyBytes(s) {
  const r = await fetch(bridgeUrl(s, "/api/history?limit=200&align=turn"));
  const text = await r.text();
  return { bytes: Buffer.byteLength(text), history: JSON.parse(text).history };
}
async function waitFile(s, name, ms = 60_000) {
  for (let i = 0; i < ms / 100; i++) { if (existsSync(join(s.iso, name))) return true; await sleep(100); }
  return false;
}
const release = (s, task) => writeFileSync(join(s.iso, `release-${task}`), "1");

// Late-joiner attach: read until the stream goes quiet; count bytes/events and
// sample /api/status latency while the bridge is replaying.
async function measureReplay(port) {
  const t0 = performance.now();
  let bytes = 0; let firstByte = null; let lastChunk = t0;
  const types = {};
  let carry = "";
  const ac = new AbortController();
  let maxStatusMs = 0; let statusFailures = 0; let probing = true;
  (async () => {
    while (probing) {
      const s = performance.now();
      try { await fetch(`http://${HOST}:${port}/api/status`, { signal: AbortSignal.timeout(1500) }); maxStatusMs = Math.max(maxStatusMs, performance.now() - s); }
      catch { statusFailures++; maxStatusMs = Math.max(maxStatusMs, 1500); }
      await sleep(200);
    }
  })();
  const res = await fetch(`http://${HOST}:${port}/api/stream/attach`, { headers: { Accept: "text/event-stream" }, signal: ac.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const idle = setInterval(() => { if (performance.now() - lastChunk > 2500 && bytes > 0) ac.abort(); }, 250);
  const cap = setTimeout(() => ac.abort(), 180_000);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      lastChunk = performance.now();
      if (firstByte === null) firstByte = lastChunk - t0;
      bytes += value.length;
      const text = carry + dec.decode(value, { stream: true });
      const parts = text.split("\n\n");
      carry = parts.pop();
      for (const p of parts) { const m = p.match(/^data: \{"type":"([a-z_]+)"/); if (m) types[m[1]] = (types[m[1]] || 0) + 1; }
    }
  } catch {}
  clearInterval(idle); clearTimeout(cap); probing = false;
  return { bytes, firstByteMs: Math.round(firstByte ?? -1), totalMs: Math.round(lastChunk - t0), types, maxStatusMs: Math.round(maxStatusMs), statusFailures };
}

async function sendFromLiveTab(fixture) {
  const live = await newTab(`http://${HOST}:${HUB_PORT}/`);
  await sleep(3500);
  await live.evalPage(`document.getElementById('message-input').value = 'FIXTURE:${fixture} go'; document.getElementById('send-btn').click();`);
  return live;
}

async function lateHubSnapshot() {
  const late = await newTab(`http://${HOST}:${HUB_PORT}/`);
  await sleep(6000); // switch + history + attach + replay
  const snap = await late.evalPage("return await snapAll();");
  const sam = await late.evalPage("return window.__sam;");
  await late.close();
  return { snap, sam };
}

async function bringFrontAndReattach(tab) {
  await tab.send("Page.bringToFront");
  await tab.evalPage(`window.__attachBlocked = false;
    if (document.hidden) Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));`);
}

// ── Fixture "seq" ───────────────────────────────────────────────────

async function runSeq(label, build, hubRoot, isCand) {
  log(`=== ${label}: fixture seq ===`);
  const s = await startSession(`${label}-seq`, build);
  startHub(hubRoot, s.iso);
  await sleep(1800);
  const out = {};
  const live = await sendFromLiveTab("seq");
  check(`${label} seq: the subagent tool ran`, await waitFile(s, "updated-seq"));

  // S1/S2: running.
  out.replayRun = await measureReplay(s.disc.port);
  log(label, "replay while seq runs:", JSON.stringify(out.replayRun));
  out.lateRun = await lateHubSnapshot();
  out.liveRun = await live.evalPage("return await snapAll();");
  log(label, "live (running):", JSON.stringify(comparable(out.liveRun)));
  check(`${label} S1 live tab shows the running transcript`, Object.keys(out.liveRun).length >= 1 && Object.values(out.liveRun).every((v) => v.steps === STEPS && !v.final), JSON.stringify(comparable(out.liveRun)));
  check(`${label} S2 late attach during a running subagent == live`, same(out.lateRun.snap, out.liveRun), JSON.stringify(comparable(out.lateRun.snap)));
  check(`${label} S2 replay keeps one tool_execution_update, no toolcall_*`, out.replayRun.types.tool_execution_update === 1 && !out.replayRun.types.toolcall_delta && !out.replayRun.types.toolcall_start, JSON.stringify(out.replayRun.types));

  // S6 (bridge UI): running view open, attach dropped, call finishes, re-attach.
  const app = await newTab(`http://${HOST}:${s.disc.port}/`);
  await sleep(5000);
  await app.evalPage(`openView("call_seq-0");`);
  const s6before = await app.evalPage("return await readView();");
  await app.evalPage("window.__dropAttach();");
  release(s, "seq");
  check(`${label} seq: the subagent finished and the hold tool runs`, (await waitFile(s, "ended-seq")) && (await waitFile(s, "updated-hold")));
  await sleep(800);
  const samBefore = await app.evalPage("return window.__sam;");
  await bringFrontAndReattach(app);
  let s6after;
  for (let i = 0; i < 40; i++) { await sleep(250); s6after = await app.evalPage("return await readView();"); if (s6after.final) break; }
  const samAfter = await app.evalPage("return window.__sam;");
  await app.close();
  log(label, "S6 before:", JSON.stringify(s6before), "after:", JSON.stringify(s6after), `fetches ${samBefore} -> ${samAfter}`);
  check(`${label} S6 app.js: re-attach after the call finished shows the final transcript`, s6before.steps === STEPS && !s6before.final && s6after.shown && s6after.final && s6after.steps === STEPS, `before steps=${s6before.steps} final=${s6before.final}; after steps=${s6after.steps} final=${s6after.final}`);
  if (isCand) check(`${label} S6 the slim end of the open view was fetched`, samAfter > samBefore, `fetches ${samBefore} -> ${samAfter}`);

  // S3: finished + persisted, hold running.
  const hist = await historyBytes(s);
  out.historyFin = hist.bytes;
  check(`${label} seq: the subagent toolResult is persisted`, hist.history.some((e) => e.role === "toolResult" && e.toolCallId === "call_seq"));
  out.replayFin = await measureReplay(s.disc.port);
  log(label, `history (seq finished): ${MB(out.historyFin)}; replay:`, JSON.stringify(out.replayFin));
  out.liveFin = await live.evalPage("return await snapAll();");
  out.lateFin = await lateHubSnapshot();
  log(label, "live (finished):", JSON.stringify(comparable(out.liveFin)));
  check(`${label} S3 live tab shows the final transcript`, Object.keys(out.liveFin).length >= 1 && Object.values(out.liveFin).every((v) => v.final && v.steps === STEPS), JSON.stringify(comparable(out.liveFin)));
  check(`${label} S3 late attach after it finished: both views, final transcripts`, Object.keys(out.lateFin.snap).length === 2 && Object.values(out.lateFin.snap).every((v) => v.final && v.steps === STEPS && !v.status), JSON.stringify(comparable(out.lateFin.snap)));
  check(`${label} S3 late attach after it finished: transcripts == live`, sameTranscripts(out.lateFin.snap, out.liveFin));
  if (isCand) {
    check(`${label} S3 late tab fetched each transcript on open`, out.lateFin.sam === 2, `fetches=${out.lateFin.sam}`);
    check(`${label} S3 replay holds no update for the finished call`, !out.replayFin.types.tool_execution_update, JSON.stringify(out.replayFin.types));
  }
  const expected0 = out.liveFin["call_seq-0"];

  // S5 hub: active lazy view, then re-attach without loadHistory (ensureActiveAttached).
  {
    const tab = await newTab(`http://${HOST}:${HUB_PORT}/`, { blockAttach: true });
    await sleep(6000); // history renders; attach attempts fail
    await tab.evalPage(`openView("call_seq-0");`);
    const first = await tab.evalPage("return await readView();");
    const sam1 = await tab.evalPage("return window.__sam;");
    await tab.evalPage("window.__attachBlocked = false;");
    let after; let sam2 = sam1;
    for (let i = 0; i < 40; i++) { await sleep(250); sam2 = await tab.evalPage("return window.__sam;"); if (!isCand && i >= 24) break; if (isCand && sam2 > sam1) { await sleep(500); break; } }
    after = await tab.evalPage("return await readView();");
    const attached = await tab.evalPage(`return document.querySelectorAll("#messages .subagent-block[data-subagent-id='call_seq-0']").length;`);
    await tab.close();
    log(label, "S5 hub first:", JSON.stringify(first), "after:", JSON.stringify(after), `fetches ${sam1} -> ${sam2}, blocks=${attached}`);
    check(`${label} S5 hub: the replay re-attached (a second block for the call)`, attached >= 2, `blocks=${attached}`);
    check(`${label} S5 hub: the open transcript is intact after the slim replay`, after.shown && after.hash === expected0.hash && after.final, `after=${JSON.stringify(after)}`);
    if (isCand) check(`${label} S5 hub: /api/subagent-messages requested again`, sam1 === 1 && sam2 >= 2, `fetches ${sam1} -> ${sam2}`);
  }
  // S5 app.js: same through tryReattach on visibilitychange.
  {
    const tab = await newTab(`http://${HOST}:${s.disc.port}/`, { blockAttach: true });
    await sleep(5000);
    await tab.evalPage(`openView("call_seq-0");`);
    await tab.evalPage("return await readView();");
    const sam1 = await tab.evalPage("return window.__sam;");
    await bringFrontAndReattach(tab);
    let sam2 = sam1;
    for (let i = 0; i < 24; i++) { await sleep(250); sam2 = await tab.evalPage("return window.__sam;"); if (isCand && sam2 > sam1) { await sleep(500); break; } }
    const after = await tab.evalPage("return await readView();");
    const attached = await tab.evalPage(`return document.querySelectorAll("#messages .subagent-block[data-subagent-id='call_seq-0']").length;`);
    await tab.close();
    log(label, "S5 app after:", JSON.stringify(after), `fetches ${sam1} -> ${sam2}, blocks=${attached}`);
    check(`${label} S5 app.js: the replay re-attached (a second block for the call)`, attached >= 2, `blocks=${attached}`);
    check(`${label} S5 app.js: the open transcript is intact after the slim replay`, after.shown && after.hash === expected0.hash && after.final, `after=${JSON.stringify(after)}`);
    if (isCand) check(`${label} S5 app.js: /api/subagent-messages requested again`, sam1 === 1 && sam2 >= 2, `fetches ${sam1} -> ${sam2}`);
  }

  if (isCand) {
    // S7: stale fetch (view 0's response held) after back + open view 1.
    const tab = await newTab(`http://${HOST}:${HUB_PORT}/`);
    await sleep(6000);
    let held = null;
    tab.on("Fetch.requestPaused", (p) => {
      if (p.request.url.includes("index=0") && !held) held = p.requestId;
      else tab.send("Fetch.continueRequest", { requestId: p.requestId });
    });
    await tab.send("Fetch.enable", { patterns: [{ urlPattern: "*subagent-messages*", requestStage: "Request" }] });
    await tab.evalPage(`openView("call_seq-0");`);
    for (let i = 0; i < 40 && !held; i++) await sleep(100);
    await tab.evalPage("back();");
    await tab.evalPage(`openView("call_seq-1");`);
    const v1 = await tab.evalPage("return await readView();");
    if (held) await tab.send("Fetch.continueRequest", { requestId: held });
    await sleep(1500);
    const after = await tab.evalPage("return await readView();");
    await tab.send("Fetch.disable");
    await tab.close();
    const expected1 = out.lateFin.snap["call_seq-1"];
    log(label, "S7 view1:", JSON.stringify(v1), "after stale response:", JSON.stringify(after));
    check(`${label} S7 a stale transcript response does not replace the view the user opened`, !!held && v1.hash === expected1.hash && after.hash === expected1.hash && after.title === expected1.title, `held=${!!held} after.title=${after.title}`);

    // S8: /api/subagent-messages answers 404 -> error line.
    const tab2 = await newTab(`http://${HOST}:${HUB_PORT}/`);
    await sleep(6000);
    tab2.on("Fetch.requestPaused", (p) => {
      tab2.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 404, responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from('{"error":"Subagent transcript not found"}').toString("base64") });
    });
    await tab2.send("Fetch.enable", { patterns: [{ urlPattern: "*subagent-messages*", requestStage: "Request" }] });
    await tab2.evalPage(`openView("call_seq-0");`);
    const v = await tab2.evalPage("return await readView();");
    await tab2.send("Fetch.disable");
    await tab2.close();
    log(label, "S8:", JSON.stringify(v));
    check(`${label} S8 404 shows an error line in the view`, v.shown && /Could not load the subagent transcript: subagent messages 404/.test(v.status || ""), `status=${v.status}`);

    // The bridge endpoint itself, read-only on the shadow bridge.
    const r = await fetch(bridgeUrl(s, "/api/subagent-messages?toolCallId=call_seq&index=1"));
    const j = await r.json();
    check(`${label} M4 serves the stored transcript (with FINAL)`, r.status === 200 && j.messages?.length === STEPS + 1 && j.messages.at(-1).content[0].text === "FINAL seq-B", `status=${r.status} n=${j.messages?.length}`);
  }

  release(s, "hold");
  let idle = false;
  for (let i = 0; i < 60 && !idle; i++) { await sleep(500); idle = !(await (await fetch(bridgeUrl(s, "/api/status"))).json()).busy; }
  check(`${label} seq: the turn ended`, idle);
  out.historyDone = (await historyBytes(s)).bytes;
  log(label, `history after the turn: ${MB(out.historyDone)}`);
  await live.close();
  await stopSession(s);
  return out;
}

// ── Fixture "sib" ───────────────────────────────────────────────────

async function runSib(label, build, hubRoot, isCand) {
  log(`=== ${label}: fixture sib ===`);
  const s = await startSession(`${label}-sib`, build);
  startHub(hubRoot, s.iso);
  await sleep(1800);
  const out = {};
  const live = await sendFromLiveTab("sib");
  check(`${label} sib: both subagent calls ran`, (await waitFile(s, "updated-fast")) && (await waitFile(s, "updated-slow")));
  release(s, "fast");
  check(`${label} sib: fast finished`, await waitFile(s, "ended-fast"));
  await sleep(800);
  const hist = await historyBytes(s);
  out.historySib = hist.bytes;
  check(`${label} S4 fast's toolResult is not persisted yet (sibling still running)`, !hist.history.some((e) => e.role === "toolResult"), `roles=${hist.history.map((e) => e.role).join(",")}`);
  out.replaySib = await measureReplay(s.disc.port);
  log(label, `history (fast done, slow running): ${MB(out.historySib)}; replay:`, JSON.stringify(out.replaySib));
  out.liveSib = await live.evalPage("return await snapAll();");
  out.lateSib = await lateHubSnapshot();
  log(label, "live:", JSON.stringify(comparable(out.liveSib)));
  const lateIds = Object.keys(out.lateSib.snap);
  check(`${label} S4 late tab: finished + running views`, lateIds.length >= 2 && lateIds.some((id) => out.lateSib.snap[id].final) && lateIds.some((id) => !out.lateSib.snap[id].final) && lateIds.every((id) => out.lateSib.snap[id].steps === STEPS && !out.lateSib.snap[id].status), JSON.stringify(comparable(out.lateSib.snap)));
  check(`${label} S4 late attach (finished + running siblings): transcripts == live`, sameTranscripts(out.lateSib.snap, out.liveSib));
  if (isCand) {
    check(`${label} S4 late tab fetched only the finished transcripts`, out.lateSib.sam === lateIds.filter((id) => out.lateSib.snap[id].final).length, `fetches=${out.lateSib.sam}`);
    check(`${label} S4 replay: one update (the running call) and slim ends`, out.replaySib.types.tool_execution_update === 1, JSON.stringify(out.replaySib.types));
  }
  release(s, "slow");
  let idle = false;
  for (let i = 0; i < 60 && !idle; i++) { await sleep(500); idle = !(await (await fetch(bridgeUrl(s, "/api/status"))).json()).busy; }
  check(`${label} sib: the turn ended`, idle);
  await live.close();
  await stopSession(s);
  return out;
}

async function runBuild(label, build, hubRoot, isCand) {
  const seq = await runSeq(label, build, hubRoot, isCand);
  for (const p of procs.splice(0)) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(500);
  const sib = await runSib(label, build, hubRoot, isCand);
  for (const p of procs.splice(0)) { try { p.kill("SIGKILL"); } catch {} }
  await sleep(500);
  return { seq, sib };
}

const settingsPath = join(homedir(), ".pi", "agent", "settings.json");
const defaultModel = () => { try { const j = JSON.parse(readFileSync(settingsPath, "utf8")); return `${j.defaultProvider}/${j.defaultModel}`; } catch { return null; } };

async function main() {
  const modelBefore = defaultModel();
  await new Promise((r) => modelServer.listen(MODEL_PORT, HOST, r));
  const baseSrc = baselineSource();
  const only = process.env.ONLY;
  const baseBuild = only === "cand" ? null : buildExtension(baseSrc, "base");
  const candBuild = only === "base" ? null : buildExtension(REPO, "cand");
  const profile = mkdtempSync(join(tmpdir(), "e2e-replay-chrome-"));
  dirs.push(profile);
  chrome = spawn(CHROME, [`--remote-debugging-port=${CDP_PORT}`, "--headless=new", "--no-first-run", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 40; i++) { try { await fetch(`http://${HOST}:${CDP_PORT}/json/version`); break; } catch { await sleep(500); } }

  const base = baseBuild ? await runBuild("baseline(HEAD)", baseBuild, baseSrc, false) : null;
  const cand = candBuild ? await runBuild("candidate(working tree)", candBuild, REPO, true) : null;

  if (base && cand) {
    console.log("\n── bytes (baseline -> candidate) ──");
    const row = (name, b, c) => console.log(`${name}: ${MB(b)} -> ${MB(c)}`);
    row("replay, seq running", base.seq.replayRun.bytes, cand.seq.replayRun.bytes);
    row("replay, seq finished + hold running", base.seq.replayFin.bytes, cand.seq.replayFin.bytes);
    row("replay, sib fast finished + slow running", base.sib.replaySib.bytes, cand.sib.replaySib.bytes);
    row("history page, seq finished + hold running", base.seq.historyFin, cand.seq.historyFin);
    row("history page, seq turn ended", base.seq.historyDone, cand.seq.historyDone);
    row("history page, sib fast finished (nothing persisted yet)", base.sib.historySib, cand.sib.historySib);
    check("replay of a finished subagent: candidate << baseline", cand.seq.replayFin.bytes * 20 < base.seq.replayFin.bytes, `(${MB(base.seq.replayFin.bytes)} -> ${MB(cand.seq.replayFin.bytes)})`);
    check("history with a finished subagent: candidate << baseline", cand.seq.historyFin * 20 < base.seq.historyFin, `(${MB(base.seq.historyFin)} -> ${MB(cand.seq.historyFin)})`);
    check("replay with one finished + one running sibling: candidate about half of baseline or less", cand.sib.replaySib.bytes * 2 < base.sib.replaySib.bytes * 1.1, `(${MB(base.sib.replaySib.bytes)} -> ${MB(cand.sib.replaySib.bytes)})`);
    check("candidate bridge stays responsive during replays", [cand.seq.replayRun, cand.seq.replayFin, cand.sib.replaySib].every((m) => m.statusFailures === 0 && m.maxStatusMs < 1000), JSON.stringify([cand.seq.replayRun, cand.seq.replayFin, cand.sib.replaySib].map((m) => m.maxStatusMs)));
    check("late-tab views identical to baseline (seq running)", same(cand.seq.lateRun.snap, base.seq.lateRun.snap));
    check("late-tab views identical to baseline (seq finished)", same(cand.seq.lateFin.snap, base.seq.lateFin.snap));
    check("late-tab views identical to baseline (sib)", same(cand.sib.lateSib.snap, base.sib.lateSib.snap));
  }
  const modelAfter = defaultModel();
  check("default model in settings.json unchanged", modelBefore === modelAfter, `${modelBefore} -> ${modelAfter}`);
}

function cleanup() {
  for (const g of groups) { try { process.kill(-g, "SIGKILL"); } catch {} }
  for (const p of procs) { try { p.kill("SIGKILL"); } catch {} }
  try { chrome?.kill("SIGKILL"); } catch {}
  try { modelServer.close(); } catch {}
  for (const f of sessionFiles) {
    try { unlinkSync(f); log("deleted session file", f); } catch {}
  }
  // Only the session directories of this run's own throwaway cwds.
  for (const d of new Set([...projectDirs, ...sessionFiles.map((f) => dirname(f))])) {
    try {
      for (const f of readdirSync(d)) if (f.endsWith(".jsonl")) { unlinkSync(join(d, f)); log("deleted session file", join(basename(d), f)); }
      if (readdirSync(d).length === 0) { rmdirSync(d); log("removed empty project dir", basename(d)); }
    } catch {}
  }
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}
process.on("SIGINT", () => { cleanup(); process.exit(130); });
try { await main(); } catch (e) { console.error(e); failed = true; } finally { cleanup(); }
console.log(failed ? "VERDICT: RED" : "VERDICT: GREEN");
process.exit(failed ? 1 : 0);
