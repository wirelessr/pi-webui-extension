import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { isStale, LOCK_HOLD_DEADLINE_MS, LOCK_STALE_MS, LOCK_WAIT_MS, LockError, withLock } from "../src/lock.js";
import { deferred, fakeClock } from "./helpers/fake-hub.js";

const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function lockPath() {
  const dir = mkdtempSync(join(tmpdir(), "disp-lock-"));
  dirs.push(dir);
  return join(dir, "dispatch.lock");
}

/** fs/promises with an optional async hook before each op (deterministic interleaving, no timing). */
function hookedFs(hooks = {}) {
  const real = { open: fsp.open, readFile: fsp.readFile, stat: fsp.stat, unlink: fsp.unlink, mkdir: fsp.mkdir, rmdir: fsp.rmdir };
  const out = {};
  for (const [op, fn] of Object.entries(real)) {
    out[op] = async (...args) => {
      if (hooks[op]) await hooks[op](...args);
      return fn(...args);
    };
  }
  return out;
}

/** Counts concurrent owners; fails the test if two ever overlap. */
function ownership() {
  const o = {
    current: 0,
    max: 0,
    order: [],
    enter(name) {
      o.current++;
      o.max = Math.max(o.max, o.current);
      o.order.push(name);
    },
    leave() {
      o.current--;
    },
  };
  return o;
}

const ALIVE = new Set([101, 102, 103, 104]);
const pidAlive = (pid) => ALIVE.has(pid);
const writeStale = (path, pid = 999) => writeFileSync(path, JSON.stringify({ pid, startedAt: 0, nonce: "old" }));

test("defaults: the hold deadline fits inside the stale age, the wait bound outlasts it", () => {
  assert.equal(LOCK_HOLD_DEADLINE_MS, 120000);
  assert.equal(LOCK_STALE_MS, LOCK_HOLD_DEADLINE_MS + 30000);
  assert.equal(LOCK_WAIT_MS, LOCK_STALE_MS + 5000);
});

describe("isStale", () => {
  const now = 1_000_000;
  test("dead pid, old file, live young, unparsable young/old", () => {
    assert.equal(isStale({ data: { pid: 999 }, mtimeMs: now }, { now, staleAfterMs: 100, pidAlive }), true);
    assert.equal(isStale({ data: { pid: 101 }, mtimeMs: now - 100 }, { now, staleAfterMs: 100, pidAlive }), true);
    assert.equal(isStale({ data: { pid: 101 }, mtimeMs: now - 99 }, { now, staleAfterMs: 100, pidAlive }), false);
    assert.equal(isStale({ data: null, mtimeMs: now }, { now, staleAfterMs: 100, pidAlive }), false);
    assert.equal(isStale({ data: null, mtimeMs: now - 100 }, { now, staleAfterMs: 100, pidAlive }), true);
  });
});

describe("withLock", () => {
  test("uncontended: runs fn with a deadline context, releases after", async () => {
    const path = lockPath();
    const clock = fakeClock(Date.now());
    const r = await withLock(path, { now: clock.now, sleep: clock.sleep, pid: 101, pidAlive }, async (ctx) => {
      assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, 101);
      assert.equal(ctx.remaining(), LOCK_HOLD_DEADLINE_MS);
      ctx.check();
      return "done";
    });
    assert.equal(r, "done");
    assert.equal(existsSync(path), false);
  });

  test("F3: a lock left by a killed CLI (dead pid) is stolen without waiting", async () => {
    const path = lockPath();
    writeStale(path);
    const clock = fakeClock(Date.now());
    await withLock(path, { now: clock.now, sleep: clock.sleep, pid: 101, pidAlive }, async () => {});
    assert.deepEqual(clock.sleeps, []);
  });

  test("a live owner older than staleAfterMs (mtime) is stolen", async () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: 102, startedAt: 0, nonce: "n" }));
    const old = (Date.now() - LOCK_STALE_MS - 1000) / 1000;
    utimesSync(path, old, old);
    const clock = fakeClock(Date.now());
    await withLock(path, { now: clock.now, sleep: clock.sleep, pid: 101, pidAlive }, async () => {});
    assert.deepEqual(clock.sleeps, []);
  });

  test("a younger live lock makes the waiter wait until the owner releases", async () => {
    const path = lockPath();
    const clockA = fakeClock(Date.now());
    const clockB = fakeClock(Date.now());
    const own = ownership();
    const release = deferred();
    const aIn = deferred();
    const a = withLock(path, { now: clockA.now, sleep: clockA.sleep, pid: 101, pidAlive }, async () => {
      own.enter("A");
      aIn.resolve();
      await release.promise;
      own.leave();
    });
    await aIn.promise;
    let bSleeps = 0;
    const b = withLock(
      path,
      {
        now: clockB.now,
        sleep: async (ms) => {
          bSleeps++;
          if (bSleeps === 3) release.resolve();
          await clockB.sleep(ms);
        },
        pid: 102,
        pidAlive,
      },
      async () => {
        own.enter("B");
        own.leave();
      },
    );
    await Promise.all([a, b]);
    assert.equal(own.max, 1);
    assert.deepEqual(own.order, ["A", "B"]);
    assert.ok(bSleeps >= 3);
  });

  test("lock_timeout only when stealing keeps failing (the arbiter never frees)", async () => {
    const path = lockPath();
    writeStale(path);
    mkdirSync(`${path}.steal`);
    const clock = fakeClock(Date.now());
    await assert.rejects(
      withLock(path, { now: clock.now, sleep: clock.sleep, pid: 101, pidAlive, maxWaitMs: 1000, pollMs: 200, arbiterStaleMs: 1e12 }, async () => assert.fail("must not run")),
      (err) => err instanceof LockError && err.code === "lock_timeout",
    );
    assert.equal(existsSync(path), true);
  });

  test("an arbiter left by a stealer killed inside it is removed by age", async () => {
    const path = lockPath();
    writeStale(path);
    mkdirSync(`${path}.steal`);
    const clock = fakeClock(Date.now() + 60_000);
    await withLock(path, { now: clock.now, sleep: clock.sleep, pid: 101, pidAlive, arbiterStaleMs: 30_000 }, async () => {});
    assert.equal(existsSync(`${path}.steal`), false);
  });

  test("an unparsable young lock (writer between open and write) is waited for, not stolen", async () => {
    const path = lockPath();
    writeFileSync(path, "");
    const clock = fakeClock(Date.now());
    let n = 0;
    await withLock(
      path,
      {
        now: clock.now,
        sleep: async (ms) => {
          if (++n === 2) rmSync(path);
          await clock.sleep(ms);
        },
        pid: 101,
        pidAlive,
      },
      async () => {},
    );
    assert.equal(n, 2);
  });

  test("lock_hold_timeout: check() throws past the hold deadline and the lock is released", async () => {
    const path = lockPath();
    const clock = fakeClock(Date.now());
    await assert.rejects(
      withLock(path, { now: clock.now, sleep: clock.sleep, pid: 101, pidAlive, holdDeadlineMs: 500 }, async (ctx) => {
        await clock.sleep(400);
        ctx.check();
        assert.equal(ctx.remaining(), 100);
        await clock.sleep(200);
        assert.equal(ctx.remaining(), 0);
        ctx.check();
      }),
      (err) => err instanceof LockError && err.code === "lock_hold_timeout",
    );
    assert.equal(existsSync(path), false);
  });

  test("default pid probe: a dead pid is stolen, a live one we may not signal (EPERM) is waited for", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const path = lockPath();
    writeStale(path, dead);
    const clock = fakeClock(Date.now());
    await withLock(path, { now: clock.now, sleep: clock.sleep }, async () => {});
    assert.deepEqual(clock.sleeps, []);
    writeStale(path, 1);
    let n = 0;
    await withLock(
      path,
      {
        now: clock.now,
        sleep: async (ms) => {
          if (++n === 1) rmSync(path);
          await clock.sleep(ms);
        },
      },
      async () => {},
    );
    assert.equal(n, 1);
  });

  test("release never removes a lock that is no longer ours", async () => {
    const path = lockPath();
    const clock = fakeClock(Date.now());
    await withLock(path, { now: clock.now, sleep: clock.sleep, pid: 101, pidAlive }, async () => {
      writeFileSync(path, JSON.stringify({ pid: 102, startedAt: 1, nonce: "other" }));
    });
    assert.equal(JSON.parse(readFileSync(path, "utf8")).nonce, "other");
  });

  test("an fs error other than EEXIST/ENOENT propagates", async () => {
    const path = join(lockPath(), "missing-dir", "dispatch.lock");
    const clock = fakeClock(Date.now());
    await assert.rejects(withLock(path, { now: clock.now, sleep: clock.sleep }, async () => {}), (err) => err.code === "ENOENT");
    const fs = hookedFs({ readFile: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); } });
    const p2 = lockPath();
    writeStale(p2);
    await assert.rejects(withLock(p2, { now: clock.now, sleep: clock.sleep, fs }, async () => {}), (err) => err.code === "EIO");
    const fs3 = hookedFs({ stat: async () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); } });
    await assert.rejects(withLock(p2, { now: clock.now, sleep: clock.sleep, fs: fs3 }, async () => {}), (err) => err.code === "EIO");
    const fs4 = hookedFs({ mkdir: async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); } });
    await assert.rejects(withLock(p2, { now: clock.now, sleep: clock.sleep, pidAlive, fs: fs4 }, async () => {}), (err) => err.code === "EACCES");
  });

  test("the lock vanishing between a failed create and the read is retried at once", async () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: 101, startedAt: 0, nonce: "x" }));
    let first = true;
    const fs = hookedFs({
      readFile: async () => {
        if (first) {
          first = false;
          rmSync(path);
        }
      },
    });
    const clock = fakeClock(Date.now());
    await withLock(path, { now: clock.now, sleep: clock.sleep, pid: 102, pidAlive, fs }, async () => {});
    assert.deepEqual(clock.sleeps, []);
    // and between the read and the stat
    writeFileSync(path, JSON.stringify({ pid: 101, startedAt: 0, nonce: "x" }));
    let once = true;
    const fs2 = hookedFs({
      stat: async (p) => {
        if (once && p === path) {
          once = false;
          rmSync(path);
        }
      },
    });
    await withLock(path, { now: clock.now, sleep: clock.sleep, pid: 102, pidAlive, fs: fs2 }, async () => {});
  });
});

describe("steal race on an empty lock (owner killed between open and write)", () => {
  /**
   * A and B both read the old empty lock X (stale by age). A steals X and
   * pauses between its `open(wx)` and its write, so its new lock Y is empty
   * too. B then takes the arbiter: Y has X's content ("") but not X's mtime
   * or inode, so B must not unlink it.
   */
  test("two stealers: the second does not unlink the first one's still-empty new lock", async () => {
    const path = lockPath();
    writeFileSync(path, "");
    const old = (Date.now() - LOCK_STALE_MS - 1000) / 1000;
    utimesSync(path, old, old);
    const own = ownership();
    const reached = { A: deferred(), B: deferred() };
    const go = { A: deferred(), B: deferred() };
    const opened = deferred();
    const write = deferred();
    const bWaitsOrIn = deferred();
    const inside = { A: deferred(), B: deferred() };
    const leave = { A: deferred(), B: deferred() };
    const unlinks = [];
    const party = (name, i) => {
      let paused = false;
      let opens = 0;
      const fs = {
        ...hookedFs({
          mkdir: async (p) => {
            if (p.endsWith(".steal") && !paused) {
              paused = true;
              reached[name].resolve();
              await go[name].promise;
            }
          },
          unlink: async (p) => {
            if (p === path) unlinks.push(name);
          },
        }),
        open: async (...args) => {
          const fh = await fsp.open(...args);
          // A's first successful open is the `wx` that created Y: hold it before the write.
          if (name === "A" && ++opens === 1) {
            opened.resolve();
            await write.promise;
          }
          return fh;
        },
      };
      const clock = fakeClock(Date.now());
      const sleep = async (ms) => {
        bWaitsOrIn.resolve();
        await clock.sleep(ms);
      };
      return withLock(path, { now: clock.now, sleep, pid: 101 + i, pidAlive, fs }, async () => {
        own.enter(name);
        if (name === "B") bWaitsOrIn.resolve();
        inside[name].resolve();
        await leave[name].promise;
        own.leave();
      });
    };
    const parties = [party("A", 0), party("B", 1)];
    await Promise.all([reached.A.promise, reached.B.promise]); // both observed the empty X
    go.A.resolve();
    await opened.promise; // A unlinked X and created Y, not yet written
    go.B.resolve();
    await bWaitsOrIn.promise; // B ran its arbiter step and either went to wait or got in
    write.resolve();
    await inside.A.promise;
    assert.deepEqual(unlinks, ["A"]); // B never removed Y
    assert.equal(own.max, 1);
    leave.A.resolve();
    await inside.B.promise;
    leave.B.resolve();
    await Promise.all(parties);
    assert.equal(own.max, 1);
    assert.deepEqual(own.order, ["A", "B"]);
  });
});

describe("steal race: the arbiter keeps stealers mutually exclusive (S3/F4, Deviation 10)", () => {
  /**
   * Every party reads the same stale lock X, then pauses before taking the
   * arbiter. The first one released steals X and owns the new lock Y; the
   * others, released while it holds Y, find Y (not X) under the arbiter and
   * must not unlink it.
   */
  async function race(names) {
    const path = lockPath();
    writeStale(path);
    const own = ownership();
    const reached = Object.fromEntries(names.map((n) => [n, deferred()]));
    const go = Object.fromEntries(names.map((n) => [n, deferred()]));
    const inside = Object.fromEntries(names.map((n) => [n, deferred()]));
    const leave = Object.fromEntries(names.map((n) => [n, deferred()]));
    const slept = Object.fromEntries(names.map((n) => [n, deferred()]));
    const unlinks = [];
    const parties = names.map((name, i) => {
      let paused = false;
      const fs = hookedFs({
        mkdir: async (p) => {
          if (p.endsWith(".steal") && !paused) {
            paused = true;
            reached[name].resolve();
            await go[name].promise;
          }
        },
        unlink: async (p) => {
          if (p === path) unlinks.push(name);
        },
      });
      const clock = fakeClock(Date.now());
      const sleep = async (ms) => {
        slept[name].resolve();
        await clock.sleep(ms);
      };
      return withLock(path, { now: clock.now, sleep, pid: 101 + i, pidAlive, fs }, async () => {
        own.enter(name);
        inside[name].resolve();
        await leave[name].promise;
        own.leave();
      });
    });
    await Promise.all(names.map((n) => reached[n].promise)); // all read the same stale X
    const [first, ...rest] = names;
    go[first].resolve();
    await inside[first].promise;
    for (const n of rest) go[n].resolve();
    // Each other party has run its arbiter step: it either went to wait (correct) or got in.
    await Promise.all(rest.map((n) => Promise.race([slept[n].promise, inside[n].promise])));
    return { path, own, inside, leave, unlinks, parties, first, rest };
  }

  test("two stealers: only one owns; the second does not unlink the new lock", async () => {
    const r = await race(["A", "B"]);
    assert.equal(r.own.current, 1);
    assert.deepEqual(r.unlinks, ["A"]); // A removed the stale X; B removed nothing
    r.leave.A.resolve();
    await r.inside.B.promise;
    r.leave.B.resolve();
    await Promise.all(r.parties);
    assert.equal(r.own.max, 1);
    assert.deepEqual(r.own.order, ["A", "B"]);
    assert.equal(existsSync(r.path), false);
  });

  test("three stealers: at most one owner at any time, each runs once", async () => {
    const r = await race(["A", "B", "C"]);
    assert.equal(r.own.current, 1);
    assert.deepEqual(r.unlinks, ["A"]);
    r.leave.A.resolve();
    const second = await Promise.race([r.inside.B.promise.then(() => "B"), r.inside.C.promise.then(() => "C")]);
    const third = second === "B" ? "C" : "B";
    assert.equal(r.own.current, 1);
    r.leave[second].resolve();
    await r.inside[third].promise;
    r.leave[third].resolve();
    await Promise.all(r.parties);
    assert.equal(r.own.max, 1);
    assert.deepEqual([...r.own.order].sort(), ["A", "B", "C"]);
  });

  test("a stealer finding the arbiter taken backs off instead of stealing", async () => {
    const path = lockPath();
    writeStale(path);
    const own = ownership();
    const aInArbiter = deferred();
    const aGo = deferred();
    const fsA = hookedFs({
      unlink: async (p) => {
        if (p === path) {
          aInArbiter.resolve();
          await aGo.promise;
        }
      },
    });
    const clockA = fakeClock(Date.now());
    const a = withLock(path, { now: clockA.now, sleep: clockA.sleep, pid: 101, pidAlive, fs: fsA }, async () => {
      own.enter("A");
      own.leave();
    });
    await aInArbiter.promise;
    let bSleeps = 0;
    const clockB = fakeClock(Date.now());
    const b = withLock(
      path,
      {
        now: clockB.now,
        sleep: async (ms) => {
          if (++bSleeps === 1) aGo.resolve();
          await clockB.sleep(ms);
        },
        pid: 102,
        pidAlive,
      },
      async () => {
        own.enter("B");
        own.leave();
      },
    );
    await Promise.all([a, b]);
    assert.equal(own.max, 1);
    assert.ok(bSleeps >= 1);
  });
});
