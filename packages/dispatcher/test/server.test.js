import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DISPATCH_BIN, loadConfig } from "../src/config.js";
import { startDaemon, startServer } from "../src/server.js";
import { INIT_FRONT_TIMEOUT_MS } from "../src/supervisor.js";
import { deferred, startFakeHub } from "./helpers/fake-hub.js";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVE = join(PKG, "bin", "serve.js");
let hub;
let home;
before(async () => {
  hub = await startFakeHub();
  home = mkdtempSync(join(tmpdir(), "disp-server-"));
});
after(async () => {
  await hub.close();
  rmSync(home, { recursive: true, force: true });
});

test("listens on the configured host/port, no request timeout, 503 without a front and nothing created", async () => {
  const s = await startServer({ config: { hubUrl: hub.url, dispatcherHome: home, port: 0, host: "127.0.0.1" } });
  const r = await fetch(`http://127.0.0.1:${s.address().port}/`);
  assert.equal(r.status, 503);
  assert.equal(s.requestTimeout, 0);
  assert.equal(hub.callsTo(/new-session|open-session/).length, 0);
  writeFileSync(join(home, "front.json"), JSON.stringify({ sessionId: "f" }));
  hub.add("f");
  const r2 = await fetch(`http://127.0.0.1:${s.address().port}/api/status`);
  assert.equal((await r2.json()).sessionId, "f");
  await new Promise((done) => s.close(done));
});

/** A free port (PI_DISPATCHER_PORT takes positive integers only). */
async function freePort() {
  const probe = await startServer({ config: { hubUrl: hub.url, dispatcherHome: home, port: 0, host: "127.0.0.1" } });
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

/**
 * Spawn `node <args>` with the env config; resolve once it printed `lines` lines.
 * The supervisor is on (the default) but ticks once only (a one-hour poll), so
 * it never reaches its second miss here.
 */
const children = new Set();
afterEach(() => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  children.clear();
});

async function startProcess(args, port, { extraEnv = {}, lines = 1 } = {}) {
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    PI_HUB_URL: hub.url,
    PI_DISPATCHER_HOME: home,
    PI_DISPATCHER_PORT: String(port),
    PI_DISPATCHER_HOST: "127.0.0.1",
    PI_DISPATCHER_SUPERVISE_POLL_MS: "3600000",
    ...extraEnv,
  };
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "inherit"] });
  children.add(child);
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve(code ?? signal)));
  const line = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (c) => {
      out += c;
      if (out.split("\n").length > lines) resolve(out);
    });
    exited.then((code) => reject(new Error(`exited ${code} before listening: ${out}`)));
  });
  return { child, line, exited };
}

async function assertServes({ child, line, exited }, port) {
  assert.match(line, new RegExp(`listening on http://127\\.0\\.0\\.1:${port} \\(hub ${hub.url.replaceAll(".", "\\.")}, state `));
  const r = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, "front_unavailable");
  child.kill("SIGTERM");
  assert.equal(await exited, 143);
}

test("importing src/server.js starts nothing (the process exits on its own)", async () => {
  const port = await freePort();
  const env = { PATH: process.env.PATH, HOME: home, PI_HUB_URL: hub.url, PI_DISPATCHER_HOME: home, PI_DISPATCHER_PORT: String(port) };
  const src = `const m = await import(${JSON.stringify(pathToFileURL(join(PKG, "src", "server.js")).href)}); console.log(typeof m.startServer);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", src], { env, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  const [code] = await once(child, "exit");
  assert.deepEqual([code, out], [0, "function\n"]);
});

describe("bin/serve.js, the entry point", () => {
  test("node bin/serve.js listens from the env config and answers; SIGTERM exits 143; it is the package start script", async () => {
    rmSync(join(home, "front.json"), { force: true });
    const port = await freePort();
    await assertServes(await startProcess([SERVE], port), port);
    assert.equal(JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).scripts.start, "node bin/serve.js");
  });

  test("run through a symlink from another directory", async () => {
    const link = join(home, "serve-link.js");
    rmSync(link, { force: true });
    symlinkSync(SERVE, link);
    const port = await freePort();
    await assertServes(await startProcess([link], port), port);
  });

  test("the supervisor: on by default (its first tick logged after the listening line), PI_DISPATCHER_SUPERVISE=0 says off", { timeout: 30000 }, async () => {
    rmSync(join(home, "front.json"), { force: true });
    const port = await freePort();
    const on = await startProcess([SERVE], port, { extraEnv: { PI_DISPATCHER_SUPERVISE_LOG_TICKS: "1" }, lines: 2 });
    const [first, second] = on.line.split("\n");
    assert.match(first, /, supervise on\)$/);
    assert.equal(second, "[dispatcher] supervisor: tick 1 front=none listed=false");
    await assertServes(on, port);
    const off = await startProcess([SERVE], port, { extraEnv: { PI_DISPATCHER_SUPERVISE: "0", PI_DISPATCHER_SUPERVISE_LOG_TICKS: "1" } });
    assert.match(off.line, /, supervise off\)\n$/);
    await assertServes(off, port);
  });

  test("pm2 fork mode: the ecosystem script loaded by import() from a parent whose argv[1] is another file", async () => {
    const { apps } = createRequire(import.meta.url)(join(PKG, "ecosystem.config.cjs"));
    const script = resolve(apps[0].cwd, apps[0].script);
    // Like pm2's ProcessContainerFork.js: process.argv[1] stays the container, the app is a dynamic import.
    const container = join(home, "container.mjs");
    writeFileSync(container, `await import(${JSON.stringify(pathToFileURL(script).href)});\n`);
    const port = await freePort();
    const p = await startProcess([container], port);
    assert.equal(script, SERVE);
    await assertServes(p, port);
  });

  test("supervise on, the REAL init-front child: the daemon's env reaches the CLI and exactly one create happens across several ticks", { timeout: 60000 }, async (t) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "disp-serve-real-")));
    const state = join(base, "disp"); // a fresh install: does not exist yet
    const port = await freePort();
    const env = {
      PATH: process.env.PATH,
      HOME: base,
      PI_HUB_URL: hub.url,
      PI_DISPATCHER_HOME: state,
      PI_DISPATCHER_PORT: String(port),
      PI_DISPATCHER_HOST: "127.0.0.1",
      PI_DISPATCHER_SESSIONS_DIR: join(base, "sessions"),
      PI_BRIDGE_DIR: join(base, "bridge"),
      PI_DISPATCHER_SUPERVISE_POLL_MS: "1000",
      PI_DISPATCHER_SUPERVISE_MISS_TICKS: "2",
      PI_DISPATCHER_SUPERVISE_LOG_TICKS: "1",
      // Relative: resolved against the daemon's cwd, not the child's (the state dir).
      PI_DISPATCHER_FRONT_CWD: "front",
    };
    const before = hub.calls.length;
    const child = spawn(process.execPath, [SERVE], { cwd: base, env, stdio: ["ignore", "pipe", "inherit"] });
    children.add(child);
    const exited = new Promise((r) => child.on("exit", (code, signal) => r(code ?? signal)));
    let out = "";
    const waiters = [];
    child.stdout.on("data", (c) => {
      out += c;
      for (const w of waiters.splice(0)) w();
    });
    const lines = () => out.split("\n").filter(Boolean);
    const waitFor = async (pred) => {
      while (!pred()) await new Promise((r) => waiters.push(r));
    };
    let frontId = null;
    t.after(() => {
      if (frontId) hub.sessions.delete(frontId);
      rmSync(base, { recursive: true, force: true });
    });
    await waitFor(() => lines().some((l) => l.includes("supervisor: init-front ")));
    const done = lines().find((l) => l.includes("supervisor: init-front "));
    assert.match(done, /supervisor: init-front done: action=created exit=0 sessionId=(\S+) delivered=confirmed token=\S+$/);
    frontId = done.match(/sessionId=(\S+)/)[1];
    const doneAt = lines().indexOf(done);
    // Eight more ticks with the front healthy: longer than the 5 s backoff a revival starts, so a
    // supervisor that kept running init-front would show it here.
    await waitFor(() => lines().slice(doneAt).filter((l) => /supervisor: tick \d+ /.test(l)).length >= 8);
    const creates = hub.calls.slice(before).filter((c) => c.method === "POST" && c.url === "/api/new-session");
    assert.deepEqual(
      creates.map((c) => c.body),
      [{ cwd: join(base, "front"), env: { SCG_HOME: join(state, "front-scg") } }],
    );
    assert.deepEqual(
      lines()
        .slice(doneAt + 1)
        .filter((l) => !/supervisor: tick \d+ front=\S+ listed=true$/.test(l)),
      [],
    );
    // PI_DISPATCHER_HOME reached the CLI (front.json there, bootstrapped), PI_HUB_URL too (this hub got the
    // create), and both are in the bootstrap's command prefix.
    assert.deepEqual(JSON.parse(readFileSync(join(state, "front.json"), "utf8")), { sessionId: frontId, bootstrapped: true });
    const s = hub.sessions.get(frontId);
    assert.equal(s.sessionName, "dispatcher");
    assert.equal(s.history.length, 1);
    assert.ok(s.history[0].text.includes(`PI_HUB_URL='${hub.url}' PI_DISPATCHER_HOME='${state}' node '`), s.history[0].text);
    child.kill("SIGTERM");
    assert.equal(await exited, 143);
  });
});

describe("startDaemon (what bin/serve.js runs)", () => {
  /** A loop sleep the test releases one tick at a time; `ticked` resolves when the loop sleeps again. */
  function steppedSleep() {
    const g = { release: null, ticked: deferred(), slept: [] };
    g.sleep = (ms, signal) =>
      new Promise((resolve, reject) => {
        g.slept.push(ms);
        g.release = resolve;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
        g.ticked.resolve();
      });
    g.step = async () => {
      g.ticked = deferred();
      g.release();
      await g.ticked.promise;
    };
    return g;
  }

  /** Stop and close a daemon after the test, also when an assertion failed. */
  const cleanup = (t, d, extra = () => {}) =>
    t.after(async () => {
      d.supervisor?.stop();
      await new Promise((r) => d.server.close(r));
      extra();
    });

  test("fresh install (no state dir) against a fake hub: one init-front creates the front, then nothing across several ticks", { timeout: 30000 }, async (t) => {
    const base = mkdtempSync(join(tmpdir(), "disp-daemon-"));
    const state = join(base, "disp"); // does not exist yet
    const config = loadConfig({
      HOME: base,
      PI_HUB_URL: hub.url,
      PI_DISPATCHER_HOME: state,
      PI_DISPATCHER_SESSIONS_DIR: join(base, "sessions"),
      PI_DISPATCHER_PORT: "1",
      PI_DISPATCHER_SUPERVISE_POLL_MS: "1000",
    });
    config.port = 0;
    const execs = [];
    // Stands in for the init-front child: what the CLI does on a fresh install, then its JSON line.
    const execFile = (file, args, opts, cb) => {
      execs.push({ file, args, opts });
      hub.add("front-1", { sessionName: "dispatcher" });
      writeFileSync(join(opts.cwd, "front.json"), JSON.stringify({ sessionId: "front-1", bootstrapped: true }));
      setImmediate(() => cb(null, `${JSON.stringify({ action: "created", sessionId: "front-1", delivered: "confirmed", confirmed: true, attempts: 1, token: "tk" })}\n`, ""));
    };
    const logs = [];
    const g = steppedSleep();
    const sessionsBefore = hub.sessions.size;
    const d = await startDaemon({ config, env: { PATH: "/x" }, io: { execFile, sleep: g.sleep, log: (l) => logs.push(l) } });
    const { server, supervisor } = d;
    cleanup(t, d, () => {
      hub.sessions.delete("front-1");
      rmSync(base, { recursive: true, force: true });
    });
    await g.ticked.promise; // tick 1: a miss
    assert.equal(execs.length, 0);
    await g.step(); // tick 2: init-front
    await supervisor.inFlight;
    assert.equal(execs.length, 1);
    for (let i = 0; i < 6; i++) await g.step();
    assert.equal(execs.length, 1);
    assert.equal(hub.sessions.size, sessionsBefore + 1);
    assert.deepEqual(g.slept, Array(8).fill(1000));
    assert.deepEqual(execs[0], {
      file: process.execPath,
      args: [DISPATCH_BIN, "init-front", "--no-kept-bootstrap"],
      opts: { cwd: state, env: { PATH: "/x" }, timeout: INIT_FRONT_TIMEOUT_MS, killSignal: "SIGKILL" },
    });
    assert.deepEqual(logs, [
      "front (no front.json) not listed for 2 ticks: running init-front",
      "init-front done: action=created exit=0 sessionId=front-1 delivered=confirmed token=tk",
    ]);
    // The proxy serves the front the supervisor brought up.
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/status`);
    assert.equal((await r.json()).sessionId, "front-1");
  });

  test("the session-file check: a front.json id with a session file (by name or first-line id, inside the prefix) is the reopen path", { timeout: 30000 }, async (t) => {
    const base = mkdtempSync(join(tmpdir(), "disp-daemon-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const sessions = join(base, "sessions");
    mkdirSync(join(sessions, "--shadow-p--"), { recursive: true });
    mkdirSync(join(sessions, "--other--"), { recursive: true });
    // One file found by name, one only by its first-line id; one outside the prefix (never read).
    writeFileSync(join(sessions, "--shadow-p--", "2026-01-01T00-00-00-000Z_by-name.jsonl"), `${JSON.stringify({ type: "session", id: "by-name", cwd: "/w" })}\n`);
    writeFileSync(join(sessions, "--shadow-p--", "2026-01-01T00-00-00-000Z_other-uuid.jsonl"), `${JSON.stringify({ type: "session", id: "by-line", cwd: "/w" })}\n`);
    writeFileSync(join(sessions, "--other--", "2026-01-01T00-00-00-000Z_outside.jsonl"), `${JSON.stringify({ type: "session", id: "outside", cwd: "/w" })}\n`);
    const results = [];
    for (const id of ["by-name", "by-line", "outside", "none"]) {
      mkdirSync(join(base, id), { recursive: true });
      writeFileSync(join(base, id, "front.json"), JSON.stringify({ sessionId: id }));
      const config = loadConfig({
        HOME: base,
        PI_HUB_URL: hub.url,
        PI_DISPATCHER_HOME: join(base, id),
        PI_DISPATCHER_SESSIONS_DIR: sessions,
        PI_DISPATCHER_SESSIONS_ONLY_PREFIX: "--shadow",
        PI_DISPATCHER_SUPERVISE_POLL_MS: "1000",
        PI_DISPATCHER_SUPERVISE_MISS_TICKS: "1",
        PI_DISPATCHER_SUPERVISE_CREATE_MAX: "1",
      });
      config.port = 0;
      // Each run fails and moves the clock past the 5-minute backoff but not the hour: a reopen-path
      // front runs again, a create-path one (createMax 1) is capped.
      let clock = 0;
      let runs = 0;
      const verdict = deferred();
      const execFile = (_file, _args, _opts, cb) => {
        if (++runs === 2) verdict.resolve("reran");
        setImmediate(() => cb(Object.assign(new Error("x"), { code: 1 }), '{"error":"lock_timeout"}\n', ""));
      };
      const log = (l) => {
        if (l.startsWith("not running init-front")) verdict.resolve("capped");
      };
      const sleep = async () => {
        clock += 400000;
        await new Promise((r) => setImmediate(r));
      };
      cleanup(t, await startDaemon({ config, io: { execFile, log, now: () => clock, sleep } }));
      results.push([id, await verdict.promise]);
    }
    assert.deepEqual(results, [
      ["by-name", "reran"],
      ["by-line", "reran"],
      ["outside", "capped"],
      ["none", "capped"],
    ]);
  });

  test("the real sleep: stop() wakes the loop from a one-hour poll at once", { timeout: 10000 }, async (t) => {
    mkdirSync(join(home, "live"), { recursive: true });
    writeFileSync(join(home, "live", "front.json"), JSON.stringify({ sessionId: "f-live" }));
    hub.add("f-live");
    const config = loadConfig({ HOME: home, PI_HUB_URL: hub.url, PI_DISPATCHER_HOME: join(home, "live"), PI_DISPATCHER_SUPERVISE_POLL_MS: "3600000" });
    config.port = 0;
    const logs = [];
    const sessionsCalls = () => hub.callsTo(/^GET \/api\/sessions$/).length;
    const before = sessionsCalls();
    const d = await startDaemon({ config, io: { log: (l) => logs.push(l) } });
    const { supervisor } = d;
    cleanup(t, d, () => hub.sessions.delete("f-live"));
    while (sessionsCalls() === before) await new Promise((r) => setImmediate(r));
    supervisor.stop();
    await supervisor.start();
    assert.deepEqual(logs, []);
  });

  test("PI_DISPATCHER_SUPERVISE=0: no supervisor, nothing read from the hub, nothing spawned (on: the same probe sees its read)", async (t) => {
    // The front is listed, so a proxied request reaches the fake hub: GET /api/sessions, then the front's status.
    mkdirSync(join(home, "off"), { recursive: true });
    writeFileSync(join(home, "off", "front.json"), JSON.stringify({ sessionId: "f-off" }));
    hub.add("f-off");
    t.after(() => hub.sessions.delete("f-off"));
    const probe = async (supervise) => {
      const config = loadConfig({ HOME: home, PI_HUB_URL: hub.url, PI_DISPATCHER_HOME: join(home, "off"), PI_DISPATCHER_SUPERVISE: supervise });
      config.port = 0;
      const used = [];
      const slept = deferred();
      const io = {
        execFile: () => used.push("execFile"),
        now: () => {
          used.push("now");
          return Date.now();
        },
        log: () => used.push("log"),
        // Tick 1 has read the hub list once it sleeps; the loop then waits until stop().
        sleep: (_ms, signal) =>
          new Promise((_, reject) => {
            used.push("sleep");
            slept.resolve();
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      };
      const before = hub.calls.length;
      const d = await startDaemon({ config, io });
      cleanup(t, d);
      if (d.supervisor) await slept.promise;
      const r = await fetch(`http://127.0.0.1:${d.server.address().port}/api/status`);
      assert.equal((await r.json()).sessionId, "f-off");
      return { supervisor: d.supervisor, used, calls: hub.calls.slice(before).map((c) => `${c.method} ${c.url}`) };
    };
    const on = await probe("1");
    assert.notEqual(on.supervisor, null);
    assert.deepEqual(on.calls, ["GET /api/sessions", "GET /api/sessions", "GET /s/f-off/api/status"]);
    assert.ok(on.used.includes("sleep"));
    const off = await probe("0");
    assert.deepEqual(off, { supervisor: null, used: [], calls: ["GET /api/sessions", "GET /s/f-off/api/status"] });
  });
});
