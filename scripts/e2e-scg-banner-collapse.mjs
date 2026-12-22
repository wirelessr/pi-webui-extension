#!/usr/bin/env node
/**
 * Real end-to-end for the rendered-view collapse of self-consistency-guard
 * banners: a grey "checking" banner is hidden once a decision banner for the
 * same check (snapshot id, else leaf) is rendered; wait-promise banners never
 * hide it. The bridge API keeps every entry.
 *
 * Real pi (`--mode rpc`) + the working-tree extension (built flat, like a
 * deploy) + a throwaway fixture extension that appends scg-status entries on
 * command + the working-tree hub + headless Chrome.
 *
 * Isolated per .pi/skills/pi-webui-shadow/SKILL.md: own $ISO (bridge dir,
 * build, cwd, Chrome profile, logs), shadow hub on 127.0.0.1:8798, bridge range
 * from 7841, CDP 9227 (all proven free with lsof first), isolated ZDOTDIR,
 * env -i style environment. Processes are killed by recorded pid / process
 * group only; session files are deleted only by the recorded session id.
 * No model is prompted.
 *
 * Prints PASS/FAIL lines and a VERDICT, exits non-zero on failure.
 * Usage (from the repo root): node scripts/e2e-scg-banner-collapse.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HUB_PORT = 8798;
const HTTP_BASE = 7841;
const CDP_PORT = 9227;
const HUB_URL = `http://127.0.0.1:${HUB_PORT}`;
const HOME = process.env.HOME;
const ISO = realpathSync(mkdtempSync("/tmp/pi-shadow-scgcollapse-"));
const EXT = join(ISO, "ext");
const WORK = join(ISO, "work");
const ZDOT = join(ISO, "zdot");
const FIXTURE = join(ISO, "fixture-ext.ts");
const FIXTURE_CMD = join(ISO, "fixture-cmd");
const SEED = join(ISO, "seed.jsonl");
const SESSION_ID = randomUUID();
const FILLER_OLD = 60; // turns before the L6 checking banner (older page)
const L6_TOOL_PAIRS = 20; // a long "after L6" turn, so the newer page's turn-aligned start lands on its user entry
const FILLER_NEW = 80; // turns between L6 final and the L1..L4 scenarios (newer page)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rec = { piPgid: null, hubPid: null, chromePgid: null, bridgePort: null };
let failed = false;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`);
  if (!ok) failed = true;
  return ok;
};

for (const d of [EXT, WORK, ZDOT]) mkdirSync(d, { recursive: true });
writeFileSync(join(ZDOT, ".zshenv"), "");
const base = { HOME, USER: process.env.USER, PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8", ZDOTDIR: ZDOT };
const sessEnv = { ...base, PI_BRIDGE_DIR: ISO, PI_HTTP_HOST: "127.0.0.1", PI_HTTP_PORT: String(HTTP_BASE) };
const hubEnv = { ...sessEnv, PI_HUB_PORT: String(HUB_PORT), PI_HUB_HOST: "127.0.0.1" };

const listening = (port) => spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.trim();

// ── seed session ────────────────────────────────────

function seedSession() {
  const lines = [{ type: "session", version: 3, id: SESSION_ID, timestamp: new Date().toISOString(), cwd: WORK }];
  let parent = null;
  let n = 0;
  const push = (entry) => {
    const id = (++n).toString(16).padStart(8, "0");
    lines.push({ ...entry, id, parentId: parent, timestamp: new Date().toISOString() });
    parent = id;
  };
  const ts = Date.now();
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const turn = (tag) => {
    push({ type: "message", message: { role: "user", content: [{ type: "text", text: `question ${tag}` }], timestamp: ts } });
    push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `answer ${tag}` }], api: "x", provider: "fireworks", model: "m", usage, stopReason: "stop", timestamp: ts } });
  };
  // snapshot_id always differs from leaf_for, so a leafFor-keyed collapse cannot pass by accident.
  const banner = (state, leafFor, label, snapshotId = `S-${leafFor}`) => push({ type: "custom", customType: "scg-status", data: { state, label, leaf_for: leafFor, snapshot_id: snapshotId } });

  for (let i = 0; i < FILLER_OLD; i++) turn(`old ${i}`);
  turn("L6");
  banner("grey", "L6", "checking L6");
  // The newer page (limit 200, aligned back to a user entry) starts at this user entry:
  // the entries after checking L6 up to the next user are one turn of 2*L6_TOOL_PAIRS+3.
  push({ type: "message", message: { role: "user", content: [{ type: "text", text: "question after L6" }], timestamp: ts } });
  for (let i = 0; i < L6_TOOL_PAIRS; i++) {
    push({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `call_l6_${i}`, name: "bash", arguments: { command: `echo ${i}` } }], api: "x", provider: "fireworks", model: "m", usage, stopReason: "toolUse", timestamp: ts } });
    push({ type: "message", message: { role: "toolResult", toolCallId: `call_l6_${i}`, toolName: "bash", content: [{ type: "text", text: `out ${i}` }], isError: false, timestamp: ts } });
  }
  push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "answer after L6" }], api: "x", provider: "fireworks", model: "m", usage, stopReason: "stop", timestamp: ts } });
  banner("yellow", "L6", "verified L6 final");
  for (let i = 0; i < FILLER_NEW; i++) turn(`new ${i}`);
  turn("L1");
  banner("grey", "L1", "checking L1");
  banner("yellow", "L1", "verified L1 final");
  turn("L2");
  banner("grey", "L2", "checking L2");
  turn("L3");
  banner("grey", "L3", "checking L3");
  banner("red", "L3", "promised to wait, no wake-me: nudge sent L3");
  turn("L4");
  banner("red", "L4", "contradiction found, nudge sent: L4 decision");
  turn("L8");
  banner("grey", "L8", "checking L8");
  banner("grey", "L8", "not evaluated: error L8");
  // Same leaf_for, different snapshot_id: two checks of one turn, neither supersedes the other.
  turn("L9");
  banner("grey", "L9", "checking L9 snap S-L9", "S-L9");
  banner("yellow", "L9", "verified L9 snap S-L10 final", "S-L10");
  turn("last");
  writeFileSync(SEED, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}

// ── fixture extension: appends scg-status entries on command ──

function writeFixture() {
  const src = `import { appendFileSync, readFileSync } from "node:fs";
const CMD = ${JSON.stringify(FIXTURE_CMD)};
const LOG = ${JSON.stringify(join(ISO, "fixture.log"))};
export default function fixture(pi) {
  let started = false;
  let last = "";
  pi.on("session_start", () => {
    if (started) return;
    started = true;
    setInterval(() => {
      let s;
      try { s = readFileSync(CMD, "utf8"); } catch { return; }
      if (s === last) return;
      last = s;
      for (const line of s.split("\\n")) {
        // banner <state> <leaf_for> <snapshot_id> <label...>
        const m = line.trim().match(/^banner (\\S+) (\\S+) (\\S+) (.+)$/);
        if (!m) continue;
        try {
          pi.appendEntry("scg-status", { state: m[1], label: m[4], leaf_for: m[2], snapshot_id: m[3] });
          pi.events.emit("scg:status", { rev: Date.now() });
          appendFileSync(LOG, "appended " + line + "\\n");
        } catch (e) {
          appendFileSync(LOG, "error " + line + ": " + (e && e.message) + "\\n");
        }
      }
    }, 100);
  });
}
`;
  writeFileSync(FIXTURE, src);
}

let cmdSeq = 0;
const command = (...lines) => writeFileSync(FIXTURE_CMD, `# ${++cmdSeq}\n${lines.join("\n")}\n`);

// ── expected rendered view, derived from /api/history entries ──

// Restated from the spec, not imported, so the e2e does not share the code under test.
const isBannerE = (e) => e?.role === "system" && e.banner === true;
const keyOf = (e) => e.snapshotId ?? e.leafFor ?? null;
const isCheckingE = (e) => e.level === "grey" && /^checking\b/.test(String(e.text ?? ""));
const isWaitE = (e) => /^promised to wait, no wake-me:/.test(String(e.text ?? ""));
const isDecisionE = (e) => !isCheckingE(e) && !isWaitE(e);
/** Banner texts in order, minus each checking banner with a later decision banner of the same key. */
function expectedBanners(entries) {
  const bs = entries.filter(isBannerE);
  return bs.filter((e, i) => !(isCheckingE(e) && keyOf(e) != null && bs.slice(i + 1).some((d) => isDecisionE(d) && keyOf(d) === keyOf(e)))).map((e) => e.text);
}
const userCount = (entries) => entries.filter((e) => e.role === "user").length;
/** One assistant bubble per turn: a run of assistant entries with content, broken by user or non-banner system entries (banners are deferred past the turn). */
function assistantTurns(entries) {
  let n = 0;
  let open = false;
  for (const e of entries) {
    if (e.role === "user" || (e.role === "system" && !e.banner)) open = false;
    else if (e.role === "assistant" && (e.text || e.thinking || e.toolCalls?.length) && !open) {
      n++;
      open = true;
    }
  }
  return n;
}

// ── CDP ─────────────────────────────────────────────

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
      const k = ++id;
      pending.set(k, res);
      ws.send(JSON.stringify({ id: k, method, params }));
    });
  const evalPage = async (body) => {
    const r = await send("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  return { ws, send, evalPage };
}

function pageView(evalPage) {
  const banners = () => evalPage(`return [...document.querySelectorAll('#messages .scg-banner')].map((e) => e.textContent)`);
  const waitFor = async (pred, ms) => {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < ms) {
      last = await banners();
      if (pred(last)) return { ok: true, last };
      await sleep(500);
    }
    return { ok: false, last };
  };
  const dom = () =>
    evalPage(
      `return { u: document.querySelectorAll('#messages .message.user').length, a: document.querySelectorAll('#messages .message.assistant').length, b: [...document.querySelectorAll('#messages .scg-banner')].map((e) => e.textContent), grey: [...document.querySelectorAll('#messages .scg-banner.scg-grey')].map((e) => e.textContent) }`,
    );
  // The rendered view of `entries` (what the page loaded) must match exactly: same bubbles, banners minus superseded checking.
  const exact = async (label, entries) => {
    const d = await dom();
    const eu = userCount(entries);
    const ea = assistantTurns(entries);
    const eb = expectedBanners(entries);
    check(`${label}: DOM user bubbles == page user entries`, d.u === eu && eu > 50, `(${d.u} vs ${eu})`);
    check(`${label}: DOM assistant bubbles == page assistant turns`, d.a === ea && ea > 50, `(${d.a} vs ${ea})`);
    const firstDiff = eb.findIndex((t, i) => d.b[i] !== t);
    check(`${label}: DOM banner sequence == page banners minus superseded checking`, JSON.stringify(d.b) === JSON.stringify(eb), `(${d.b.length} vs ${eb.length}${JSON.stringify(d.b) === JSON.stringify(eb) ? "" : `, first diff @${firstDiff}: DOM ${JSON.stringify(d.b[firstDiff])} expected ${JSON.stringify(eb[firstDiff])}`})`);
    return d;
  };
  return { banners, waitFor, dom, exact };
}

const has = (list, t) => list.includes(t);
const ofKey = (l, k) => l.filter((t) => new RegExp(`\\b${k}\\b`).test(t));
// Per-key collapse checks shared by the hub view and the direct extension page.
function keyChecks(label, d) {
  check(`${label}: L1 renders only its final banner`, JSON.stringify(ofKey(d.b, "L1")) === JSON.stringify(["verified L1 final"]), JSON.stringify(ofKey(d.b, "L1")));
  check(`${label}: L2 checking (alone) stays visible`, has(d.b, "checking L2"));
  // A wait-promise banner is not the check's outcome, so it does not hide "checking".
  check(`${label}: L3 checking and wait both visible (wait does not supersede)`, JSON.stringify(ofKey(d.b, "L3")) === JSON.stringify(["checking L3", "promised to wait, no wake-me: nudge sent L3"]), JSON.stringify(ofKey(d.b, "L3")));
  check(`${label}: L4 decision visible`, has(d.b, "contradiction found, nudge sent: L4 decision"));
  check(`${label}: L8 grey "not evaluated" decision visible (grey), its checking hidden`, JSON.stringify(ofKey(d.b, "L8")) === JSON.stringify(["not evaluated: error L8"]) && has(d.grey, "not evaluated: error L8"), JSON.stringify(ofKey(d.b, "L8")));
  // Keyed by snapshotId: same leafFor L9, snapshots S-L9 vs S-L10, so neither hides the other.
  check(`${label}: L9 checking (S-L9) and final (S-L10) both visible`, JSON.stringify(ofKey(d.b, "L9")) === JSON.stringify(["checking L9 snap S-L9", "verified L9 snap S-L10 final"]), JSON.stringify(ofKey(d.b, "L9")));
}

// ── cleanup ─────────────────────────────────────────

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const groupMembers = (pgid) => spawnSync("ps", ["-o", "pid=", "-g", String(pgid)], { encoding: "utf8" }).stdout.trim().replace(/\s+/g, " ");

async function cleanup() {
  if (rec.piPgid && rec.bridgePort) {
    try {
      await fetch(`http://127.0.0.1:${rec.bridgePort}/api/kill-session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pid: rec.piPgid }), signal: AbortSignal.timeout(3000) });
    } catch {}
  }
  if (rec.chromePgid) {
    try {
      process.kill(-rec.chromePgid, "SIGTERM");
    } catch {}
  }
  if (rec.hubPid) {
    try {
      process.kill(rec.hubPid, "SIGTERM");
    } catch {}
  }
  await sleep(1500);
  for (const pgid of [rec.piPgid, rec.chromePgid]) {
    if (!pgid) continue;
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {}
  }
  if (rec.hubPid && alive(rec.hubPid)) {
    try {
      process.kill(rec.hubPid, "SIGKILL");
    } catch {}
  }
  await sleep(300);
  for (const f of [`${SESSION_ID}.json`, `${SESSION_ID}.json.recovering`]) rmSync(join(ISO, f), { force: true });

  // Session files outside $ISO, by the recorded id only (pi writes to --session seed.jsonl in $ISO; this is a guard).
  const root = join(HOME, ".pi", "agent", "sessions");
  const found = spawnSync("find", [root, "-name", `*${SESSION_ID}*.jsonl`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
  for (const f of found) {
    console.log(`cleanup: deleting session file ${f}`);
    rmSync(f, { force: true });
  }
  // Large, regenerable dirs under $ISO; logs, seed and fixture are kept as evidence.
  for (const d of [EXT, join(ISO, "chrome-profile")]) rmSync(d, { recursive: true, force: true });

  const left = [];
  for (const pid of [rec.piPgid, rec.hubPid, rec.chromePgid].filter(Boolean)) if (alive(pid)) left.push(pid);
  for (const pgid of [rec.piPgid, rec.chromePgid].filter(Boolean)) {
    const m = groupMembers(pgid);
    if (m) left.push(`group ${pgid}: ${m}`);
  }
  for (const p of [HUB_PORT, CDP_PORT, rec.bridgePort].filter(Boolean)) if (listening(p)) left.push(`port ${p} listening`);
  if (existsSync(join(ISO, `${SESSION_ID}.json`)) || existsSync(join(ISO, `${SESSION_ID}.json.recovering`))) left.push("discovery file left");
  console.log(`cleanup: recorded pi pgid ${rec.piPgid}, hub pid ${rec.hubPid}, chrome pgid ${rec.chromePgid}; left: ${left.length ? left.join(", ") : "none"}`);
  if (left.length) failed = true;
}

// ── main ────────────────────────────────────────────

async function main() {
  for (const p of [HUB_PORT, CDP_PORT, HTTP_BASE, HTTP_BASE + 1, HTTP_BASE + 2]) {
    if (listening(p)) throw new Error(`port ${p} already in use`);
  }
  console.log(`ISO ${ISO}, session ${SESSION_ID}`);

  seedSession();
  writeFixture();

  const b = spawnSync(process.execPath, ["scripts/build-dist.mjs", "0.0.0-shadow", EXT], { cwd: REPO, encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build-dist failed: ${b.stderr?.slice(-500)}`);
  const inst = spawnSync("npm", ["install", "--omit=dev"], { cwd: EXT, encoding: "utf8" });
  if (inst.status !== 0) throw new Error(`npm install failed: ${inst.stderr?.slice(-500)}`);

  // zsh -c like real sessions (ZDOTDIR applies); detached so the shell leads the group.
  const piCmd = `tail -f /dev/null | pi --no-extensions -e '${EXT}/index.ts' -e '${FIXTURE}' --mode rpc --session '${SEED}' > /dev/null 2>> '${ISO}/pi.log'`;
  const pi = spawn("zsh", ["-c", piCmd], { cwd: WORK, env: sessEnv, detached: true, stdio: "ignore" });
  rec.piPgid = pi.pid;
  pi.unref();

  const disc = join(ISO, `${SESSION_ID}.json`);
  for (let i = 0; i < 60 && !rec.bridgePort; i++) {
    await sleep(500);
    try {
      const d = JSON.parse(readFileSync(disc, "utf8"));
      const piGroup = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(d.piPid)], { encoding: "utf8" }).stdout.trim());
      if (d.port && (d.pid === rec.piPgid || piGroup === rec.piPgid)) rec.bridgePort = d.port;
    } catch {}
  }
  const stray = readdirSync(ISO).filter((f) => f.endsWith(".json") && f !== `${SESSION_ID}.json` && !f.startsWith("hub"));
  if (stray.length) throw new Error(`unexpected discovery files in ISO: ${stray.join(", ")}`);
  if (!rec.bridgePort) throw new Error(`session never came up; pi.log:\n${existsSync(join(ISO, "pi.log")) ? readFileSync(join(ISO, "pi.log"), "utf8").slice(-800) : "(none)"}`);
  if (rec.bridgePort < HTTP_BASE || rec.bridgePort > HTTP_BASE + 20) throw new Error(`bridge port ${rec.bridgePort} outside the shadow range`);
  console.log(`pi pgid ${rec.piPgid}, bridge 127.0.0.1:${rec.bridgePort}`);
  const bridge = (path) => fetch(`http://127.0.0.1:${rec.bridgePort}${path}`).then((r) => r.json());

  // ── bridge: API unchanged, page split precondition ──
  const page = await bridge("/api/history?limit=200&align=turn");
  const l1 = page.history.filter((e) => e.banner && e.leafFor === "L1");
  check("bridge: /api/history keeps both L1 banner entries", l1.length === 2 && l1.some((e) => e.text === "checking L1") && l1.some((e) => e.text === "verified L1 final"), `(${l1.map((e) => e.text).join(" | ")})`);
  check("bridge: banner entries carry snapshotId (distinct from leafFor)", l1.every((e) => e.snapshotId === "S-L1" && e.leafFor === "L1"));
  const l9 = page.history.filter((e) => e.banner && e.leafFor === "L9");
  check("bridge: L9 pair shares leafFor, differs in snapshotId", JSON.stringify(l9.map((e) => e.snapshotId)) === JSON.stringify(["S-L9", "S-L10"]), JSON.stringify(l9.map((e) => e.snapshotId)));
  const finalL6 = page.history.findIndex((e) => e.banner && e.text === "verified L6 final");
  const prev = await bridge(`/api/history?limit=200&align=turn&before=${page.start}`);
  const checkL6 = prev.history.findIndex((e) => e.banner && e.text === "checking L6");
  const split = finalL6 >= 0 && checkL6 >= 0 && prev.start + checkL6 < page.start && !page.history.some((e) => e.text === "checking L6");
  if (!check("precondition: checking L6 in the older page, final L6 in the newer page", split, `(start ${page.start}, checking L6 @${checkL6 >= 0 ? prev.start + checkL6 : "?"}, final L6 @${finalL6 >= 0 ? page.start + finalL6 : "?"})`)) {
    throw new Error("page split precondition failed");
  }

  // ── shadow hub ──
  const hub = spawn("/bin/sh", ["-c", `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(REPO, "packages/hub/src/server.js"))} >> ${JSON.stringify(join(ISO, "hub.log"))} 2>&1`], { cwd: REPO, detached: true, stdio: "ignore", env: hubEnv });
  rec.hubPid = hub.pid;
  hub.unref();
  let sessionsOk = false;
  for (let i = 0; i < 30 && !sessionsOk; i++) {
    await sleep(500);
    try {
      const s = await (await fetch(`${HUB_URL}/api/sessions`)).json();
      sessionsOk = Array.isArray(s.sessions) && s.sessions.some((x) => x.sessionId === SESSION_ID);
    } catch {}
  }
  if (Number(listening(HUB_PORT)) !== rec.hubPid) throw new Error(`shadow hub not listening as pid ${rec.hubPid} (got ${listening(HUB_PORT) || "nothing"})`);
  if (!sessionsOk) throw new Error("shadow hub does not list the session");
  console.log(`hub pid ${rec.hubPid} at ${HUB_URL}`);

  // ── headless Chrome ──
  const chrome = spawn(CHROME, [`--remote-debugging-port=${CDP_PORT}`, "--headless=new", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${join(ISO, "chrome-profile")}`, `${HUB_URL}/`], { detached: true, stdio: "ignore" });
  rec.chromePgid = chrome.pid;
  chrome.unref();
  let wsUrl;
  for (let i = 0; i < 40 && !wsUrl; i++) {
    await sleep(500);
    try {
      const t = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json()).find((x) => x.type === "page" && x.url.startsWith(HUB_URL));
      wsUrl = t?.webSocketDebuggerUrl;
    } catch {}
  }
  if (!wsUrl) throw new Error("chrome page target not found");
  const { ws, send, evalPage } = await cdpConnect(wsUrl);
  try {
    await send("Runtime.enable");
    await send("Page.enable");
    await evalPage("window.alert = () => {};");

    const { banners, waitFor, exact } = pageView(evalPage);
    const toBottom = () => evalPage(`const c = document.getElementById('chat'); c.scrollTop = c.scrollHeight; await new Promise((r) => setTimeout(r, 400)); return c.scrollHeight - c.scrollTop - c.clientHeight`);
    const toTop = () => evalPage(`const c = document.getElementById('chat'); c.scrollTop = 0; await new Promise((r) => setTimeout(r, 400)); return c.scrollTop`);

    const loaded = await waitFor((l) => has(l, "verified L1 final"), 15000);
    if (!loaded.ok) throw new Error(`hub never rendered the session (banners: ${JSON.stringify(loaded.last)})`);
    const loadedAt = Date.now();
    // `page` is what the hub loaded: nothing was appended since it was fetched.
    const initial = await exact("hub", page.history);
    keyChecks("hub", initial);
    check("hub: L6 final visible in the newer page", has(initial.b, "verified L6 final"));
    check("hub: load-earlier button present", await evalPage(`return !!document.querySelector('#messages > .load-earlier')`));

    // ── load earlier: the older page's checking L6 collapses against the newer page's final ──
    const beforeUsers = initial.u;
    await evalPage(`document.querySelector('#messages > .load-earlier').click()`);
    let afterUsers = beforeUsers;
    for (let i = 0; i < 20 && afterUsers === beforeUsers; i++) {
      await sleep(300);
      afterUsers = await evalPage(`return document.querySelectorAll('#messages .message.user').length`);
    }
    check("load earlier: older page rendered", afterUsers > beforeUsers, `(${beforeUsers} -> ${afterUsers} user bubbles)`);
    const older = await evalPage(`return { u: [...document.querySelectorAll('#messages .message.user')].some((e) => e.textContent === 'question L6'), b: [...document.querySelectorAll('#messages .scg-banner')].map((e) => e.textContent) }`);
    check("load earlier: L6's turn is rendered", older.u);
    check("load earlier: checking L6 hidden, final L6 visible", !has(older.b, "checking L6") && has(older.b, "verified L6 final"), JSON.stringify(ofKey(older.b, "L6")));
    await exact("load earlier", [...prev.history, ...page.history]);

    // ── live: checking L5 appears, then collapses when its final lands ──
    // The page's first 5 s status poll only records historyRev as its baseline (no reload),
    // so a banner appended before it would not show until the next change.
    await sleep(Math.max(0, loadedAt + 6500 - Date.now()));
    await toBottom(); // re-engage follow so the historyRev reload applies instead of deferring
    command("banner grey L5 S-L5 checking L5");
    const c5 = await waitFor((l) => has(l, "checking L5"), 20000);
    check("live: checking L5 visible while it is the only L5 banner", c5.ok, JSON.stringify(ofKey(c5.last, "L5")));
    await toBottom();
    command("banner yellow L5 S-L5 verified L5 final");
    const f5 = await waitFor((l) => has(l, "verified L5 final"), 20000);
    check("live: final L5 visible, checking L5 gone", f5.ok && !has(f5.last, "checking L5"), JSON.stringify(ofKey(f5.last, "L5")));
    check("live: the full-replace reload kept the other collapses", JSON.stringify(ofKey(f5.last, "L1")) === JSON.stringify(["verified L1 final"]) && has(f5.last, "checking L2"));

    // ── deferred rebuild: banners land while the reader is scrolled up, applied on return ──
    const revBefore = (await bridge("/api/status")).historyRev;
    await toTop();
    command("banner grey L7 S-L7 checking L7", "banner yellow L7 S-L7 verified L7 final");
    for (let i = 0; i < 40 && (await bridge("/api/status")).historyRev === revBefore; i++) await sleep(250);
    await sleep(7000); // at least one 5 s poll sees the new rev while disengaged
    const held = await banners();
    check("deferred: nothing redrawn while scrolled up", ofKey(held, "L7").length === 0, JSON.stringify(ofKey(held, "L7")));
    await toBottom();
    const f7 = await waitFor((l) => has(l, "verified L7 final"), 15000);
    check("deferred: on return, final L7 visible and checking L7 hidden", f7.ok && !has(f7.last, "checking L7"), JSON.stringify(ofKey(f7.last, "L7")));

    const after = await bridge("/api/history?limit=200&align=turn");
    check("bridge: API still has every live banner (L5 x2, L7 x2)", ["L5", "L7"].every((k) => after.history.filter((e) => e.banner && e.leafFor === k).length === 2));
  } finally {
    ws.close();
  }

  // ── the direct extension page (bridge port, no hub) renders the same collapse ──
  const extUrl = `http://127.0.0.1:${rec.bridgePort}/`;
  const target = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${extUrl}`, { method: "PUT" })).json();
  if (!target?.webSocketDebuggerUrl) throw new Error(`could not open a tab at ${extUrl}: ${JSON.stringify(target)}`);
  const tab = await cdpConnect(target.webSocketDebuggerUrl);
  try {
    await tab.send("Runtime.enable");
    await tab.send("Page.enable");
    const view = pageView(tab.evalPage);
    const loaded = await view.waitFor((l) => has(l, "verified L7 final"), 15000);
    if (!loaded.ok) throw new Error(`extension page never rendered the session (banners: ${JSON.stringify(loaded.last)})`);
    await tab.evalPage("window.alert = () => {};");
    const extPage = await bridge("/api/history?limit=200&align=turn");
    const d = await view.exact("extension page", extPage.history);
    keyChecks("extension page", d);
    check("extension page: live L5/L7 render their final only", JSON.stringify(ofKey(d.b, "L5")) === JSON.stringify(["verified L5 final"]) && JSON.stringify(ofKey(d.b, "L7")) === JSON.stringify(["verified L7 final"]), JSON.stringify([...ofKey(d.b, "L5"), ...ofKey(d.b, "L7")]));
  } finally {
    tab.ws.close();
  }
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, async () => {
    await cleanup();
    process.exit(130);
  });
}
try {
  await main();
} catch (e) {
  console.error(`FAIL harness error: ${e.stack || e.message}`);
  failed = true;
} finally {
  await cleanup();
  console.log(failed ? "VERDICT: FAIL" : "VERDICT: ALL PASS");
  console.log(`ISO kept for evidence: ${ISO}`);
  process.exit(failed ? 1 : 0);
}
