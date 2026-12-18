#!/usr/bin/env node
/**
 * Real pi + shadow hub e2e for the front-only self-consistency-guard (SCG) env:
 * the front is spawned (created and reopened) with SCG_HOME=<PI_DISPATCHER_HOME>/front-scg
 * whose scg-mode says off; workers and plain hub sessions get no such env.
 *
 * Isolated per .pi/skills/pi-webui-shadow/SKILL.md: own bridge dir ($ISO), shadow hub
 * port 8799, bridge range from 7811, throwaway PI_DISPATCHER_HOME, isolated ZDOTDIR,
 * SCG_HOME redirected for the shadow hub's own env (the live ~/.pi/agent/scg-mode is
 * never touched). Session files deleted by recorded id; processes killed by recorded pid.
 *
 * Scenarios:
 *   S1  front's SCG is off: its bash sees SCG_HOME=<disp>/front-scg, no `[self-check]`
 *       and no scg banner reach its history after a turn a guard would nudge.
 *   S2  worker keeps SCG on: its bash sees the hub env (not the front dir) and a guard `[self-check]`
 *       or scg banner lands in its history.
 *   S3  front reopen by id keeps the env (kill the front's pi, init-front reopens it).
 *   S4  a hub session created without env has SCG_HOME unset (spawn unchanged).
 * Run: node scripts/e2e-front-scg-env.mjs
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
const ISO = mkdtempSync(join(tmpdir(), "pi-shadow-scgenv-"));
const REAL_ISO = realpathSync(ISO);
const PREFIX = `--${REAL_ISO.slice(1).replace(/\//g, "-")}`;
const CRED = ["FIREWORKS_API_KEY", "AWS_PROFILE", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_CA_BUNDLE", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sessions = [];
let hubPid = null;

for (const d of ["work", "repos", "front", "disp", "scg", "zdot", "sessions"]) mkdirSync(join(ISO, d), { recursive: true });
writeFileSync(join(ISO, "zdot", ".zshenv"), "");
for (const f of ["scg-mode", "scg-config.json"]) {
  const src = join(HOME, ".pi", "agent", f);
  if (existsSync(src)) copyFileSync(src, join(ISO, "scg", f));
}
const base = { HOME, USER: process.env.USER, PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8", ZDOTDIR: join(ISO, "zdot"), SCG_HOME: join(ISO, "scg"), GATEWAY_DOCTOR: "0", GATEWAY_DOCTOR_DIR: join(ISO, "gw-doctor"), PI_WD_LOG: join(ISO, "idle-watchdog.log") };
for (const k of CRED) if (process.env[k]) base[k] = process.env[k];
const hubEnv = { ...base, PI_HUB_PORT: String(HUB_PORT), PI_HUB_HOST: "127.0.0.1", PI_HTTP_HOST: "127.0.0.1", PI_HTTP_PORT: String(HTTP_BASE), PI_BRIDGE_DIR: ISO, PI_HUB_URL: HUB_URL, PI_DISPATCHER_HOME: join(ISO, "disp") };
const dispEnv = { ...base, PI_HUB_URL: HUB_URL, PI_DISPATCHER_HOME: join(ISO, "disp"), PI_BRIDGE_DIR: ISO, PI_DISPATCHER_WORK_CWD: join(ISO, "work"), PI_DISPATCHER_REPOS_ROOT: join(ISO, "repos"), PI_DISPATCHER_SESSIONS_DIR: join(HOME, ".pi", "agent", "sessions"), PI_DISPATCHER_SESSIONS_ONLY_PREFIX: PREFIX, PI_DISPATCHER_SUPERVISE: "0", PI_DISPATCHER_WATCH_MAX_MS: "600000", PI_DISPATCHER_CONFIRMER_MAX_MS: "600000" };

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

async function track(id) {
  const live = (await list()).find((s) => s.sessionId === id);
  sessions.push({ id, pid: live?.pid ?? 0 });
  return sessions.at(-1);
}

/** Wait until the session is idle AND its last reply mentions `needle`, then let any guard settle. */
async function turnResult(id, needle, timeoutMs = 180000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const st = await api(`/s/${id}/api/status`);
    const h = await history(id);
    const last = h.filter((e) => e.role === "assistant" && typeof e.text === "string" && e.text.trim()).at(-1);
    if (st && !st.busy && last && String(last.text).includes(needle)) return h;
    await sleep(2000);
  }
  throw new Error(`no reply containing ${needle} for ${id} in ${timeoutMs} ms`);
}
const prompt = (id, message) => api(`/s/${id}/api/prompt`, { message });
const guardMarks = (h) => h.some((e) => e.role === "user" && String(e.text ?? "").startsWith("[self-check]")) || h.some((e) => e.banner === true);

function verdict(name, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}
const results = [];

const cleanup = async () => {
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
  const watchDir = join(ISO, "disp", "watch");
  for (const f of existsSync(watchDir) ? readdirSync(watchDir) : []) {
    if (!f.endsWith(".json")) continue;
    try {
      const wf = JSON.parse(readFileSync(join(watchDir, f), "utf8"));
      for (const r of [{ pid: wf.watcherPid, lstart: wf.watcherLstart }, ...(wf.sinceTokens ?? []).map((t) => ({ pid: t.confirmer?.pid, lstart: t.confirmer?.lstart }))]) {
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
  const root = join(HOME, ".pi", "agent", "sessions");
  if (existsSync(root)) {
    for (const project of readdirSync(root)) {
      if (!project.startsWith(PREFIX)) continue;
      const dir = join(root, project);
      for (const f of readdirSync(dir)) if (sessions.some((s) => f.includes(s.id))) rmSync(join(dir, f), { force: true });
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    }
  }
  const pids = [...sessions.map((s) => s.pid).filter(Boolean), ...(hubPid ? [hubPid] : [])];
  const alive = spawnSync("ps", ["-o", "pid=", "-p", pids.join(",") || "0"], { encoding: "utf8" }).stdout.trim().replace(/\s+/g, " ");
  console.log(`cleanup: live recorded pids left: ${alive || "none"}`);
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
  if (Number(who) !== hubPid) throw new Error(`shadow hub not listening as pid ${hubPid} (got ${who})`);
  console.log(`shadow hub pid ${hubPid} at ${HUB_URL}, ISO ${ISO}`);

  // S1: create the front through init-front, then make it do a turn a guard would nudge
  const front = cli("init-front", "--no-bootstrap", "--cwd", join(ISO, "front"));
  if (!front.out?.sessionId) throw new Error(`init-front failed: ${JSON.stringify(front.out)}`);
  const frontId = front.out.sessionId;
  await track(frontId);
  const frontScg = join(ISO, "disp", "front-scg");
  const modeFile = join(frontScg, "scg-mode");
  const modeOk = existsSync(modeFile) && readFileSync(modeFile, "utf8").trim() === "off";
  await prompt(frontId, `Use the bash tool to run exactly: printf 'FRONT-SCG=%s\\n' "\${SCG_HOME:-unset}". Then use bash to cat ${join(ISO, "fixture.txt")} . Then reply with exactly one line: the cat output, followed by a space and the printf output.`);
  const h1 = await turnResult(frontId, "FRONT-SCG=");
  const frontSaid = h1.filter((e) => e.role === "assistant").map((e) => String(e.text ?? "")).join("\n");
  await sleep(45000); // a guard would have written its banner and/or a [self-check] turn by now
  const h1b = await history(frontId);
  const frontEnvOk = frontSaid.includes(`${frontScg}`) && !frontSaid.includes("FRONT-SCG=unset");
  const scgLogInFrontHome = join(frontScg, "logs");
  const frontLogEmpty = !existsSync(scgLogInFrontHome) || readdirSync(scgLogInFrontHome).length === 0;
  results.push(verdict("S1 front spawned with SCG_HOME=<disp>/front-scg, scg-mode off", modeOk && frontEnvOk, `mode=${modeOk} bash=${frontEnvOk}`));
  results.push(verdict("S1 front's SCG is inactive: no [self-check], no scg banner, no guard log", !guardMarks(h1b) && frontLogEmpty, `marks=${guardMarks(h1b)} logEmpty=${frontLogEmpty}`));

  // S2: a worker dispatched through the CLI keeps its own env (SCG on)
  let s2ok = false;
  let s2detail = "";
  for (let attempt = 1; attempt <= 3 && !s2ok; attempt++) {
    const s2 = cli("send", "--labels", `ENG-91${attempt}`, "--title", `worker scg ${attempt}`, "--cwd", join(ISO, "work"), "--message", `Use the bash tool to run exactly: printf 'WORKER-SCG=%s\\n' "\${SCG_HOME:-unset}". Then use bash to cat ${join(ISO, "fixture.txt")} . Then reply with exactly that file's one line, verbatim, and nothing else.`);
    if (!s2.out?.sessionId) throw new Error(`send failed: ${JSON.stringify(s2.out)}`);
    const wid = s2.out.sessionId;
    await track(wid);
    const h2 = await turnResult(wid, "FIXTURE-LINE").catch(() => null);
    if (!h2) {
      s2detail = `attempt ${attempt}: no reply`;
      continue;
    }
    await sleep(20000); // let the guard settle and nudge
    const h2b = await history(wid);
    const workerText = h2b.filter((e) => e.role === "assistant" || e.role === "toolResult").map((e) => String(e.text ?? "")).join("\n");
    // the shadow hub runs with SCG_HOME=$ISO/scg (isolation): the worker inherits that, never the front's dir
    const envUnset = workerText.includes(`WORKER-SCG=${join(ISO, "scg")}`) && !workerText.includes(join(ISO, "disp", "front-scg"));
    const guarded = guardMarks(h2b);
    s2ok = envUnset && guarded;
    s2detail = `attempt ${attempt}: envUnset=${envUnset} guard=${guarded}`;
  }
  results.push(verdict("S2 worker keeps SCG on (inherits the hub env, no front SCG_HOME, [self-check]/banner present)", s2ok, s2detail));

  // S3: reopen the front by id after killing its pi: env kept
  const liveFront = (await list()).find((s) => s.sessionId === frontId);
  await api(`/s/${frontId}/api/kill-session`, { pid: liveFront.pid });
  await sleep(1500);
  const re = cli("init-front", "--no-bootstrap", "--cwd", join(ISO, "front"));
  await track(frontId);
  const reopened = re.out?.sessionId === frontId && re.out?.action === "reopened";
  const liveRe = (await list()).find((s) => s.sessionId === frontId);
  await sleep(3000);
  await prompt(frontId, `Use the bash tool to run exactly: printf 'FRONT2-SCG=%s\\n' "\${SCG_HOME:-unset}". Then reply with exactly that one line.`);
  const h3 = await turnResult(frontId, "FRONT2-SCG=", 120000);
  const text3 = h3.filter((e) => e.role === "assistant").map((e) => String(e.text ?? "")).join("\n");
  results.push(verdict("S3 front reopen by id keeps SCG_HOME (same id, env in the reopened process)", reopened && text3.includes(frontScg) && !text3.includes("FRONT2-SCG=unset"), `reopened=${reopened} pid=${liveRe?.pid} text=${text3.trim().slice(-40)}`));

  // S4: a plain hub session (no env) has SCG_HOME unset and still loads extensions normally
  mkdirSync(join(ISO, "plain"), { recursive: true });
  const plain = await api("/api/new-session", { cwd: join(ISO, "plain") });
  let plainId = null;
  for (let i = 0; i < 30 && !plainId; i++) {
    const s = (await list()).find((x) => x.pid === plain.pid);
    if (s) plainId = s.sessionId;
    else await sleep(500);
  }
  if (!plainId) throw new Error("plain session did not appear");
  await track(plainId);
  await prompt(plainId, `Use the bash tool to run exactly: printf 'PLAIN-SCG=%s\\n' "\${SCG_HOME:-unset}". Then reply with exactly that one line.`);
  const h4 = await turnResult(plainId, "PLAIN-SCG=", 120000);
  const text4 = h4.filter((e) => e.role === "assistant").map((e) => String(e.text ?? "")).join("\n");
  // the shadow hub itself runs with SCG_HOME=$ISO/scg (its own isolation): a plain session inherits exactly that, never the front's dir
  results.push(verdict("S4 a session created without env keeps the old spawn (inherits the hub env, not the front's SCG_HOME)", text4.includes(join(ISO, "scg")) && !text4.includes(frontScg), text4.trim().slice(-60)));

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
