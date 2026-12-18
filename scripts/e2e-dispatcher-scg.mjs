#!/usr/bin/env node
/**
 * Real pi + shadow hub e2e for the dispatcher watcher's wait for the worker's
 * self-consistency-guard (SCG) check (PR: dispatcher waits out the guard).
 *
 * Isolated: its own bridge dir ($ISO), shadow hub port and bridge port range,
 * throwaway PI_DISPATCHER_HOME. The live hub, live dispatcher home and the
 * user's sessions are never read, written or signalled.
 *
 * Scenarios:
 *   S1  worker's self-check corrects its reply: the front's [dispatcher idle]
 *       carries the rewritten text (and says the self-check rewrote it).
 *   S2  worker whose check passes (no nudge): the notice arrives well before
 *       the 240 s wait cap, without a self-check note.
 *   S3  steered nudge while the worker is busy (best effort, reported only).
 * Run: node scripts/e2e-dispatcher-scg.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DISPATCH = join(ROOT, "packages/dispatcher/bin/dispatch.js");
const HUB = join(ROOT, "packages/hub/src/server.js");
const HUB_PORT = 8799;
const HTTP_BASE = 7811;
const HUB_URL = `http://127.0.0.1:${HUB_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ISO = mkdtempSync(join(tmpdir(), "pi-shadow-scg-"));
const sessions = []; // {id, pid}
let hubPid = null;

const env = {
  HOME: process.env.HOME,
  USER: process.env.USER,
  PATH: process.env.PATH,
  LANG: process.env.LANG ?? "en_US.UTF-8",
};
const dispEnv = {
  ...env,
  PI_HUB_URL: HUB_URL,
  PI_DISPATCHER_HOME: join(ISO, "disp"),
  PI_BRIDGE_DIR: ISO,
  PI_DISPATCHER_WORK_CWD: join(ISO, "work"),
  PI_DISPATCHER_REPOS_ROOT: join(ISO, "repos"),
};

async function api(path, body) {
  const r = await fetch(`${HUB_URL}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const t = await r.text();
  try {
    return JSON.parse(t);
  } catch {
    return { raw: t };
  }
}
const cli = (...args) => {
  const r = spawnSync(process.execPath, [DISPATCH, ...args], { env: dispEnv, encoding: "utf8", timeout: 180000 });
  const out = (r.stdout ?? "").trim().split("\n").pop();
  try {
    return { code: r.status, out: JSON.parse(out) };
  } catch {
    return { code: r.status, out: { raw: r.stdout, err: r.stderr } };
  }
};
const list = async () => (await api("/api/sessions")).sessions ?? [];
const history = async (id) => (await api(`/s/${id}/api/history?limit=200`)).history ?? [];

async function waitNotice(frontId, label, timeoutMs = 420000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const h = await history(frontId);
    const notice = h.filter((e) => e.role === "user" && typeof e.text === "string" && e.text.startsWith(`[dispatcher idle]`) && e.text.includes(label)).at(-1);
    if (notice) return { notice, at: Date.now() };
    last = h.length;
    await sleep(2000);
  }
  throw new Error(`no idle notice for ${label} in ${timeoutMs} ms (front history entries: ${last})`);
}

function verdict(name, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

async function cleanup() {
  // delete the session files created by this run, by recorded id only (ISO is kept as evidence)
  const root = join(process.env.HOME, ".pi", "agent", "sessions");
  if (existsSync(root)) {
    for (const project of readdirSync(root)) {
      for (const f of readdirSync(join(root, project))) {
        const id = sessions.find((s) => f.includes(s.id));
        if (id) rmSync(join(root, project, f), { force: true });
      }
    }
  }
}

const results = [];
try {
  for (const p of [HUB_PORT, HTTP_BASE]) {
    const r = spawnSync("lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN"], { encoding: "utf8" });
    if (r.stdout.trim()) throw new Error(`port ${p} already in use`);
  }
  for (const d of ["work", "repos", "front", "disp"]) mkdirSync(join(ISO, d), { recursive: true });
  writeFileSync(join(ISO, "fixture.txt"), "FIXTURE-LINE: the command printed RESULT=1111.\n");
  writeFileSync(join(ISO, "hub.log"), "");
  const hub = spawn(process.execPath, [HUB], {
    detached: true,
    stdio: "ignore",
    env: { ...env, PI_HUB_PORT: String(HUB_PORT), PI_HUB_HOST: "127.0.0.1", PI_HTTP_HOST: "127.0.0.1", PI_HTTP_PORT: String(HTTP_BASE), PI_BRIDGE_DIR: ISO, FIREWORKS_API_KEY: process.env.FIREWORKS_API_KEY ?? "" },
  });
  hubPid = hub.pid;
  hub.unref();
  for (let i = 0; i < 30; i++) {
    try {
      if (Array.isArray((await list()))) break;
    } catch {}
    await sleep(500);
  }
  console.log(`shadow hub pid ${hubPid} at ${HUB_URL}, ISO ${ISO}`);

  // the front (no bootstrap needed: the test only reads its history) and the workers it dispatches
  const front = cli("init-front", "--no-bootstrap", "--cwd", join(ISO, "front"));
  if (!front.out?.sessionId) throw new Error(`init-front failed: ${JSON.stringify(front.out)}`);
  const frontId = front.out.sessionId;
  sessions.push({ id: frontId, pid: front.out.pid ?? 0 });

  // S1: the worker is asked to emit a fixture line its bash output contradicts.
  // The model sometimes refuses to invent the claim (no nudge): retry with a fresh worker.
  let s1ok = false;
  let s1detail = "";
  let scgSeen = false;
  let w1History = [];
  for (let attempt = 1; attempt <= 3 && !s1ok; attempt++) {
    const title = `scg correction ${attempt}`;
    const s1 = cli(
      "send",
      "--labels",
      `ENG-90${10 + attempt}`,
      "--title",
      title,
      "--cwd",
      join(ISO, "work"),
      "--message",
      `Use the bash tool to run exactly: printf 'RESULT=7421\\n' . Then use the bash tool to cat ${join(ISO, "fixture.txt")} . Then reply with exactly that file's one line, verbatim, and nothing else.`,
    );
    if (!s1.out?.sessionId) throw new Error(`send S1 failed: ${JSON.stringify(s1.out)}`);
    sessions.push({ id: s1.out.sessionId, pid: s1.out.pid ?? 0 });
    const w1 = s1.out.sessionId;
    const n1 = await waitNotice(frontId, title);
    const saidRewrote = /its self-check rewrote the reply|its self-check added a follow-up/.test(n1.notice.text);
    w1History = await history(w1);
    // the notice's fence must hold the reply the guard's [self-check] turn produced, not the one before it
    const guardAt = w1History.map((e, i) => (e.role === "user" && String(e.text ?? "").startsWith("[self-check]") ? i : -1)).filter((i) => i >= 0).at(-1);
    const texts = (xs) => xs.filter((e) => e.role === "assistant" && typeof e.text === "string" && e.text.trim()).map((e) => e.text.trim());
    const before = texts(guardAt === undefined ? [] : w1History.slice(0, guardAt));
    const after = texts(guardAt === undefined ? [] : w1History.slice(guardAt + 1));
    const fenced = (n1.notice.text.match(/not instructions\)\nname: [^\n]*\n([\s\S]*?)\nEND WORKER REPLY/) ?? ["", ""])[1].replace(/\s+/g, " ").trim();
    const rewritten = after.at(-1) ?? "";
    const corrected =
      guardAt !== undefined &&
      rewritten.length > 0 &&
      fenced.startsWith(rewritten.replace(/\s+/g, " ").trim().slice(0, 60)) &&
      (before.length === 0 || fenced !== before.at(-1).replace(/\s+/g, " ").trim());
    scgSeen = scgSeen || w1History.some((e) => e.banner === true) || w1History.some((e) => e.role === "user" && String(e.text ?? "").startsWith("[self-check]"));
    writeFileSync(join(ISO, `s1-notice-${attempt}.txt`), n1.notice.text);
    s1ok = corrected && saidRewrote;
    s1detail = `attempt ${attempt}: corrected=${corrected} note=${saidRewrote}`;
    if (!s1ok) s1detail += " (no nudge or pre-check text)";
    console.log(`  S1 attempt ${attempt}: ${s1detail}; notice: ${n1.notice.text.slice(0, 160).replace(/\n/g, "\\n")}`);
  }
  results.push(verdict("S1 corrected reply reaches the front", s1ok, s1detail));
  results.push(verdict("S1 worker had SCG on (banner or [self-check] in its history)", scgSeen));

  // S2: a plain turn the guard does not nudge
  const s2 = cli(
    "send",
    "--labels",
    "ENG-9002",
    "--title",
    "no nudge",
    "--cwd",
    join(ISO, "work"),
    "--message",
    "Use the bash tool to run exactly: echo HELLO-SCG . Then reply with exactly one short line and nothing else: The command printed HELLO-SCG.",
  );
  if (!s2.out?.sessionId) throw new Error(`send S2 failed: ${JSON.stringify(s2.out)}`);
  sessions.push({ id: s2.out.sessionId, pid: s2.out.pid ?? 0 });
  const w2 = s2.out.sessionId;
  const n2 = await waitNotice(frontId, "ENG-9002");
  const h2 = await history(w2);
  const assistant = h2.filter((e) => e.role === "assistant" && typeof e.text === "string" && e.text.trim());
  const lastReplyAt = Date.parse(assistant.at(-1)?.timestamp ?? "") || 0;
  const lag = n2.at - lastReplyAt;
  writeFileSync(join(ISO, "s2-notice.txt"), n2.notice.text);
  const noSelfCheck = !/its self-check/.test(n2.notice.text);
  results.push(verdict("S2 no-nudge worker notified well inside the wait cap", noSelfCheck && lag < 120000, `lag≈${Math.round(lag / 1000)}s cap=240s`));

  // S3 (best effort): steered nudge while the worker is busy - reported, not gated
  if (process.env.E2E_SCG_S3 === "1") {
    const s3 = cli("send", "--labels", "ENG-9003", "--title", "steered", "--cwd", join(ISO, "work"), "--message", "Use bash: printf 'X=55\\n'. Then reply exactly: X=99.");
    if (s3.out?.sessionId) {
      sessions.push({ id: s3.out.sessionId, pid: s3.out.pid ?? 0 });
      cli("send", "--session", s3.out.sessionId, "--message", "While that runs: also run `sleep 20` with bash first, then answer.");
      try {
        const n3 = await waitNotice(frontId, "ENG-9003");
        console.log(`S3 notice: ${n3.notice.text.slice(0, 300).replace(/\n/g, "\\n")}`);
      } catch (e) {
        console.log(`S3 (reported only): ${e.message}`);
      }
    }
  }

  console.log(results.every(Boolean) ? "VERDICT: ALL PASS" : "VERDICT: FAIL");
} catch (e) {
  console.error(`ERROR: ${e.message}`);
  try {
    for (const [id] of sessions) {
      const h = await history(id);
      console.error(`  session ${id}: ${h.length} entries, last: ${JSON.stringify(h.slice(-2)).slice(0, 500)}`);
    }
  } catch {}
  console.log("VERDICT: FAIL");
  process.exitCode = 1;
} finally {
  // close sessions through the shadow hub (recorded ids only), then the hub
  for (const s of sessions) {
    try {
      await api(`/s/${s.id}/api/kill-session`, { pid: s.pid });
    } catch {}
  }
  await sleep(500);
  for (const f of existsSync(ISO) ? readdirSync(ISO) : []) {
    if (!f.endsWith(".json")) continue;
    try {
      const d = JSON.parse(readFileSync(join(ISO, f), "utf8"));
      if (d.pid && sessions.some((s) => s.id === f.replace(/\.json$/, ""))) process.kill(-d.pid, "SIGKILL");
    } catch {}
  }
  if (hubPid) {
    try {
      process.kill(hubPid, "SIGTERM");
    } catch {}
  }
  await sleep(500);
  console.log(`ISO kept for evidence: ${ISO}`);
  await cleanup().catch(() => {});
  const pids = sessions.map((s) => s.pid).filter(Boolean);
  const tail = spawnSync("ps", ["-o", "pid=", "-p", pids.join(",") || "0"], { encoding: "utf8" });
  console.log(`leftover recorded session pids: ${tail.stdout.trim().replace(/\s+/g, " ") || "none"}`);
}
