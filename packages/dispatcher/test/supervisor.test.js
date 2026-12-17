import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { DELIVER_DEADLINE_MS } from "../src/deliver.js";
import { HUB_TIMEOUT_MS } from "../src/hub-client.js";
import { LOCK_HOLD_DEADLINE_MS, LOCK_WAIT_MS } from "../src/lock.js";
import {
  BACKOFF_MS,
  backoffMs,
  CREATE_RETRY_MS,
  confirmerAlive,
  createSupervisor,
  INIT_FRONT_TIMEOUT_MS,
  initFrontRunner,
  parseCliOut,
  SESSION_FILE_MISS_TTL_MS,
} from "../src/supervisor.js";
import { deferred } from "./helpers/fake-hub.js";

const T0 = 1_700_000_000_000;
const created = (id, extra = {}) => ({ code: 0, signal: null, error: null, out: { action: "created", sessionId: id, delivered: "confirmed", confirmed: true, attempts: 1, token: "tk", ...extra } });
const failed = (error = "lock_timeout") => ({ code: 1, signal: null, error: null, out: { error } });

/**
 * A supervisor over in-memory deps: `list` (ids in the hub list), `front`
 * (front.json or null), `files` (ids with a session file), `results` (what
 * the next init-front runs return: an object, a function (called), or a
 * promise), `procs` (pid -> {lstart, args}). `step()` = one tick, the run it
 * started settled, then the clock moves one poll on.
 */
function harness({ cfg = {}, list = [], front = null, files = [], results = [] } = {}) {
  const h = {
    t: T0,
    list,
    front,
    frontError: null,
    hubError: null,
    files: new Set(files),
    results,
    calls: [],
    runOpts: [],
    logs: [],
    procs: new Map(),
  };
  h.deps = {
    listSessions: async () => {
      if (h.hubError) throw h.hubError;
      return h.list.map((sessionId) => ({ sessionId }));
    },
    readFront: () => {
      if (h.frontError) throw h.frontError;
      return h.front;
    },
    hasSessionFile: (id) => h.files.has(id),
    runInitFront: async (opts) => {
      h.calls.push(h.t);
      h.runOpts.push(opts);
      const r = h.results.length ? h.results.shift() : failed();
      return typeof r === "function" ? r() : r;
    },
    procStart: (pid) => h.procs.get(pid)?.lstart ?? null,
    procArgs: (pid) => h.procs.get(pid)?.args ?? null,
    now: () => h.t,
    sleep: async () => {},
    log: (line) => h.logs.push(line),
  };
  h.cfg = { pollMs: 1000, missTicks: 2, bootstrapMax: 3, createMax: 3, logTicks: false, ...cfg };
  h.sup = createSupervisor(h.deps, h.cfg);
  h.step = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      await h.sup.tick();
      if (h.sup.inFlight) await h.sup.inFlight;
      h.t += h.cfg.pollMs;
    }
  };
  /** Step until `pred()` or `max` steps; returns the steps taken. */
  h.stepUntil = async (pred, max = 100000) => {
    let n = 0;
    while (!pred() && n < max) {
      await h.step();
      n++;
    }
    return n;
  };
  h.logged = (re) => h.logs.filter((l) => re.test(l));
  return h;
}

describe("constants and helpers", () => {
  test("the init-front timeout is derived from the CLI's constants, above its worst case of about 497 s (520 s)", () => {
    assert.equal(INIT_FRONT_TIMEOUT_MS, LOCK_WAIT_MS + LOCK_HOLD_DEADLINE_MS + 2 * DELIVER_DEADLINE_MS + HUB_TIMEOUT_MS + 60000);
    assert.equal(INIT_FRONT_TIMEOUT_MS, 520000);
  });
  test("backoff 5 s, 30 s, 5 min, then 5 min (cap)", () => {
    assert.deepEqual(BACKOFF_MS, [5000, 30000, 300000]);
    assert.deepEqual([1, 2, 3, 4, 9].map(backoffMs), [5000, 30000, 300000, 300000, 300000]);
  });
  test("parseCliOut: the last line as a JSON object, else null", () => {
    const cases = [
      ['{"action":"kept","sessionId":"f"}\n', { action: "kept", sessionId: "f" }],
      ['noise\n{"a":1}\n\n', { a: 1 }],
      ["[1]\n", null],
      ["null", null],
      ["not json", null],
      ["", null],
      [undefined, null],
    ];
    for (const [stdout, want] of cases) assert.deepEqual(parseCliOut(stdout), want, String(stdout));
  });
  test("confirmerAlive: same pid, same lstart and argv `_confirm <token>`", () => {
    const procs = new Map([[7, { lstart: "Mon 1", args: "node /x/bin/dispatch.js _confirm tok-1 /h/confirm/tok-1.json" }]]);
    const io = { procStart: (p) => procs.get(p)?.lstart ?? null, procArgs: (p) => procs.get(p)?.args ?? null };
    const cases = [
      ["alive", { pid: 7, lstart: "Mon 1", token: "tok-1" }, true],
      ["pid reused (other start time)", { pid: 7, lstart: "Sun 0", token: "tok-1" }, false],
      ["another confirmer's argv", { pid: 7, lstart: "Mon 1", token: "tok-2" }, false],
      ["gone", { pid: 8, lstart: "Mon 1", token: "tok-1" }, false],
      ["start time never read", { pid: 7, lstart: null, token: "tok-1" }, false],
      ["none recorded", undefined, false],
    ];
    for (const [what, c, want] of cases) assert.equal(confirmerAlive(c, io), want, what);
    procs.set(9, { lstart: "Mon 1", args: null });
    assert.equal(confirmerAlive({ pid: 9, lstart: "Mon 1", token: "tok-1" }, io), false);
  });
});

describe("the init-front child (initFrontRunner)", () => {
  const recordingExec = (reply) => {
    const calls = [];
    const execFile = (file, args, opts, cb) => {
      calls.push({ file, args, opts });
      setImmediate(() => reply(cb));
    };
    return { calls, execFile };
  };

  test("argv, options and the mkdir of the state dir before the spawn; --no-kept-bootstrap unless keptBootstrap; --cwd only when FRONT_CWD is set", async () => {
    for (const [frontCwd, runOpts, extra] of [
      [null, undefined, ["--no-kept-bootstrap"]],
      [null, { keptBootstrap: false }, ["--no-kept-bootstrap"]],
      [null, { keptBootstrap: true }, []],
      ["/iso/front", undefined, ["--no-kept-bootstrap", "--cwd", "/iso/front"]],
      ["/iso/front", { keptBootstrap: true }, ["--cwd", "/iso/front"]],
    ]) {
      const order = [];
      const { calls, execFile } = recordingExec((cb) => cb(null, '{"action":"kept","sessionId":"f"}\n', ""));
      const run = initFrontRunner({
        execFile: (...a) => {
          order.push("exec");
          execFile(...a);
        },
        mkdir: (p, o) => order.push(["mkdir", p, o]),
        nodePath: "/bin/node",
        dispatchBin: "/pkg/bin/dispatch.js",
        dispatcherHome: "/state",
        frontCwd,
        env: { A: "1" },
      });
      const r = await run(runOpts);
      assert.deepEqual(order, [["mkdir", "/state", { recursive: true }], "exec"]);
      assert.deepEqual(calls[0], {
        file: "/bin/node",
        args: ["/pkg/bin/dispatch.js", "init-front", ...extra],
        opts: { cwd: "/state", env: { A: "1" }, timeout: INIT_FRONT_TIMEOUT_MS, killSignal: "SIGKILL" },
      });
      assert.deepEqual(r, { code: 0, signal: null, out: { action: "kept", sessionId: "f" }, error: null });
    }
  });

  test("outcomes: a non-zero exit with its JSON, unparsable stdout, the timeout kill, another signal, a spawn error, a failed mkdir", async () => {
    const err = (fields) => Object.assign(new Error("Command failed"), fields);
    const cases = [
      ["exit 1 + JSON", (cb) => cb(err({ code: 1 }), '{"error":"lock_timeout"}\n'), { code: 1, signal: null, out: { error: "lock_timeout" }, error: null }],
      ["exit 0, garbage", (cb) => cb(null, "garbage"), { code: 0, signal: null, out: null, error: "unparsable stdout" }],
      ["exit 1, nothing", (cb) => cb(err({ code: 1 }), ""), { code: 1, signal: null, out: null, error: "unparsable stdout" }],
      ["timeout", (cb) => cb(err({ code: null, killed: true, signal: "SIGKILL" }), ""), { code: null, signal: "SIGKILL", out: null, error: "timeout after 1234 ms (SIGKILL)" }],
      ["killed by someone", (cb) => cb(err({ code: null, killed: false, signal: "SIGTERM" }), ""), { code: null, signal: "SIGTERM", out: null, error: "killed by SIGTERM" }],
      ["spawn error", (cb) => cb(err({ code: "ENOENT" }), ""), { code: null, signal: null, out: null, error: "ENOENT" }],
      ["no code at all", (cb) => cb(err({}), ""), { code: null, signal: null, out: null, error: "Command failed" }],
    ];
    for (const [what, reply, want] of cases) {
      const { execFile } = recordingExec(reply);
      const run = initFrontRunner({ execFile, mkdir: () => {}, nodePath: "n", dispatchBin: "d", dispatcherHome: "/s", env: {}, timeoutMs: 1234 });
      assert.deepEqual(await run(), want, what);
    }
    let spawned = false;
    const run = initFrontRunner({
      execFile: () => (spawned = true),
      mkdir: () => {
        throw new Error("EACCES");
      },
      nodePath: "n",
      dispatchBin: "d",
      dispatcherHome: "/s",
      env: {},
    });
    assert.deepEqual(await run(), { code: null, signal: null, out: null, error: "mkdir /s: EACCES" });
    assert.equal(spawned, false);
  });

  describe("real execFile, fresh install (the state dir does not exist yet)", () => {
    const base = mkdtempSync(join(tmpdir(), "disp-sup-"));
    after(() => rmSync(base, { recursive: true, force: true }));
    // Stands in for bin/dispatch.js: prints its argv and cwd the way the CLI prints its JSON.
    const stub = join(base, "stub.js");
    writeFileSync(stub, 'console.log(JSON.stringify({ action: "created", sessionId: "f1", argv: process.argv.slice(2), cwd: process.cwd() }));\n');
    const opts = (home, mkdir) => ({ execFile, mkdir, nodePath: process.execPath, dispatchBin: stub, dispatcherHome: home, env: { PATH: process.env.PATH } });

    test("with the mkdir: the child runs in the new state dir", async () => {
      const home = join(base, "a", "disp");
      const r = await initFrontRunner(opts(home, mkdirSync))();
      assert.equal(r.code, 0);
      assert.deepEqual(r.out.argv, ["init-front", "--no-kept-bootstrap"]);
      assert.ok(existsSync(home));
      assert.equal(r.out.cwd.endsWith("/a/disp"), true);
    });

    test("without it every spawn fails with ENOENT (why the mkdir is there)", async () => {
      const home = join(base, "b", "disp");
      const r = await initFrontRunner(opts(home, () => {}))();
      assert.deepEqual(r, { code: null, signal: null, out: null, error: "ENOENT" });
    });

    test("a hung child is SIGKILLed at the timeout", async () => {
      const hang = join(base, "hang.js");
      writeFileSync(hang, "setInterval(() => {}, 1000);\n");
      const r = await initFrontRunner({ ...opts(join(base, "c"), mkdirSync), dispatchBin: hang, timeoutMs: 200 })();
      assert.deepEqual(r, { code: null, signal: "SIGKILL", out: null, error: "timeout after 200 ms (SIGKILL)" });
    });
  });
});

describe("supervisor: when init-front runs", () => {
  test("a listed front is healthy: nothing runs and nothing is logged", async () => {
    const h = harness({ list: ["f"], front: { sessionId: "f" } });
    await h.step(10);
    assert.deepEqual([h.calls.length, h.logs], [0, []]);
  });

  for (const missTicks of [1, 2, 3]) {
    test(`missTicks=${missTicks}: fewer misses do nothing, that many run init-front exactly once, then the reopened front is healthy`, async () => {
      const h = harness({ cfg: { missTicks }, front: { sessionId: "f" }, files: ["f"] });
      h.results.push(() => {
        h.list = ["f"];
        return { code: 0, signal: null, error: null, out: { action: "reopened", sessionId: "f", delivered: "confirmed", token: "tk" } };
      });
      await h.step(missTicks - 1);
      assert.equal(h.calls.length, 0);
      await h.step();
      assert.equal(h.calls.length, 1);
      await h.step(10);
      assert.equal(h.calls.length, 1);
      assert.deepEqual(h.logs, [
        `front f not listed for ${missTicks} ticks: running init-front`,
        "init-front done: action=reopened exit=0 sessionId=f delivered=confirmed token=tk",
      ]);
    });
  }

  test("no front.json is a miss: init-front creates the front; its log line carries action, exit, sessionId, confirmerPid and token", async () => {
    const h = harness();
    h.results.push(() => {
      h.front = { sessionId: "n1", bootstrapped: false };
      h.list = ["n1"];
      return created("n1", { delivered: "queued", confirmed: false, confirmerPid: 4321 });
    });
    await h.step(8);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.logs.slice(0, 2), [
      "front (no front.json) not listed for 2 ticks: running init-front",
      "init-front done: action=created exit=0 sessionId=n1 delivered=queued confirmerPid=4321 token=tk",
    ]);
  });

  test("after a successful create or reopen a new absence needs missTicks misses again (a lagging hub list is no rerun)", async () => {
    // A poll longer than the first backoff step: only the misses decide here.
    const h = harness({ cfg: { pollMs: 10000 }, front: { sessionId: "f" }, files: ["f"] });
    h.results.push({ code: 0, signal: null, error: null, out: { action: "reopened", sessionId: "f", delivered: "confirmed" } });
    await h.step(2);
    assert.equal(h.calls.length, 1);
    await h.step(); // still not listed: miss 1 of a new absence
    assert.equal(h.calls.length, 1);
    await h.step();
    assert.equal(h.calls.length, 2);
  });

  test("every miss run passes --no-kept-bootstrap (keptBootstrap false): created, reopened, kept and failed alike", async () => {
    const h = harness({ front: { sessionId: "f" }, files: ["f"] });
    h.results.push({ code: 0, signal: null, error: null, out: { action: "kept", sessionId: "f" } }, failed(), { code: 0, signal: null, error: null, out: { action: "reopened", sessionId: "f", delivered: "confirmed" } });
    await h.stepUntil(() => h.calls.length === 4);
    assert.deepEqual(h.runOpts, Array(4).fill({ keptBootstrap: false }));
  });

  test("front_json_corrupt: never runs, logged once, resets the misses; readable again counts afresh", async () => {
    const h = harness({ front: { sessionId: "f" }, files: ["f"] });
    await h.step(); // miss 1
    h.frontError = Object.assign(new Error("front_json_corrupt"), { code: "front_json_corrupt" });
    await h.step(10);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.logs, ["front.json unreadable (front_json_corrupt): never creating a second front; fix or remove it"]);
    h.frontError = null;
    await h.step(); // miss 1 again (reset), not 2
    assert.equal(h.calls.length, 0);
    await h.step();
    assert.equal(h.calls.length, 1);
    assert.equal(h.logs[1], "front.json readable again");
    h.frontError = new Error("EACCES");
    await h.step();
    assert.equal(h.logs.at(-1), "front.json unreadable (EACCES): never creating a second front; fix or remove it");
  });

  test("hub unreachable: nothing (also without a front.json), misses reset, one line per outage", async () => {
    const h = harness();
    await h.step(); // miss 1
    h.hubError = new Error("ECONNREFUSED");
    await h.step(10);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.logs, ["hub unreachable (ECONNREFUSED): doing nothing until it answers"]);
    h.hubError = null;
    await h.step(); // miss 1 again
    assert.equal(h.calls.length, 0);
    assert.equal(h.logs[1], "hub reachable again");
    await h.step();
    assert.equal(h.calls.length, 1);
    h.hubError = "plain";
    await h.step(3);
    assert.equal(h.logged(/^hub unreachable/).length, 2);
    assert.equal(h.logs.at(-1), "hub unreachable (plain): doing nothing until it answers");
  });

  test("one init-front in flight: ticks during it are skipped (logTicks shows them), no second run", async () => {
    const h = harness({ cfg: { logTicks: true } });
    const gate = deferred();
    h.results.push(() => gate.promise);
    await h.sup.tick();
    await h.sup.tick();
    assert.equal(h.calls.length, 1);
    const running = h.sup.inFlight;
    for (let i = 0; i < 5; i++) await h.sup.tick();
    assert.equal(h.calls.length, 1);
    h.front = { sessionId: "n1" };
    h.list = ["n1"];
    gate.resolve(created("n1"));
    await running;
    assert.equal(h.sup.inFlight, null);
    await h.step(3);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.logged(/^tick /), [
      "tick 1 front=none listed=false",
      "tick 2 front=none listed=false",
      "tick 3 init-front=running",
      "tick 4 init-front=running",
      "tick 5 init-front=running",
      "tick 6 init-front=running",
      "tick 7 init-front=running",
      "tick 8 front=n1 listed=true",
      "tick 9 front=n1 listed=true",
      "tick 10 front=n1 listed=true",
    ]);
  });

  test("logTicks: one line per tick also while the hub is down or front.json is unreadable; off: no tick lines", async () => {
    const h = harness({ cfg: { logTicks: true }, list: ["f"], front: { sessionId: "f" } });
    await h.step();
    h.hubError = new Error("down");
    await h.step();
    h.hubError = null;
    h.frontError = new Error("x");
    await h.step();
    assert.deepEqual(h.logged(/^tick /), ["tick 1 front=f listed=true", "tick 2 hub=down", "tick 3 front.json=unreadable"]);
    const quiet = harness({ list: ["f"], front: { sessionId: "f" } });
    await quiet.step(5);
    assert.deepEqual(quiet.logs, []);
  });
});

describe("supervisor: backoff", () => {
  test("failed runs back off 5 s, 30 s, 5 min, then every 5 min; it resets only after missTicks listed ticks in a row", async () => {
    // The front's session file exists (reopen path): the create-failure cap does not apply.
    const h = harness({ front: { sessionId: "f" }, files: ["f"] });
    await h.stepUntil(() => h.calls.length === 6);
    const gaps = h.calls.slice(1).map((t, i) => t - h.calls[i]);
    assert.deepEqual(gaps, [5000, 30000, 300000, 300000, 300000]);
    assert.equal(h.calls[0], T0 + 1000); // the second tick
    assert.equal(h.logged(/^init-front failed: action=- exit=1 error=lock_timeout; next attempt not before /).length, 6);
    assert.ok(h.logs.includes(`init-front failed: action=- exit=1 error=lock_timeout; next attempt not before ${new Date(h.calls[5] + 300000).toISOString()}`));

    // Listed for one tick only: the 5-minute backoff still holds.
    const last = h.calls[5];
    h.list = ["f"];
    await h.step();
    h.list = [];
    await h.stepUntil(() => h.calls.length === 7);
    assert.equal(h.calls[6] - last, 300000);

    // Listed for missTicks ticks: reset, the next failure waits 5 s again (and two misses run at once).
    h.list = ["f"];
    await h.step(2);
    h.list = [];
    const before = h.t;
    await h.stepUntil(() => h.calls.length === 8);
    assert.equal(h.calls[7], before + 1000);
    await h.stepUntil(() => h.calls.length === 9);
    assert.equal(h.calls[8] - h.calls[7], 5000);
  });

  test("kept while the front is still not listed: wait (the liveness rule says it is coming back), with the backoff", async () => {
    const h = harness({ front: { sessionId: "f" }, files: ["f"] });
    for (let i = 0; i < 3; i++) h.results.push({ code: 0, signal: null, error: null, out: { action: "kept", sessionId: "f" } });
    await h.stepUntil(() => h.calls.length === 3);
    assert.deepEqual([h.calls[1] - h.calls[0], h.calls[2] - h.calls[1]], [5000, 30000]);
    assert.equal(h.logged(/^init-front done: action=kept exit=0 sessionId=f; next attempt not before /).length, 3);
  });

  test("every kind of failure is logged with its error and backs off", async () => {
    const cases = [
      ["non-zero exit", failed("hub_unavailable"), "action=- exit=1 error=hub_unavailable"],
      ["unparsable stdout", { code: 0, signal: null, out: null, error: "unparsable stdout" }, "action=- exit=0 error=unparsable stdout"],
      ["timeout", { code: null, signal: "SIGKILL", out: null, error: "timeout after 520000 ms (SIGKILL)" }, "action=- exit=- error=timeout after 520000 ms (SIGKILL)"],
      ["an exit-0 JSON that is no action", { code: 0, signal: null, error: null, out: { action: "candidates" } }, "action=candidates exit=0"],

      [
        "the runner throws",
        () => {
          throw new Error("boom");
        },
        "action=- exit=- error=boom",
      ],
    ];
    for (const [what, result, fields] of cases) {
      const h = harness({ front: { sessionId: "f" }, files: ["f"], results: [result] });
      await h.stepUntil(() => h.calls.length === 2);
      assert.equal(h.calls[1] - h.calls[0], 5000, what);
      assert.equal(h.logs[1], `init-front failed: ${fields}; next attempt not before ${new Date(h.calls[0] + 5000).toISOString()}`, what);
    }
  });

  test("a successful revival backs off too: a front dying right after every reopen comes back at 5 s, 30 s, 5 min, then every 5 min; missTicks listed ticks reset it", async () => {
    const h = harness({ front: { sessionId: "f" }, files: ["f"] });
    // Each reopen shows the front in the list for one tick only, then it is gone again.
    let shown = 0;
    h.deps.listSessions = async () => (shown-- > 0 ? [{ sessionId: "f" }] : []);
    const reopen = () => {
      shown = 1;
      return { code: 0, signal: null, error: null, out: { action: "reopened", sessionId: "f", delivered: "confirmed", token: "tk" } };
    };
    for (let i = 0; i < 20; i++) h.results.push(reopen);
    await h.stepUntil(() => h.calls.length === 5);
    assert.deepEqual(
      h.calls.slice(1).map((t, i) => t - h.calls[i]),
      [5000, 30000, 300000, 300000],
    );
    assert.equal(h.logged(/^init-front done: action=reopened exit=0 sessionId=f delivered=confirmed token=tk$/).length, 5);

    // Listed missTicks ticks in a row: reset; the next death is acted on after missTicks misses, then 5 s.
    await h.stepUntil(() => h.t >= h.calls[4] + 300000);
    shown = 2;
    const before = h.t;
    await h.stepUntil(() => h.calls.length === 7);
    assert.deepEqual([h.calls[5] - before, h.calls[6] - h.calls[5]], [3000, 5000]);
  });

  test("created or reopened with its bootstrap lost (exit 1) is a bootstrap failure: logged so, and no create failure (the front exists)", async () => {
    const h = harness({ cfg: { createMax: 1 } });
    const lostCreate = (id) => () => {
      // The new front dies at once with no session file: the next run is on the create path again.
      h.front = { sessionId: id, bootstrapped: false };
      return { code: 1, signal: null, error: null, out: { action: "created", sessionId: id, delivered: false, attempts: 3, token: "t", reason: "timeout" } };
    };
    h.results.push(lostCreate("n1"), lostCreate("n2"), lostCreate("n3"));
    await h.stepUntil(() => h.calls.length === 3, 1000);
    assert.equal(h.calls.length, 3);
    assert.ok(h.calls[2] - h.calls[0] < CREATE_RETRY_MS);
    assert.deepEqual(h.logged(/^(bootstrap failed|init-front failed|not running)/), [
      "bootstrap failed: action=created exit=1 sessionId=n1 delivered=false reason=timeout token=t",
      "bootstrap failed: action=created exit=1 sessionId=n2 delivered=false reason=timeout token=t",
      "bootstrap failed: action=created exit=1 sessionId=n3 delivered=false reason=timeout token=t",
    ]);
  });
});

describe("supervisor: the negative session-file cache", () => {
  test("a capped create state probes the session files once per SESSION_FILE_MISS_TTL_MS, not every tick; a file that appears counts after it", async () => {
    const h = harness({ cfg: { createMax: 1 }, front: { sessionId: "g" } });
    let probes = 0;
    h.deps.hasSessionFile = (id) => {
      probes++;
      return h.files.has(id);
    };
    await h.step(2); // the first run (fails): capped from now on
    assert.deepEqual([h.calls.length, probes], [1, 1]);
    await h.stepUntil(() => h.t >= T0 + 1000 + SESSION_FILE_MISS_TTL_MS);
    assert.equal(probes, 1);
    await h.step();
    assert.equal(probes, 2);
    // The file shows up: after the cached window it is the reopen path again (not capped).
    h.files.add("g");
    await h.stepUntil(() => h.calls.length === 2, SESSION_FILE_MISS_TTL_MS / 1000 + 10);
    assert.equal(h.calls.length, 2);
    assert.ok(h.calls[1] - T0 < 2 * SESSION_FILE_MISS_TTL_MS + 5000);
    assert.equal(probes, 3);
  });
});

describe("supervisor: create-failure cap", () => {
  for (const [what, front, files] of [
    ["no front.json", null, []],
    ["front.json whose id has no session file", { sessionId: "g" }, []],
  ]) {
    test(`${what}: after createMax failed runs in a row, one attempt per hour, the skip logged once per hour; a listed front resets the count`, async () => {
      const h = harness({ cfg: { pollMs: 60000 }, front, files });
      await h.stepUntil(() => h.calls.length === 3);
      const third = h.calls[2];
      await h.stepUntil(() => h.calls.length === 4);
      assert.equal(h.calls[3] - third, CREATE_RETRY_MS);
      const capLines = h.logged(/^not running init-front: \d failed create runs in a row/);
      assert.deepEqual(capLines, [`not running init-front: 3 failed create runs in a row; next attempt not before ${new Date(third + CREATE_RETRY_MS).toISOString()}`]);
      await h.stepUntil(() => h.calls.length === 5);
      assert.equal(h.calls[4] - h.calls[3], CREATE_RETRY_MS);
      assert.equal(h.logged(/^not running init-front: 4 failed create runs in a row/).length, 1);

      // A tick that sees the front listed resets the count: runs follow the backoff again.
      h.list = [front?.sessionId ?? "x"];
      h.front = front ?? { sessionId: "x" };
      await h.step();
      h.list = [];
      h.front = front;
      await h.stepUntil(() => h.calls.length === 8);
      assert.ok(h.calls[7] - h.calls[4] < CREATE_RETRY_MS);
      assert.ok(h.calls[7] - h.calls[6] <= 300000);
    });
  }

  test("a successful create resets the count (createMax 2: fail, create, then two more create-path runs before the cap)", async () => {
    const h = harness({ cfg: { pollMs: 60000, createMax: 2 } });
    h.results.push(failed(), () => {
      h.front = { sessionId: "n1" };
      h.list = ["n1"];
      return created("n1");
    });
    await h.stepUntil(() => h.calls.length === 2);
    // n1 dies without a session file: create path again.
    h.list = [];
    await h.stepUntil(() => h.calls.length === 4);
    assert.ok(h.calls[3] - h.calls[2] <= 300000);
    await h.stepUntil(() => h.calls.length === 5);
    assert.equal(h.calls[4] - h.calls[3], CREATE_RETRY_MS);
  });

  test("reopen-path failures (front.json's id has a session file) never count", async () => {
    const h = harness({ cfg: { pollMs: 60000, createMax: 1 }, front: { sessionId: "f" }, files: ["f"] });
    await h.stepUntil(() => h.calls.length === 6);
    assert.ok(h.calls.slice(1).every((t, i) => t - h.calls[i] <= 300000));
    assert.equal(h.logged(/^not running init-front/).length, 0);
  });
});

describe("supervisor: bootstrap retry", () => {
  const lost = (id, extra = {}) => ({ code: 1, signal: null, error: null, out: { action: "kept", sessionId: id, delivered: false, confirmed: false, attempts: 3, token: "tb", reason: "timeout", ...extra } });
  /** A supervisor whose create run made front n1 whose bootstrap ended with `result`. */
  async function afterCreate(result, cfg = {}, procs = []) {
    const h = harness({ cfg });
    for (const [pid, p] of procs) h.procs.set(pid, p);
    h.results.push(() => {
      h.front = { sessionId: "n1", bootstrapped: false };
      h.list = ["n1"];
      return typeof result === "function" ? result() : result;
    });
    await h.stepUntil(() => h.calls.length === 1);
    return h;
  }
  const CONFIRMER = [777, { lstart: "Mon", args: "node /p/bin/dispatch.js _confirm tk /h/confirm/tk.json" }];

  test("after delivered:false: retried once front.json said bootstrapped:false for missTicks listed ticks; own backoff and cap, not reset by listing", async () => {
    const h = await afterCreate({ code: 1, signal: null, error: null, out: { action: "created", sessionId: "n1", delivered: false, confirmed: false, attempts: 3, token: "t0", reason: "timeout" } });
    for (let i = 0; i < 5; i++) h.results.push(lost("n1"));
    await h.step(); // listed + not bootstrapped: 1 tick
    assert.equal(h.calls.length, 1);
    await h.step(); // 2 ticks: retry 1
    assert.equal(h.calls.length, 2);
    await h.stepUntil(() => h.calls.length === 4);
    assert.deepEqual([h.calls[2] - h.calls[1], h.calls[3] - h.calls[2]], [5000, 30000]);
    await h.step(400);
    assert.equal(h.calls.length, 4); // bootstrapMax = 3 retries
    assert.deepEqual(h.logged(/^front n1 not bootstrapped|giving up/), [
      "front n1 not bootstrapped, its last bootstrap was lost (timeout); retry 1/3: running init-front",
      "front n1 not bootstrapped, its last bootstrap was lost (timeout); retry 2/3: running init-front",
      "front n1 not bootstrapped, its last bootstrap was lost (timeout); retry 3/3: running init-front",
      "front n1 is still not bootstrapped after 3 retries; giving up (point it at the skill by hand)",
    ]);
    assert.equal(h.logged(/^init-front failed: action=kept exit=1 sessionId=n1 delivered=false reason=timeout token=tb; next bootstrap retry not before /).length, 3);
  });

  test("a confirmed retry ends it; a new front id starts a new count", async () => {
    const h = await afterCreate({ code: 1, signal: null, error: null, out: { action: "created", sessionId: "n1", delivered: false, attempts: 3, reason: "timeout" } });
    h.results.push(() => {
      h.front = { sessionId: "n1", bootstrapped: true };
      return { code: 0, signal: null, error: null, out: { action: "kept", sessionId: "n1", delivered: "confirmed", token: "tb" } };
    });
    await h.step(10);
    assert.equal(h.calls.length, 2);
    assert.equal(h.logged(/next bootstrap retry/).length, 0);

    // n1 is gone and its file too: a new front n2 whose bootstrap was lost; it gets its own retries.
    h.list = [];
    h.results.push(() => {
      h.front = { sessionId: "n2", bootstrapped: false };
      h.list = ["n2"];
      return { code: 1, signal: null, error: null, out: { action: "created", sessionId: "n2", delivered: false, attempts: 3, reason: "timeout" } };
    });
    await h.stepUntil(() => h.calls.length === 3);
    for (let i = 0; i < 3; i++) h.results.push(lost("n2"));
    await h.stepUntil(() => h.calls.length === 6);
    await h.step(400);
    assert.equal(h.calls.length, 6);
    assert.equal(h.logged(/^front n2 not bootstrapped, its last bootstrap was lost/).length, 3);
  });

  test("never retried: queued, no result, unreachable after a POST, another front's result, a restarted daemon (no evidence)", async () => {
    const cases = [
      ["queued", created("n1", { delivered: "queued", confirmed: false, confirmerPid: 777 }), null],
      ["no result (timeout kill)", { code: null, signal: "SIGKILL", out: null, error: "timeout" }, /^front n1 is not bootstrapped and no lost bootstrap is on record; not retrying$/],
      ["unreachable after a POST", { code: 1, signal: null, error: null, out: { action: "created", sessionId: "n1", delivered: false, attempts: 1, reason: "unreachable" } }, /may still be queued in pi/],
      ["another front's result", { code: 1, signal: null, error: null, out: { action: "created", sessionId: "other", delivered: false, attempts: 3, reason: "timeout" } }, /no lost bootstrap is on record/],
    ];
    for (const [what, result, logRe] of cases) {
      // The queued bootstrap's confirmer stays alive throughout.
      const h = await afterCreate(result, {}, [CONFIRMER]);
      for (let i = 0; i < 5; i++) h.results.push(lost("n1"));
      await h.step(50);
      assert.equal(h.calls.length, 1, what);
      if (logRe) assert.equal(h.logged(logRe).length, 1, what);
      else assert.equal(h.logs.length, 2, what);
    }
    const restarted = harness({ list: ["f"], front: { sessionId: "f", bootstrapped: false } });
    await restarted.step(20);
    assert.equal(restarted.calls.length, 0);
    assert.deepEqual(restarted.logs, ["front f is not bootstrapped and no lost bootstrap is on record; not retrying"]);
  });

  test("unreachable without a POST (attempts 0) is retried", async () => {
    const h = await afterCreate({ code: 1, signal: null, error: null, out: { action: "created", sessionId: "n1", delivered: false, attempts: 0, reason: "unreachable" } });
    await h.step(2);
    assert.equal(h.calls.length, 2);
  });

  test("bootstrapped:false must hold for missTicks ticks in a row: a not-listed tick in between restarts the count", async () => {
    const h = await afterCreate({ code: 1, signal: null, error: null, out: { action: "created", sessionId: "n1", delivered: false, attempts: 3, reason: "timeout" } }, { missTicks: 3 });
    h.files.add("n1");
    await h.step(2); // 2 of 3
    h.list = [];
    await h.step(); // a miss
    h.list = ["n1"];
    await h.step(2);
    assert.equal(h.calls.length, 1);
    await h.step();
    assert.equal(h.calls.length, 2);
  });

  test("a queued bootstrap: nothing while its confirmer lives; once it is gone and front.json still says false, one log line, no retry", async () => {
    const h = await afterCreate(created("n1", { delivered: "queued", confirmed: false, confirmerPid: 777 }), {}, [CONFIRMER]);
    for (let i = 0; i < 5; i++) h.results.push(lost("n1"));
    await h.step(10);
    assert.equal(h.logs.length, 2);
    h.procs.delete(777);
    await h.step(10);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.logged(/confirmer of its queued bootstrap/), [
      "front n1: the confirmer of its queued bootstrap (token tk) has ended and front.json still says bootstrapped:false; not retrying",
    ]);
  });

  test("a queued bootstrap whose confirmer marked the front just before exiting: no log (front.json is read again)", async () => {
    const h = await afterCreate(created("n1", { delivered: "queued", confirmed: false, confirmerPid: 777 }), {}, [CONFIRMER]);
    await h.step(); // bootstrapped:false, 1 of 2 ticks
    // The tick's read still says false; the confirmer wrote true and exited before the liveness check.
    let reads = 0;
    h.deps.readFront = () => ({ sessionId: "n1", bootstrapped: ++reads > 1 });
    h.procs.delete(777);
    await h.step();
    assert.equal(reads, 2);
    h.deps.readFront = () => ({ sessionId: "n1", bootstrapped: true });
    await h.step(10);
    assert.equal(h.calls.length, 1);
    assert.equal(h.logged(/confirmer of its queued bootstrap|not retrying/).length, 0);
  });

  test("a queued bootstrap seen gone while front.json just became unreadable: no log", async () => {
    const h = await afterCreate(created("n1", { delivered: "queued", confirmed: false, confirmerPid: 777 }), {}, [CONFIRMER]);
    await h.step();
    let reads = 0;
    h.deps.readFront = () => {
      if (++reads === 1) return { sessionId: "n1", bootstrapped: false };
      throw new Error("front_json_corrupt");
    };
    h.procs.delete(777);
    await h.step();
    assert.equal(reads, 2);
    assert.equal(h.logged(/confirmer of its queued bootstrap/).length, 0);
  });

  test("a queued result without a confirmerPid counts as a confirmer that is gone", async () => {
    const h = await afterCreate(created("n1", { delivered: "queued", confirmed: false }));
    await h.step(5);
    assert.deepEqual([h.calls.length, h.logged(/confirmer of its queued bootstrap/).length], [1, 1]);
  });

  test("a queued bootstrap (confirmer alive), the front unlisted for several ticks, the child keeping it: exactly one bootstrap in total", async () => {
    const h = await afterCreate(created("n1", { delivered: "queued", confirmed: false, confirmerPid: 777 }), {}, [CONFIRMER]);
    // The CLI as it decides: the front is not dead (kept); a kept front saying false gets a bootstrap
    // unless --no-kept-bootstrap (and loses it here: the worst case for the retry gate).
    let bootstraps = 1;
    const cli = (opts) => {
      if (opts.keptBootstrap && h.front.bootstrapped === false) {
        bootstraps++;
        return { code: 1, signal: null, error: null, out: { action: "kept", sessionId: "n1", delivered: false, attempts: 3, token: `b${bootstraps}`, reason: "timeout" } };
      }
      return { code: 0, signal: null, error: null, out: { action: "kept", sessionId: "n1" } };
    };
    h.deps.runInitFront = async (opts) => {
      h.calls.push(h.t);
      h.runOpts.push(opts);
      return cli(opts);
    };
    h.files.add("n1");
    h.list = [];
    await h.stepUntil(() => h.calls.length === 4);
    h.list = ["n1"];
    await h.step(50);
    assert.equal(bootstraps, 1);
    assert.equal(h.calls.length, 4);
    assert.deepEqual(h.runOpts, Array(4).fill({ keptBootstrap: false }));
    assert.equal(h.logged(/retry \d\/3/).length, 0);
  });

  test("a kept result with delivered:false (a CLI without the flag) never opens the retry while the queued bootstrap's confirmer lives, nor after", async () => {
    const h = await afterCreate(created("n1", { delivered: "queued", confirmed: false, confirmerPid: 777 }), {}, [CONFIRMER]);
    h.files.add("n1");
    h.list = [];
    h.results.push(lost("n1"));
    await h.stepUntil(() => h.calls.length === 2);
    h.list = ["n1"];
    await h.step(50);
    assert.equal(h.calls.length, 2);
    h.procs.delete(777);
    await h.step(50);
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.logged(/confirmer of its queued bootstrap|retry \d\/3|not retrying/), [
      "front n1: the confirmer of its queued bootstrap (token tk) has ended and front.json still says bootstrapped:false; not retrying",
    ]);
  });

  test("a reopen replaces the pi that held the queued bootstrap: its own lost bootstrap is retried, with the kept bootstrap allowed", async () => {
    const h = await afterCreate(created("n1", { delivered: "queued", confirmed: false, confirmerPid: 777 }), {}, [CONFIRMER]);
    h.files.add("n1");
    h.list = [];
    h.results.push(() => {
      h.list = ["n1"];
      return { code: 1, signal: null, error: null, out: { action: "reopened", sessionId: "n1", delivered: false, attempts: 3, token: "t2", reason: "timeout" } };
    });
    await h.stepUntil(() => h.calls.length === 3);
    assert.deepEqual(h.runOpts, [{ keptBootstrap: false }, { keptBootstrap: false }, { keptBootstrap: true }]);
    assert.equal(h.logged(/^front n1 not bootstrapped, its last bootstrap was lost \(timeout\); retry 1\/3/).length, 1);
  });

  test("a bootstrap retry that keeps an already bootstrapped front sends nothing: no failure, no 'next bootstrap retry'", async () => {
    const h = await afterCreate({ code: 1, signal: null, error: null, out: { action: "created", sessionId: "n1", delivered: false, attempts: 3, reason: "timeout" } });
    h.results.push(() => {
      // Another init-front bootstrapped it meanwhile: the retry's CLI finds it bootstrapped.
      h.front = { sessionId: "n1", bootstrapped: true };
      return { code: 0, signal: null, error: null, out: { action: "kept", sessionId: "n1" } };
    });
    await h.step(10);
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.runOpts[1], { keptBootstrap: true });
    assert.equal(h.logs.at(-1), "init-front done: action=kept exit=0 sessionId=n1");
    assert.equal(h.logged(/next bootstrap retry/).length, 0);
  });
});

describe("supervisor: the loop", () => {
  test("start() ticks every pollMs; stop() during a hub read spawns nothing and ends the loop", async () => {
    const h = harness();
    const slept = [];
    const block = deferred();
    let reads = 0;
    h.deps.listSessions = async () => {
      if (++reads === 2) await block.promise;
      return [];
    };
    h.deps.sleep = async (ms, signal) => {
      slept.push([ms, signal instanceof AbortSignal]);
    };
    const done = h.sup.start();
    assert.equal(h.sup.start(), done);
    while (reads < 2) await new Promise((r) => setImmediate(r));
    h.sup.stop();
    block.resolve();
    await done;
    assert.deepEqual([h.calls.length, slept], [0, [[1000, true]]]);
    await h.sup.tick();
    assert.equal(reads, 2);
  });

  test("stop() wakes a sleeping loop (abortable sleep); a stopped supervisor never ticks", async () => {
    const h = harness({ list: ["f"], front: { sessionId: "f" } });
    const sleeping = deferred();
    h.deps.sleep = (_ms, signal) =>
      new Promise((_, reject) => {
        sleeping.resolve();
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const done = h.sup.start();
    await sleeping.promise;
    h.sup.stop();
    await done;
    assert.equal(h.calls.length, 0);
  });

  test("a tick that throws is logged and the loop goes on", async () => {
    const h = harness({ front: { sessionId: "f" } });
    let probes = 0;
    h.deps.hasSessionFile = () => {
      if (++probes === 1) throw new Error("EIO");
      return true;
    };
    h.results.push(() => {
      h.sup.stop();
      return failed();
    });
    h.deps.sleep = async () => {
      h.t += 1000;
    };
    await h.sup.start();
    assert.equal(h.calls.length, 1);
    assert.equal(h.logs[0], "tick failed: EIO");
  });
});
