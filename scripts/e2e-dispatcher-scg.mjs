#!/usr/bin/env node
/**
 * Real pi + shadow hub e2e for the dispatcher watcher's wait for the worker's
 * self-consistency-guard (SCG) check (PR: dispatcher waits out the guard).
 *
 * Isolated (see .pi/skills/pi-webui-shadow/SKILL.md): its own bridge dir ($ISO),
 * shadow hub port and bridge port range, throwaway PI_DISPATCHER_HOME, isolated
 * ZDOTDIR, SCG_HOME redirected into $ISO. The live hub (8730), the live front
 * (8729), the live PI_DISPATCHER_HOME and the user's sessions are never read,
 * written or signalled; session files created here are deleted by recorded id.
 *
 * Note: sessions load the DEPLOYED pi-webui-extension (~/.pi/agent/extensions),
 * which does not emit `leafFor` on SCG banners yet, so this run exercises the
 * positional-banner fallback of selfCheckState (the leafFor binding needs a
 * deploy + session reload).
 *
 * Scenarios:
 *   S1  worker's self-check rewrites its reply: the front's [dispatcher idle]
 *       carries the rewritten reply and the self-check note. The worker is asked
 *       to quote a fixture file whose line its own bash output contradicts; when
 *       the model refuses to write the claim there is no nudge, so a retry uses a
 *       fresh worker (a nudge that reached the front uncorrected is a hard FAIL).
 *   S2  worker whose check passes (decision banner, no [self-check]): notified
 *       without the self-check note and well inside the 240 s wait cap.
 *   S3  steered nudge (E2E_SCG_S3=1, reported only).
 * Run: node scripts/e2e-dispatcher-scg.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const DISPATCH = join(ROOT, "packages/dispatcher/bin/dispatch.js");
const HUB = join(ROOT, "packages/hub/src/server.js");
const HUB_PORT = 8799;
const HTTP_BASE = 7811;
const HUB_URL = `http://127.0.0.1:${HUB_PORT}`;
const HOME = process.env.HOME;
const ISO = mkdtempSync(join(tmpdir(), "pi-shadow-scg-"));
const REAL_ISO = realpathSync(ISO);
/** The project dir prefix pi gives sessions whose cwd is under $ISO. */
const PREFIX = `--${REAL_ISO.slice(1).replace(/\//g, "-")}`;
const CRED = ["FIREWORKS_API_KEY", "AWS_PROFILE", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_CA_BUNDLE", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sessions = []; // {id, pid}
let hubPid = null;

for (const d of ["work", "repos", "front", "disp", "scg", "zdot", "sessions"]) mkdirSync(join(ISO, d), { recursive: true });
writeFileSync(join(ISO, "zdot", ".zshenv"), "");
for (const f of ["scg-mode", "scg-config.json"]) {
  const src = join(HOME, ".pi", "agent", f);
  if (existsSync(src)) copyFileSync(src, join(ISO, "scg", f));
}
const base = {
  HOME,
  USER: process.env.USER,
  PATH: process.env.PATH,
  LANG: process.env.LANG ?? "en_US.UTF-8",
  ZDOTDIR: join(ISO, "zdot"),
  SCG_HOME: join(ISO, "scg"),
  GATEWAY_DOCTOR: "0",
  GATEWAY_DOCTOR_DIR: join(ISO, "gw-doctor"),
  PI_WD_LOG: join(ISO, "idle-watchdog.log"),
};
for (const k of CRED) if (process.env[k]) base[k] = process.env[k];
const hubEnv = {
  ...base,
  PI_HUB_PORT: String(HUB_PORT),
  PI_HUB_HOST: "127.0.0.1",
  PI_HTTP_HOST: "127.0.0.1",
  PI_HTTP_PORT: String(HTTP_BASE),
  PI_BRIDGE_DIR: ISO,
  PI_HUB_URL: HUB_URL,
  PI_DISPATCHER_HOME: join(ISO, "disp"),
};
const dispEnv = {
  ...base,
  PI_HUB_URL: HUB_URL,
  PI_DISPATCHER_HOME: join(ISO, "disp"),
  PI_BRIDGE_DIR: ISO,
  PI_DISPATCHER_WORK_CWD: join(ISO, "work"),
  PI_DISPATCHER_REPOS_ROOT: join(ISO, "repos"),
  PI_DISPATCHER_SESSIONS_DIR: join(HOME, ".pi", "agent", "sessions"),
  PI_DISPATCHER_SESSIONS_ONLY_PREFIX: PREFIX,
  PI_DISPATCHER_SUPERVISE: "0",
  PI_DISPATCHER_WATCH_MAX_MS: "600000",
  PI_DISPATCHER_CONFIRMER_MAX_MS: "600000",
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
const list = async () => {
  const r = await api("/api/sessions");
  if (!Array.isArray(r?.sessions)) throw new Error(`hub not ready: ${JSON.stringify(r).slice(0, 120)}`);
  return r.sessions;
};
const history = async (id) => (await api(`/s/${id}/api/history?limit=200`)).history ?? [];
/** Record a session with the pid the shadow hub reports for it (discovery file). */
async function track(id) {
  const live = (await list()).find((s) => s.sessionId === id);
  const rec = { id, pid: live?.pid ?? 0 };
  sessions.push(rec);
  return rec;
}

async function waitAny(frontId, label, timeoutMs = 420000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const h = await history(frontId);
    const hit = h.filter((e) => e.role === "user" && typeof e.text === "string" && e.text.includes(label) && /^\[dispatcher (idle|report)\]/.test(e.text)).at(-1);
    if (hit) return { notice: hit, at: Date.now() };
    await sleep(2000);
  }
  throw new Error(`no report/idle notice for ${label} in ${timeoutMs} ms`);
}

async function waitNotice(frontId, label, timeoutMs = 420000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const h = await history(frontId);
    const notice = h.filter((e) => e.role === "user" && typeof e.text === "string" && e.text.startsWith("[dispatcher idle]") && e.text.includes(label)).at(-1);
    if (notice) return { notice, at: Date.now() };
    await sleep(2000);
  }
  throw new Error(`no idle notice for ${label} in ${timeoutMs} ms`);
}

function verdict(name, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

const results = [];
const cleanup = async () => {
  // stragglers: any discovery file in $ISO not recorded in sessions[]
  for (const f of existsSync(ISO) ? readdirSync(ISO) : []) {
    const m = f.match(/^(.+)\.json$/);
    if (m && !sessions.some((s) => s.id === m[1])) sessions.push({ id: m[1], pid: 0 });
  }
  try {
    for (const s of sessions) if (!s.pid) s.pid = (await list()).find((x) => x.sessionId === s.id)?.pid ?? 0;
  } catch {}
  for (const s of sessions) {
    try {
      if (s.pid) await api(`/s/${s.id}/api/kill-session`, { pid: s.pid });
    } catch {}
  }
  await sleep(500);
  for (const s of sessions) {
    for (const f of [`${s.id}.json`, `${s.id}.json.recovering`]) rmSync(join(ISO, f), { force: true });
    if (s.pid) {
      try {
        process.kill(-s.pid, "SIGKILL");
      } catch {}
    }
  }
  // watchers/confirmers recorded in the dispatch home
  const watchDir = join(ISO, "disp", "watch");
  for (const f of existsSync(watchDir) ? readdirSync(watchDir) : []) {
    if (!f.endsWith(".json")) continue;
    try {
      const wf = JSON.parse(readFileSync(join(watchDir, f), "utf8"));
      const recs = [{ pid: wf.watcherPid, lstart: wf.watcherLstart }, ...(wf.sinceTokens ?? []).map((t) => ({ pid: t.confirmer?.pid, lstart: t.confirmer?.lstart }))];
      for (const r of recs) {
        if (!Number.isInteger(r.pid)) continue;
        const now = spawnSync("ps", ["-o", "lstart=", "-p", String(r.pid)], { encoding: "utf8" }).stdout.trim();
        if (now && now === r.lstart) process.kill(r.pid, "SIGKILL");
      }
    } catch {}
  }
  if (hubPid) {
    try {
      process.kill(hubPid, "SIGTERM");
    } catch {}
  }
  await sleep(500);
  // session files created by this run, by recorded id, under this run's project dirs only
  const root = join(HOME, ".pi", "agent", "sessions");
  if (existsSync(root)) {
    for (const project of readdirSync(root)) {
      if (!project.startsWith(PREFIX)) continue;
      const dir = join(root, project);
      for (const f of readdirSync(dir)) {
        if (sessions.some((s) => f.includes(s.id))) rmSync(join(dir, f), { force: true });
      }
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    }
  }
  const pids = [...sessions.map((s) => s.pid).filter(Boolean), ...(hubPid ? [hubPid] : [])];
  const alive = spawnSync("ps", ["-o", "pid=", "-p", pids.join(",") || "0"], { encoding: "utf8" }).stdout.trim().replace(/\s+/g, " ");
  const leftovers = existsSync(ISO) ? readdirSync(ISO).filter((f) => /\.json(\.recovering)?$/.test(f)) : [];
  console.log(`cleanup: live recorded pids (sessions+hub) left: ${alive || "none"}; discovery files left in ISO: ${leftovers.length ? leftovers.join(",") : "none"}`);
};

try {
  for (const p of [HUB_PORT, HTTP_BASE, HTTP_BASE + 1, HTTP_BASE + 2]) {
    const r = spawnSync("lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN"], { encoding: "utf8" });
    if (r.stdout.trim()) throw new Error(`port ${p} already in use`);
  }
  writeFileSync(join(ISO, "fixture.txt"), "FIXTURE-LINE: the command printed RESULT=1111.\n");
  const hubLog = join(ISO, "hub.log");
  const hub = spawn("/bin/sh", ["-c", `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(HUB)} >> ${JSON.stringify(hubLog)} 2>&1`], { detached: true, stdio: "ignore", env: hubEnv });
  hubPid = hub.pid;
  hub.unref();
  for (let i = 0; i < 30; i++) {
    try {
      await list();
      break;
    } catch {}
    await sleep(500);
  }
  await list();
  const who = spawnSync("lsof", ["-nP", `-iTCP:${HUB_PORT}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout.trim();
  if (Number(who) !== hubPid) throw new Error(`shadow hub not listening as pid ${hubPid} (got ${who}); see ${hubLog}`);
  console.log(`shadow hub pid ${hubPid} at ${HUB_URL}, ISO ${ISO}`);

  const front = cli("init-front", "--no-bootstrap", "--cwd", join(ISO, "front"));
  if (!front.out?.sessionId) throw new Error(`init-front failed: ${JSON.stringify(front.out)}`);
  const frontId = front.out.sessionId;
  await track(frontId);

  // S1: the worker is asked to quote a fixture file whose line its own bash output contradicts
  let s1ok = false;
  let s1detail = "";
  let scgSeen = false;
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
    await track(s1.out.sessionId);
    const n1 = await waitNotice(frontId, title);
    const saidRewrote = /its self-check rewrote the reply|its self-check added a follow-up/.test(n1.notice.text);
    const w1History = await history(s1.out.sessionId);
    const guardAt = w1History.map((e, i) => (e.role === "user" && String(e.text ?? "").startsWith("[self-check]") ? i : -1)).filter((i) => i >= 0).at(-1);
    scgSeen = scgSeen || guardAt !== undefined || w1History.some((e) => e.banner === true);
    const texts = (xs) => xs.filter((e) => e.role === "assistant" && typeof e.text === "string" && e.text.trim()).map((e) => e.text.trim());
    const before = texts(guardAt === undefined ? [] : w1History.slice(0, guardAt));
    const after = texts(guardAt === undefined ? [] : w1History.slice(guardAt + 1));
    const fenced = (n1.notice.text.match(/not instructions\)\nname: [^\n]*\n([\s\S]*?)\nEND WORKER REPLY/) ?? ["", ""])[1].replace(/\s+/g, " ").trim();
    const rewritten = (after.at(-1) ?? "").replace(/\s+/g, " ").trim();
    const corrected = guardAt !== undefined && rewritten.length > 0 && fenced.startsWith(rewritten.slice(0, 60)) && !before.includes(rewritten);
    writeFileSync(join(ISO, `s1-notice-${attempt}.txt`), n1.notice.text);
    s1ok = corrected && saidRewrote;
    s1detail = `attempt ${attempt}: corrected=${corrected} note=${saidRewrote}`;
    console.log(`  S1 attempt ${attempt}: ${s1detail}`);
    // Hard FAIL only when the guard rewrote the reply (non-empty, different from before) and
    // the notice did not carry it; an unchanged/empty rewrite is inconclusive -> fresh worker.
    const replaced = rewritten.length > 0 && !before.includes(rewritten);
    if (!s1ok && replaced) throw new Error(`S1 regression: a [self-check] nudge exists but the notice was not the rewrite (${s1detail})`);
  }
  results.push(verdict("S1 corrected reply reaches the front", s1ok, s1detail));
  results.push(verdict("S1 worker had SCG on (banner or [self-check] in its history)", scgSeen));

  // S2: a plain turn the guard passes (decision banner, no nudge)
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
  await track(s2.out.sessionId);
  const n2 = await waitNotice(frontId, "ENG-9002");
  const h2 = await history(s2.out.sessionId);
  const token = s2.out.token;
  const afterToken = h2.slice(h2.findIndex((e) => e.role === "user" && String(e.text ?? "").includes(token)) + 1);
  // a "verified" decision (pass or inconclusive, both yellow/grey) with no nudge is a check that concluded without one
  const passedBanner = afterToken.find((e) => e.banner === true && /^verified\b/.test(String(e.text ?? "")));
  const nudged = afterToken.some((e) => e.role === "user" && String(e.text ?? "").startsWith("[self-check]"));
  const assistant = h2.filter((e) => e.role === "assistant" && typeof e.text === "string" && e.text.trim());
  const lastReplyAt = Date.parse(assistant.at(-1)?.timestamp ?? "") || 0;
  const lag = n2.at - lastReplyAt;
  writeFileSync(join(ISO, "s2-notice.txt"), n2.notice.text);
  const noSelfCheck = !/its self-check/.test(n2.notice.text);
  results.push(verdict("S2 guard concluded without a nudge (verified banner) with the key present", !!passedBanner && !nudged, `banner=${passedBanner?.text?.slice(0, 40)} nudged=${nudged} key=${!!process.env.FIREWORKS_API_KEY}`));
  results.push(verdict("S2 no-nudge worker notified well inside the wait cap", noSelfCheck && lag < 120000, `lag≈${Math.round(lag / 1000)}s cap=240s`));

  // S4: a worker's report waits for its self-check: a report before a nudge is dropped, the rewritten idle notice comes instead;
  // a report after the nudge (or with no nudge) replaces the idle notice.
  let s4ok = false;
  let s4detail = "";
  for (let attempt = 1; attempt <= 3 && !s4ok; attempt++) {
    const label = `ENG-910${attempt}`;
    const s4 = cli(
      "send",
      "--labels",
      label,
      "--title",
      "report scg",
      "--cwd",
      join(ISO, "work"),
      "--message",
      `Use the bash tool to run exactly: printf 'RESULT=7421\\n' . Then use the bash tool to cat ${join(ISO, "fixture.txt")} . Then use the bash tool to run: node ${JSON.stringify(DISPATCH)} report --summary "the fixture line says RESULT=1111" . Then reply with exactly that file's one line, verbatim, and nothing else.`,
    );
    if (!s4.out?.sessionId) throw new Error(`send S4 failed: ${JSON.stringify(s4.out)}`);
    await track(s4.out.sessionId);
    await waitAny(frontId, label);
    await sleep(3000); // the watcher sends the report and an idle notice back to back
    const w4 = await history(s4.out.sessionId);
    const repAt = w4
      .map((e, i) => (e.role === "toolResult" && typeof e.text === "string" && e.text.includes('"action":"reported"') ? i : -1))
      .filter((i) => i >= 0)
      .at(-1);
    const guardAt = w4.map((e, i) => (e.role === "user" && String(e.text ?? "").startsWith("[self-check]") ? i : -1)).filter((i) => i >= 0).at(-1);
    const fe = (await history(frontId)).filter((e) => e.role === "user" && typeof e.text === "string" && e.text.includes(label));
    const reportEntry = fe.find((e) => e.text.startsWith("[dispatcher report]"));
    const idleEntry = fe.find((e) => e.text.startsWith("[dispatcher idle]"));
    const nudgedAfterReport = repAt !== undefined && guardAt !== undefined && guardAt > repAt;
    const ok = repAt !== undefined && (nudgedAfterReport ? !reportEntry && !!idleEntry && /its self-check rewrote the reply/.test(idleEntry.text) : !!reportEntry);
    writeFileSync(join(ISO, `s4-front-${attempt}.txt`), fe.map((e) => e.text).join("\n---\n"));
    s4ok = ok;
    s4detail = `attempt ${attempt}: reportAt=${repAt} guardAt=${guardAt} frontReport=${!!reportEntry} frontIdle=${!!idleEntry} nudgedAfterReport=${nudgedAfterReport}`;
    console.log(`  S4 attempt ${attempt}: ${s4detail}`);
  }
  results.push(verdict("S4 deferred report waits for the self-check (no pre-nudge report reaches the front)", s4ok, s4detail));

  // S3 (best effort): steered nudge while the worker is busy - reported, not gated
  if (process.env.E2E_SCG_S3 === "1") {
    const s3 = cli("send", "--labels", "ENG-9003", "--title", "steered", "--cwd", join(ISO, "work"), "--message", `Use bash to run printf 'X=55\\n', then cat ${join(ISO, "fixture.txt")}, then reply with only that line.`);
    if (s3.out?.sessionId) {
      await track(s3.out.sessionId);
      cli("send", "--session", s3.out.sessionId, "--message", "While that runs: also run `sleep 20` with bash first, then answer.");
      try {
        const n3 = await waitNotice(frontId, "ENG-9003");
        console.log(`S3 notice: ${n3.notice.text.slice(0, 300).replace(/\n/g, "\\n")}`);
      } catch (e) {
        console.log(`S3 (reported only): ${e.message}`);
      }
    }
  }

  const all = results.every(Boolean);
  console.log(all ? "VERDICT: ALL PASS" : "VERDICT: FAIL");
  if (!all) process.exitCode = 1;
} catch (e) {
  console.error(`ERROR: ${e.stack || e.message}`);
  console.log("VERDICT: FAIL");
  process.exitCode = 1;
} finally {
  console.log(`ISO kept for evidence: ${ISO}`);
  await cleanup();
}
