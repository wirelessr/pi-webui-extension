import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildDeps, envPrefix, main, runConfirm } from "../bin/dispatch.js";
import { loadConfig } from "../src/config.js";
import { reloadWrapperRows, setupEnv } from "./helpers/env.js";
import { deferred } from "./helpers/fake-hub.js";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "dispatch.js");
let e;
beforeEach(async () => {
  e = await setupEnv();
});
afterEach(() => e.close());

describe("usage errors exit 2", () => {
  const cases = [
    [[]],
    [["bogus"]],
    [["send"]],
    [["send", "--message", "a", "--message-file", "b"]],
    [["send", "--message", "  "]],
    [["send", "--message-file", "/nonexistent/file"]],
    [["send", "--labels", "notalabel", "--message", "x"]],
    [["send", "--unknown", "--message", "x"]],
    [["send", "--message", "no label anywhere"]],
    [["send", "--session", "../../etc/x", "--message", "x"]],
    [["send", "--session", "a b", "--message", "x"]],
    [["send", "--session", "", "--message", "x"]],
    [["ls", "--label", "nope"]],
    [["ls", "--label", "ENG-1,nope"]],
    [["label"]],
    [["label", "--add", "ENG-1"]],
    [["label", "--session", "../x", "--add", "ENG-1"]],
    [["label", "--session", "w"]],
    [["label", "--session", "w", "--add", ""]],
    [["label", "--session", "w", "--add", "notalabel"]],
    [["label", "--session", "w", "--remove", "ENG-1,nope"]],
    [["label", "--session", "w", "--add", "ENG-1", "--remove", "ENG-1"]],
    [["label", "--session", "w", "--add", "ENG-1", "--bogus"]],
    [["init-front", "extra"]],
    [["_confirm", "only-one"]],
    [["_watch"]],
    [["_watch", "a", "b"]],
  ];
  for (const [argv] of cases) {
    test(argv.join(" ") || "(no command)", async () => {
      const r = await e.run(...argv);
      assert.equal(r.code, 2);
      assert.equal(e.hub.calls.length, 0);
      assert.equal(r.out.error, "usage");
      assert.equal(typeof r.out.message, "string");
    });
  }
});

describe("normal failures exit 1 with JSON", () => {
  test("hub down: hub_unavailable", async () => {
    e.hub.down = true;
    const r = await e.run("ls");
    assert.deepEqual([r.code, r.out.error], [1, "hub_unavailable"]);
  });
  test("an unexpected error: internal", async () => {
    mkdirSync(e.home, { recursive: true });
    writeFileSync(join(e.home, "front.json"), JSON.stringify({ sessionId: "f" }));
    e.env.PI_DISPATCHER_HOME = join(e.home, "front.json"); // a file, not a dir: mkdir fails
    const r = await e.run("send", "--labels", "ENG-1", "--message", "x");
    assert.deepEqual([r.code, r.out.error], [1, "internal"]);
  });
  test("--message-file is read", async () => {
    const f = join(e.base, "m.txt");
    writeFileSync(f, "from a file ENG-77");
    const r = await e.run("send", "--no-preamble", "--message-file", f);
    assert.equal(r.out.name, "ENG-77");
    assert.match(e.hub.sessions.get(r.out.sessionId).history[0].text, /^from a file ENG-77/);
  });
});

describe("config and env prefix", () => {
  test("defaults per the plan", () => {
    const c = loadConfig({ HOME: "/h" });
    assert.deepEqual(c, {
      hubUrl: "http://127.0.0.1:8730",
      dispatcherHome: "/h/.pi/agent/dispatcher",
      defaultDispatcherHome: "/h/.pi/agent/dispatcher",
      port: 8729,
      host: "127.0.0.1",
      sessionsDir: "/h/.pi/agent/sessions",
      sessionsOnlyPrefix: "",
      workCwd: "/h/Workdir/Codebase/service",
      reposRoot: "/h/Workdir/Codebase",
      bridgeDir: "/h/.pi/agent/extensions/pi-webui-extension/data",
      confirmerMaxMs: 1800000,
      watch: true,
      watchPollMs: 2000,
      watchSettleMs: 5000,
      watchErrorSettleMs: 60000,
      watchMaxMs: 21600000,
      watchStartGraceMs: 10000,
      watchHistoryMax: 4000,
      watchReplyMaxChars: 3000,
      watchScgStartMs: 15000,
      watchScgWaitMs: 240000,
      watchFrontGoneMs: 90000,
      supervise: true,
      supervisePollMs: 20000,
      superviseMissTicks: 2,
      superviseBootstrapMax: 3,
      superviseCreateMax: 3,
      superviseLogTicks: false,
      frontCwd: null,
    });
    const sv = loadConfig({
      HOME: "/h",
      PI_DISPATCHER_SUPERVISE: "0",
      PI_DISPATCHER_SUPERVISE_POLL_MS: "6000",
      PI_DISPATCHER_SUPERVISE_MISS_TICKS: "61",
      PI_DISPATCHER_SUPERVISE_BOOTSTRAP_MAX: "62",
      PI_DISPATCHER_SUPERVISE_CREATE_MAX: "63",
      PI_DISPATCHER_SUPERVISE_LOG_TICKS: "1",
      PI_DISPATCHER_FRONT_CWD: "/iso/front",
    });
    assert.deepEqual(
      [sv.supervise, sv.supervisePollMs, sv.superviseMissTicks, sv.superviseBootstrapMax, sv.superviseCreateMax, sv.superviseLogTicks, sv.frontCwd],
      [false, 6000, 61, 62, 63, true, "/iso/front"],
    );
    assert.deepEqual([loadConfig({ HOME: "/h", PI_DISPATCHER_SUPERVISE: "1" }).supervise, loadConfig({ HOME: "/h", PI_DISPATCHER_SUPERVISE_LOG_TICKS: "0" }).superviseLogTicks], [true, false]);
    // A relative FRONT_CWD is resolved against the daemon's cwd: the child runs in the state dir.
    assert.equal(loadConfig({ HOME: "/h", PI_DISPATCHER_FRONT_CWD: "rel/front" }).frontCwd, join(process.cwd(), "rel", "front"));
    const w = loadConfig({
      HOME: "/h",
      PI_DISPATCHER_WATCH: "0",
      PI_DISPATCHER_WATCH_POLL_MS: "50",
      PI_DISPATCHER_WATCH_SETTLE_MS: "51",
      PI_DISPATCHER_WATCH_ERROR_SETTLE_MS: "52",
      PI_DISPATCHER_WATCH_MAX_MS: "53",
      PI_DISPATCHER_WATCH_START_GRACE_MS: "54",
      PI_DISPATCHER_WATCH_HISTORY_MAX: "55",
      PI_DISPATCHER_WATCH_REPLY_MAX_CHARS: "56",
      PI_DISPATCHER_WATCH_FRONT_GONE_MS: "57",
    });
    assert.deepEqual(
      [w.watch, w.watchPollMs, w.watchSettleMs, w.watchErrorSettleMs, w.watchMaxMs, w.watchStartGraceMs, w.watchHistoryMax, w.watchReplyMaxChars, w.watchFrontGoneMs],
      [false, 50, 51, 52, 53, 54, 55, 56, 57],
    );
    assert.equal(loadConfig({ HOME: "/h", PI_DISPATCHER_WATCH: "1" }).watch, true);
    assert.equal(loadConfig({ HOME: "/h", PI_DISPATCHER_PORT: "x", PI_DISPATCHER_CONFIRMER_MAX_MS: "60000" }).confirmerMaxMs, 60000);
    assert.equal(loadConfig({ HOME: "/h", PI_DISPATCHER_PORT: "x" }).port, 8729);
    assert.equal(envPrefix(loadConfig({ HOME: "/h" })), "");
    assert.equal(envPrefix(loadConfig({ HOME: "/h", PI_HUB_URL: "http://x:1" })), "PI_HUB_URL='http://x:1' ");
    assert.ok(loadConfig({}).dispatcherHome.endsWith("/.pi/agent/dispatcher"));
  });
  test("the supervisor's numbers: inside their bounds as given, anything else (NaN, 0, negative, out of range) the default", () => {
    const cases = [
      ["PI_DISPATCHER_SUPERVISE_POLL_MS", "supervisePollMs", 20000, [["1000", 1000], ["3600000", 3600000], ["999", 20000], ["3600001", 20000], ["1", 20000], ["0", 20000], ["-5000", 20000], ["NaN", 20000], ["1e4", 20000], ["", 20000]]],
      ["PI_DISPATCHER_SUPERVISE_MISS_TICKS", "superviseMissTicks", 2, [["1", 1], ["100", 100], ["101", 2], ["0", 2], ["-1", 2], ["x", 2]]],
      ["PI_DISPATCHER_SUPERVISE_BOOTSTRAP_MAX", "superviseBootstrapMax", 3, [["1", 1], ["100", 100], ["101", 3], ["0", 3], ["-2", 3], ["2.5", 3]]],
      ["PI_DISPATCHER_SUPERVISE_CREATE_MAX", "superviseCreateMax", 3, [["1", 1], ["100", 100], ["1000", 3], ["0", 3], ["-3", 3], ["three", 3]]],
    ];
    for (const [key, field, dflt, values] of cases) {
      assert.equal(loadConfig({ HOME: "/h" })[field], dflt, key);
      for (const [v, want] of values) assert.equal(loadConfig({ HOME: "/h", [key]: v })[field], want, `${key}=${v}`);
    }
  });
  test("SESSIONS_ONLY_PREFIX: send never reads project dirs outside the prefix", async () => {
    e.writeSession("outside", "ENG-50 x", { project: "--Users-u-real--" });
    e.writeSession("inside", "ENG-51 x", { project: "--private-tmp-shadow--" });
    e.env.PI_DISPATCHER_SESSIONS_ONLY_PREFIX = "--private-tmp-shadow";
    const out = await e.run("ls", "--label", "ENG-50");
    assert.deepEqual(out.out.dead, []);
    const inn = await e.run("ls", "--label", "ENG-51");
    assert.equal(inn.out.dead[0].sessionId, "inside");
  });
});

describe("_confirm (the detached confirmer)", () => {
  // Tokens in the randomUUID() shape the CLI generates; handoff files where spawnConfirmer writes them.
  const T = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const handoff = (state, notifyFront, frontId = null) => {
    const file = join(e.home, "confirm", `${state.token}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ state, notifyFront, frontId }));
    return file;
  };
  const queued = (sessionId, token) => ({ sessionId, token, message: `m [dispatch-token ${token}]`, attempts: 1, firstPostAt: 0, seenBusy: true, idleSince: null, busyAtPost: true });

  test("confirms a queued followUp and removes its handoff file", async () => {
    const s = e.hub.add("w", { busy: true });
    s.queue.push(`m [dispatch-token ${T(1)}]`);
    s.busySeq = [true, false];
    const file = handoff(queued("w", T(1)), true);
    const r = await runConfirm(T(1), file, buildDeps(e.env, e.io));
    assert.equal(r.out.delivered, "confirmed");
    assert.equal(existsSync(file), false);
  });

  test("lost: the front recorded in the handoff is told; no notice when the front is the target or none was recorded", async () => {
    e.writeFront("front");
    const front = e.hub.add("front");
    e.hub.add("w", { dropIdle: 99 });
    const r = await runConfirm(T(2), handoff(queued("w", T(2)), true, "front"), buildDeps(e.env, { ...e.io, gapMs: 0 }));
    assert.deepEqual([r.out.delivered, r.out.reason, r.out.notice.delivered], [false, "timeout", "confirmed"]);
    assert.equal(front.history.length, 1);
    assert.ok(front.history[0].text.includes(`Delivery to session w of token ${T(2)} could not be confirmed (timeout)`));

    front.dropIdle = 99;
    const self = await runConfirm(T(3), handoff(queued("front", T(3)), true, "front"), buildDeps(e.env, e.io));
    assert.equal(self.out.delivered, false);
    assert.equal(front.history.length, 1);
    // No front recorded at send time: front.json is not consulted.
    await runConfirm(T(4), handoff(queued("w", T(4)), true), buildDeps(e.env, e.io));
    assert.equal(front.history.length, 1);
  });

  describe("a queued init-front bootstrap (handoff.bootstrapFront)", () => {
    const frontJson = () => JSON.parse(readFileSync(join(e.home, "front.json"), "utf8"));
    const setFront = (data) => {
      mkdirSync(e.home, { recursive: true });
      writeFileSync(join(e.home, "front.json"), JSON.stringify(data));
    };
    const bootHandoff = (n, bootstrapFront) => {
      const state = queued("f", T(n));
      const file = handoff(state, false);
      const h = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...h, bootstrapFront }));
      return file;
    };
    const busyThenLands = (n) => {
      const s = e.hub.add("f", { busy: true });
      s.queue.push(`m [dispatch-token ${T(n)}]`);
      s.busySeq = [true, false];
      return s;
    };

    test("confirmed: bootstrapped:true is written into front.json under the lock, the other fields kept", async () => {
      setFront({ sessionId: "f", bootstrapped: false, extra: 1 });
      busyThenLands(20);
      const deps = buildDeps(e.env, e.io);
      const trace = [];
      const lock = deps.lock;
      deps.lock = (fn) =>
        lock(async (ctx) => {
          trace.push("in");
          try {
            return await fn(ctx);
          } finally {
            trace.push("out");
          }
        });
      const writeFront = deps.writeFront;
      deps.writeFront = (f) => {
        trace.push("write");
        writeFront(f);
      };
      const r = await runConfirm(T(20), bootHandoff(20, "f"), deps);
      assert.deepEqual([r.out.delivered, r.out.bootstrapMarked], ["confirmed", true]);
      assert.deepEqual(trace, ["in", "write", "out"]);
      assert.deepEqual(frontJson(), { sessionId: "f", bootstrapped: true, extra: 1 });
      assert.equal(existsSync(join(e.home, "dispatch.lock")), false);
    });

    test("front.json naming another front, already bootstrapped, or missing: left alone", async () => {
      for (const [n, data] of [
        [21, { sessionId: "other", bootstrapped: false }],
        [22, { sessionId: "f", bootstrapped: true }],
        [23, { sessionId: "f" }],
        [24, null],
      ]) {
        rmSync(join(e.home, "front.json"), { force: true });
        if (data) setFront(data);
        e.hub.sessions.clear();
        busyThenLands(n);
        const r = await runConfirm(T(n), bootHandoff(n, "f"), buildDeps(e.env, e.io));
        assert.deepEqual([r.out.delivered, r.out.bootstrapMarked], ["confirmed", false], String(n));
        if (data) assert.deepEqual(frontJson(), data, String(n));
        else assert.equal(existsSync(join(e.home, "front.json")), false);
      }
    });

    test("not confirmed (lost): front.json stays bootstrapped:false; a lock that cannot be had writes nothing and the confirmer still exits 0", async () => {
      setFront({ sessionId: "f", bootstrapped: false });
      e.hub.add("f", { dropIdle: 99 });
      const lost = await runConfirm(T(25), bootHandoff(25, "f"), buildDeps(e.env, { ...e.io, gapMs: 0 }));
      assert.deepEqual([lost.out.delivered, lost.out.bootstrapMarked], [false, undefined]);
      assert.deepEqual(frontJson(), { sessionId: "f", bootstrapped: false });

      e.hub.sessions.clear();
      busyThenLands(26);
      // A live owner holds dispatch.lock: the waiter gives up (lock_timeout) and nothing is written.
      writeFileSync(join(e.home, "dispatch.lock"), JSON.stringify({ pid: process.pid, startedAt: e.clock.now(), nonce: "n" }));
      const held = await runConfirm(T(26), bootHandoff(26, "f"), buildDeps(e.env, { ...e.io, lockOpts: { maxWaitMs: 1000 } }));
      assert.deepEqual([held.exitCode, held.out.delivered, held.out.bootstrapMarked], [0, "confirmed", undefined]);
      assert.deepEqual(frontJson(), { sessionId: "f", bootstrapped: false });
    });

    test("spawnConfirmer writes bootstrapFront into the handoff only when given", () => {
      const deps = buildDeps(e.env, e.io);
      deps.spawnConfirmer(queued("f", T(27)), { notifyFront: false, bootstrapFront: "f" });
      deps.spawnConfirmer(queued("w", T(28)), { notifyFront: true, frontId: "f" });
      assert.deepEqual(JSON.parse(readFileSync(e.spawned[0].args[3], "utf8")).bootstrapFront, "f");
      assert.equal("bootstrapFront" in JSON.parse(readFileSync(e.spawned[1].args[3], "utf8")), false);
    });
  });

  test("the fixed frontId: a later front.json naming another front does not redirect the lost notice", async () => {
    const old = e.hub.add("old-front");
    const replacement = e.hub.add("new-front");
    e.writeFront("new-front");
    e.hub.add("w", { dropIdle: 99 });
    await runConfirm(T(12), handoff(queued("w", T(12)), true, "old-front"), buildDeps(e.env, { ...e.io, gapMs: 0 }));
    assert.equal(old.history.length, 1);
    assert.equal(replacement.history.length, 0);
  });

  test("a dead target ends the watch (liveness rule) and is reported", async () => {
    e.writeFront("front");
    const front = e.hub.add("front");
    const r = await runConfirm(T(5), handoff(queued("gone", T(5)), true, "front"), buildDeps(e.env, { ...e.io, gapMs: 0 }));
    assert.deepEqual([r.out.delivered, r.out.reason], [false, "dead"]);
    assert.match(front.history[0].text, new RegExp(`gone.*${T(5)}.*dead`));
  });

  test("a never-prompted target whose reload wrapper names its missing file is dead, not watched for 30 minutes", async () => {
    e.writeFront("front");
    e.hub.add("front");
    e.psRows = reloadWrapperRows("gone2", "pi");
    const r = await runConfirm(T(11), handoff(queued("gone2", T(11)), true, "front"), buildDeps(e.env, { ...e.io, gapMs: 0 }));
    assert.deepEqual([r.out.delivered, r.out.reason], [false, "dead"]);
  });

  test("a handoff for another token is refused (and removed: it was this token's file)", async () => {
    const file = join(e.home, "confirm", `${T(8)}.json`);
    renameSync(handoff(queued("w", T(6)), false), file);
    const r = await e.run("_confirm", T(8), file);
    assert.equal(r.code, 2);
    assert.equal(existsSync(file), false);
    assert.equal(e.hub.calls.length, 0);
  });

  test("a foreign path or a malformed token is refused with exit 2 and the file survives", async () => {
    const foreign = join(e.base, "precious.txt");
    writeFileSync(foreign, "keep me");
    const mine = handoff(queued("w", T(9)), false);
    const rel = relative(process.cwd(), mine);
    const cases = [
      ["foreign path", T(9), foreign],
      ["a confirm-dir file of another token", T(10), mine],
      ["right dir, escaping name", "x", join(e.home, "confirm", "x.json")],
      ["not a uuid", "../../precious", foreign],
      ["a uuid with a path suffix", `${T(9)}/x`, mine],
      ["traversal that resolves elsewhere", T(9), join(e.home, "confirm", "..", "..", "precious.txt")],
    ];
    for (const [what, token, file] of cases) {
      const out = [];
      const code = await main(["_confirm", token, file], { ...e.io, stdout: (x) => out.push(x) });
      assert.equal(code, 2, what);
      assert.deepEqual(out, [], what);
    }
    assert.equal(readFileSync(foreign, "utf8"), "keep me");
    assert.ok(existsSync(mine));
    assert.equal(e.hub.calls.length, 0);
    // The same file under another spelling of its path is accepted (compared after resolution).
    e.hub.add("w");
    e.hub.sessions.get("w").history.push({ role: "user", text: `m [dispatch-token ${T(9)}]` });
    const ok = await runConfirm(T(9), rel, buildDeps(e.env, e.io));
    assert.equal(ok.out.delivered, "confirmed");
    assert.equal(existsSync(mine), false);
  });

  test("the real detached spawn: a child in its own process group runs _confirm and exits", async () => {
    // Busy and without the token: the child keeps watching until the token is pushed below,
    // so it is certainly alive when its process group is read.
    const s = e.hub.add("w", { busy: true });
    const polled = deferred();
    const listener = e.hub.server.listeners("request")[0];
    e.hub.server.removeAllListeners("request");
    e.hub.server.on("request", (req, res) => {
      if (req.url.startsWith("/s/w/api/history")) polled.resolve();
      listener(req, res);
    });
    const children = [];
    const deps = buildDeps(e.env, {
      spawn: (...args) => {
        const c = spawn(...args);
        children.push(c);
        return c;
      },
    });
    const pid = deps.spawnConfirmer(queued("w", T(7)), { notifyFront: false });
    assert.equal(children[0].pid, pid);
    const exited = once(children[0], "exit");
    await polled.promise;
    const ps = spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" });
    assert.equal(ps.status, 0);
    assert.equal(Number(ps.stdout.trim()), pid); // detached: its own process group, out of reach of the bash tool's tree kill
    s.history.push({ role: "user", text: `now there [dispatch-token ${T(7)}]` });
    assert.deepEqual(await exited, [0, null]);
    assert.ok(e.hub.callsTo(/\/s\/w\/api\/history/).length >= 1);
    assert.equal(existsSync(join(e.home, "confirm", `${T(7)}.json`)), false);
  });
});

describe("as a process", () => {
  const cli = (args, env) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.on("exit", (code) => resolve({ code, out: JSON.parse(out) }));
    });
  test("exit codes 0 / 1 / 2 and one JSON line on stdout", async () => {
    e.hub.add("w", { sessionName: "ENG-60 w" });
    const ok = await cli(["ls"], e.env);
    assert.equal(ok.code, 0);
    assert.equal(ok.out.sessions[0].sessionId, "w");
    const refused = await cli(["send", "--session", "ghost", "--message", "x"], e.env);
    assert.deepEqual([refused.code, refused.out.error], [1, "session_not_found"]);
    const usage = await cli(["nope"], e.env);
    assert.equal(usage.code, 2);
  });
});
