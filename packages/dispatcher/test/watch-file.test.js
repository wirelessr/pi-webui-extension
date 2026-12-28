import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { withLock } from "../src/lock.js";
import {
  claimWatch,
  confirmerOutcome,
  createWatchStore,
  finishBatch,
  isStaleWatch,
  joinReport,
  joinWatch,
  recordConfirmerOutcome,
  sameProcess,
  settleWatch,
  watchDonePath,
  watcherOwns,
  watchFilePath,
  watchLockPath,
} from "../src/watch-file.js";
import { deadPid } from "./helpers/env.js";
import { fakeClock } from "./helpers/fake-hub.js";

const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ME = 4100; // "this watcher" in these tests
const ALIVE = new Set([ME, 4101]);

/** Watch-file deps over a temp home; `lockFs` (fs/promises) and `storeFs` (sync) may be hooked. */
function setup({ lockFs = fsp, storeFs = nodeFs, spawnWatcher } = {}) {
  const home = mkdtempSync(join(tmpdir(), "disp-watch-"));
  dirs.push(home);
  mkdirSync(join(home, "watch"));
  const clock = fakeClock(1_000_000);
  const spawned = [];
  const d = {
    home,
    clock,
    spawned,
    store: createWatchStore(home, { fs: storeFs }),
    lock: (id, fn) => withLock(watchLockPath(home, id), { now: clock.now, sleep: clock.sleep, fs: lockFs }, fn),
    now: clock.now,
    pidAlive: (pid) => ALIVE.has(pid),
    procStart: (pid) => (ALIVE.has(pid) ? `start-of-${pid}` : null),
    startGraceMs: 10000,
    maxMs: 60000,
    spawnWatcher:
      spawnWatcher ??
      ((id) => {
        spawned.push(id);
        return 5000 + spawned.length;
      }),
  };
  d.read = () => JSON.parse(readFileSync(watchFilePath(home, "w"), "utf8"));
  return d;
}

const entry = (token, at = 1_000_000) => ({ token, at });
const file = (d, fields = {}) => ({ workerId: "w", frontId: "front", watcherPid: null, watcherLstart: null, createdAt: d.now(), maxAt: d.now() + 60000, sinceTokens: [], ...fields });

let d;
beforeEach(() => {
  d = setup();
});

describe("store and staleness", () => {
  test("read: missing, corrupt, not a watch file -> null; writes are atomic and leave no temp file", () => {
    assert.equal(d.store.read("w"), null);
    writeFileSync(watchFilePath(d.home, "w"), "{");
    assert.equal(d.store.read("w"), null);
    writeFileSync(watchFilePath(d.home, "w"), '{"workerId":"w"}');
    assert.equal(d.store.read("w"), null);
    d.store.write("w", file(d));
    d.store.writeDone("w", { reason: "x" });
    assert.deepEqual(nodeFs.readdirSync(join(d.home, "watch")).sort(), ["w.done.json", "w.json"]);
    d.store.remove("w");
    d.store.remove("w");
    assert.equal(existsSync(watchFilePath(d.home, "w")), false);
    assert.deepEqual(JSON.parse(readFileSync(watchDonePath(d.home, "w"), "utf8")), { reason: "x" });
  });

  test("sameProcess: dead, alive without lstart, matching or differing lstart, ps unreadable", () => {
    const procs = { pidAlive: (p) => p !== 1, procStart: (p) => ({ 2: "A", 3: "B" })[p] ?? null };
    assert.equal(sameProcess(1, "A", procs), false);
    assert.equal(sameProcess(undefined, "A", procs), false);
    assert.equal(sameProcess(2, null, procs), true);
    assert.equal(sameProcess(2, "A", procs), true);
    assert.equal(sameProcess(3, "A", procs), false); // pid reused by another process
    assert.equal(sameProcess(4, "A", procs), true); // ps failed: no evidence of reuse
  });

  test("isStaleWatch: a pid-null file goes stale only after the start grace", () => {
    const f = file(d);
    assert.equal(isStaleWatch(f, d), false);
    d.clock.t += 9999;
    assert.equal(isStaleWatch(f, d), false);
    d.clock.t += 1;
    assert.equal(isStaleWatch(f, d), true);
    assert.equal(isStaleWatch({ ...f, createdAt: undefined }, d), true);
    assert.equal(isStaleWatch({ ...f, watcherPid: ME, watcherLstart: `start-of-${ME}` }, d), false);
    assert.equal(isStaleWatch({ ...f, watcherPid: ME, watcherLstart: "an earlier process" }, d), true);
    assert.equal(isStaleWatch({ ...f, watcherPid: 9999, watcherLstart: "x" }, d), true);
  });

  test("watcherOwns: a live watcher's file holding THIS token for THIS front (9b)", () => {
    assert.equal(watcherOwns(d, "w", "A", "front"), false);
    d.store.write("w", file(d, { watcherPid: ME, watcherLstart: `start-of-${ME}`, sinceTokens: [entry("A")] }));
    assert.equal(watcherOwns(d, "w", "A", "front"), true);
    assert.equal(watcherOwns(d, "w", "B", "front"), false); // --no-watch send, or a join that failed
    assert.equal(watcherOwns(d, "w", "A", "old-front"), false); // dispatched by another front
    d.store.write("w", file(d, { watcherPid: 9999, sinceTokens: [entry("A")] }));
    assert.equal(watcherOwns(d, "w", "A", "front"), false);
  });

  test("doneTokens: the last done record's tokens, empty when missing or unreadable", () => {
    assert.deepEqual([...d.store.doneTokens("w")], []);
    d.store.writeDone("w", { tokens: ["A", "B"] });
    assert.deepEqual([...d.store.doneTokens("w")], ["A", "B"]);
    d.store.writeDone("w", { tokens: "x" });
    assert.deepEqual([...d.store.doneTokens("w")], []);
    writeFileSync(watchDonePath(d.home, "w"), "{");
    assert.deepEqual([...d.store.doneTokens("w")], []);
    d.store.writeDone("w", { tokens: [], reports: ["R1"] });
    assert.deepEqual([...d.store.doneReports("w")], ["R1"]);
    writeFileSync(watchDonePath(d.home, "w"), "{");
    assert.deepEqual([...d.store.doneReports("w")], []);
  });
});

describe("joinWatch (send)", () => {
  test("no file: creates it pid-null with the token and spawns one watcher", async () => {
    const r = await joinWatch(d, { workerId: "w", frontId: "front", entry: { ...entry("A"), index: 3 } });
    assert.deepEqual(r, { state: "started", pid: 5001 });
    assert.deepEqual(d.read(), file(d, { sinceTokens: [{ token: "A", at: 1_000_000, index: 3 }], reports: [] }));
    assert.deepEqual(d.spawned, ["w"]);
    assert.equal(existsSync(watchLockPath(d.home, "w")), false);
  });

  test("two sends join one watcher; a claimed watcher's pid is reported; a new send extends maxAt", async () => {
    await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("A") });
    const pidNull = await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("B") });
    assert.deepEqual(pidNull, { state: "joined" });
    assert.equal(await claimWatch(d, "w", ME, `start-of-${ME}`), "claimed");
    d.clock.t += 30000;
    const r = await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("C", d.now()) });
    assert.deepEqual(r, { state: "joined", pid: ME });
    assert.deepEqual(
      d.read().sinceTokens.map((t) => t.token),
      ["A", "B", "C"],
    );
    assert.equal(d.read().maxAt, d.now() + 60000);
    assert.equal(d.spawned.length, 1);
  });


  test("a pid-null file within the grace is joined; past it, it is taken over (one more spawn)", async () => {
    await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("A") });
    d.clock.t += 9999;
    assert.equal((await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("B") })).state, "joined");
    d.clock.t += 1;
    const r = await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("C") });
    assert.deepEqual(r, { state: "started", pid: 5002 });
    assert.deepEqual(
      d.read().sinceTokens.map((t) => t.token),
      ["A", "B", "C"],
    );
    assert.equal(d.read().createdAt, d.now());
  });

  test("a takeover drops the tokens a done record lists (a watcher that notified but could not delete its file)", async () => {
    d.store.write("w", file(d, { watcherPid: deadPid(), watcherLstart: "old", sinceTokens: [entry("A"), entry("B")] }));
    d.store.writeDone("w", { reason: "notified", tokens: ["A"] });
    await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("C") });
    assert.deepEqual(
      d.read().sinceTokens.map((t) => t.token),
      ["B", "C"],
    );
  });

  test("a dead watcher's file is taken over with its pending tokens and outcomes kept", async () => {
    const pending = [{ token: "A", at: 1, index: 4 }, { token: "B", at: 2, confirmer: { pid: 9, lstart: "x" }, confirmerOutcome: "silent" }];
    d.store.write("w", file(d, { watcherPid: deadPid(), watcherLstart: "old", sinceTokens: pending }));
    const r = await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("C") });
    assert.equal(r.state, "started");
    assert.deepEqual(d.read().sinceTokens, [...pending, entry("C")]);
    assert.equal(d.read().watcherPid, null);
  });

  test("a send from another front rewrites frontId and drops the old front's tokens (never redirected)", async () => {
    d.store.write("w", file(d, { watcherPid: ME, watcherLstart: `start-of-${ME}`, sinceTokens: [entry("OLD")] }));
    const r = await joinWatch(d, { workerId: "w", frontId: "new-front", entry: entry("NEW") });
    assert.deepEqual(r, { state: "joined", pid: ME });
    assert.equal(d.read().frontId, "new-front");
    assert.deepEqual(
      d.read().sinceTokens.map((t) => t.token),
      ["NEW"],
    );
    // the same on a takeover
    d.store.write("w", file(d, { watcherPid: 9999, sinceTokens: [entry("OLD")] }));
    await joinWatch(d, { workerId: "w", frontId: "other", entry: entry("X") });
    assert.deepEqual(
      d.read().sinceTokens.map((t) => t.token),
      ["X"],
    );
  });

  test("joinReport: appends to a live protocol-2 file for the same front; false otherwise", async () => {
    const report = { token: "RT", at: 1_000_000, text: "[dispatcher report] x" };
    assert.equal(await joinReport(d, { workerId: "w", frontId: "front", report }), false);
    // an old watcher's file (no protocol) or one not yet claimed is never handed a report
    d.store.write("w", file(d, { watcherPid: ME, watcherLstart: `start-of-${ME}`, sinceTokens: [entry("A")] }));
    assert.equal(await joinReport(d, { workerId: "w", frontId: "front", report }), false);
    const live = { watcherPid: ME, watcherLstart: `start-of-${ME}`, protocol: 2 };
    d.store.write("w", file(d, { ...live, sinceTokens: [entry("A")] }));
    assert.equal(await joinReport(d, { workerId: "w", frontId: "front", report }), true);
    assert.deepEqual(d.read().reports, [report]);
    // a report-only file (tokens all handled, report pending) takes another report
    d.store.write("w", file(d, { ...live, sinceTokens: [], reports: [report] }));
    assert.equal(await joinReport(d, { workerId: "w", frontId: "front", report: { ...report, token: "RT2" } }), true);
    assert.equal(await joinReport(d, { workerId: "w", frontId: "other", report }), false);
    d.store.write("w", file(d, { ...live, sinceTokens: [] }));
    assert.equal(await joinReport(d, { workerId: "w", frontId: "front", report }), false);
    d.store.write("w", file(d, { ...live, watcherPid: deadPid(), watcherLstart: "old", sinceTokens: [entry("A")] }));
    assert.equal(await joinReport(d, { workerId: "w", frontId: "front", report }), false);
  });

  test("a takeover keeps the same front's reports, drops the done record's and another front's", async () => {
    const r = { token: "R1", at: 1, text: "t" };
    d.store.write("w", file(d, { watcherPid: deadPid(), watcherLstart: "old", sinceTokens: [entry("A")], reports: [r, { token: "R2", at: 2, text: "u" }] }));
    d.store.writeDone("w", { reason: "notified", tokens: [], reports: ["R2"] });
    await joinWatch(d, { workerId: "w", frontId: "front", entry: entry("B") });
    assert.deepEqual(d.read().reports, [r]);
    d.store.write("w", file(d, { watcherPid: deadPid(), watcherLstart: "old", sinceTokens: [entry("A")], reports: [r] }));
    await joinWatch(d, { workerId: "w", frontId: "other", entry: entry("C") });
    assert.deepEqual(d.read().reports, []);
  });

  test("a spawn that fails once is retried once: started with the real pid", async () => {
    for (const first of [
      () => {
        throw new Error("EAGAIN");
      },
      () => undefined,
    ]) {
      let n = 0;
      const f = setup({ spawnWatcher: () => (n++ === 0 ? first() : 6000 + n) });
      assert.deepEqual(await joinWatch(f, { workerId: "w", frontId: "front", entry: entry("A") }), { state: "started", pid: 6002 });
      assert.equal(n, 2);
      assert.deepEqual(
        f.read().sinceTokens.map((t) => t.token),
        ["A"],
      );
    }
  });

  test("spawn failure (throw or no pid, twice): failed, and no watch file is left for a later send to join", async () => {
    for (const spawnWatcher of [
      () => {
        throw new Error("EAGAIN");
      },
      () => undefined,
    ]) {
      const f = setup({ spawnWatcher });
      assert.deepEqual(await joinWatch(f, { workerId: "w", frontId: "front", entry: entry("A") }), { state: "failed" });
      assert.equal(existsSync(watchFilePath(f.home, "w")), false);
      // a stale file is restored as it was (still stale: the next send takes it over again)
      const stale = file(f, { watcherPid: 9999, sinceTokens: [entry("OLD")] });
      f.store.write("w", stale);
      assert.deepEqual(await joinWatch(f, { workerId: "w", frontId: "front", entry: entry("B") }), { state: "failed" });
      assert.deepEqual(f.read(), stale);
    }
  });
});

describe("settleWatch (send, after delivering)", () => {
  const sender = { pid: 77, lstart: "S" };
  const seeded = () => d.store.write("w", file(d, { watcherPid: ME, watcherLstart: "L", sinceTokens: [entry("OLD"), { ...entry("A"), sender }] }));

  test("confirmed: the index is recorded and the sender mark dropped", async () => {
    seeded();
    assert.equal(await settleWatch(d, { workerId: "w", token: "A", delivered: "confirmed", index: 7 }), true);
    assert.deepEqual(d.read().sinceTokens, [entry("OLD"), { ...entry("A"), index: 7 }]);
  });

  test("queued: prepare() runs inside the lock and its fields (the confirmer) join the token entry", async () => {
    seeded();
    let held = null;
    const prepare = () => {
      held = existsSync(watchLockPath(d.home, "w"));
      return { confirmer: { pid: 78, lstart: "C" } };
    };
    assert.equal(await settleWatch(d, { workerId: "w", token: "A", delivered: "queued", prepare }), true);
    assert.equal(held, true);
    assert.deepEqual(d.read().sinceTokens[1], { ...entry("A"), confirmer: { pid: 78, lstart: "C" } });
  });

  test("lost: the token leaves the file; no file or no token: nothing written, prepare not run", async () => {
    seeded();
    assert.equal(await settleWatch(d, { workerId: "w", token: "A", delivered: false }), true);
    assert.deepEqual(d.read().sinceTokens, [entry("OLD")]);
    let ran = false;
    const prepare = () => {
      ran = true;
      return {};
    };
    assert.equal(await settleWatch(d, { workerId: "w", token: "A", delivered: "queued", prepare }), false);
    d.store.remove("w");
    assert.equal(await settleWatch(d, { workerId: "w", token: "A", delivered: "queued", prepare }), false);
    assert.equal(ran, false);
  });
});

describe("claimWatch (_watch startup)", () => {
  test("missing, foreign, claim when null, idempotent for the same pid", async () => {
    assert.equal(await claimWatch(d, "w", ME, "L"), "missing");
    d.store.write("w", file(d, { watcherPid: 4101 }));
    const before = readFileSync(watchFilePath(d.home, "w"), "utf8");
    assert.equal(await claimWatch(d, "w", ME, "L"), "foreign");
    assert.equal(readFileSync(watchFilePath(d.home, "w"), "utf8"), before);
    d.store.write("w", file(d));
    assert.equal(await claimWatch(d, "w", ME, "L"), "claimed");
    assert.deepEqual([d.read().watcherPid, d.read().watcherLstart], [ME, "L"]);
    assert.equal(await claimWatch(d, "w", ME, "L"), "claimed");
  });
});

describe("finishBatch (the watcher's exit decision)", () => {
  const mine = () => file(d, { watcherPid: ME, watcherLstart: "L", sinceTokens: [entry("A"), entry("B")] });
  const done = () => ({ endedAt: d.now(), reason: "notified", tokens: ["A", "B"], notices: ["n1"] });

  test("all handled: done record first, then the file is deleted", async () => {
    d.store.write("w", mine());
    const r = await finishBatch(d, { workerId: "w", pid: ME, handled: new Set(["A", "B"]), done });
    assert.deepEqual(r, { state: "exited" });
    assert.equal(existsSync(watchFilePath(d.home, "w")), false);
    assert.deepEqual(JSON.parse(readFileSync(watchDonePath(d.home, "w"), "utf8")), done());
  });

  test("newer tokens remain: they stay, the watcher goes on", async () => {
    d.store.write("w", mine());
    const r = await finishBatch(d, { workerId: "w", pid: ME, handled: new Set(["A"]), done });
    assert.equal(r.state, "continue");
    assert.deepEqual(
      d.read().sinceTokens.map((t) => t.token),
      ["B"],
    );
    assert.equal(existsSync(watchDonePath(d.home, "w")), false);
  });

  test("taken over or gone: superseded, file untouched; a changed front goes on", async () => {
    assert.deepEqual(await finishBatch(d, { workerId: "w", pid: ME, handled: new Set(), done }), { state: "superseded" });
    d.store.write("w", { ...mine(), watcherPid: 4101 });
    assert.deepEqual(await finishBatch(d, { workerId: "w", pid: ME, handled: new Set(["A", "B"]), done }), { state: "superseded" });
    assert.equal(d.read().watcherPid, 4101);
    d.store.write("w", { ...mine(), frontId: "new-front" });
    const r = await finishBatch(d, { workerId: "w", pid: ME, handled: new Set(["A", "B"]), done, frontId: "front" });
    assert.equal(r.state, "continue");
    assert.equal(r.file.frontId, "new-front");
    assert.equal(d.read().sinceTokens.length, 2);
  });
});

describe("THE JOIN/EXIT RACE (both interleavings, injected fs hooks, no timing)", () => {
  const claimed = (f) => file(f, { watcherPid: ME, watcherLstart: `start-of-${ME}`, sinceTokens: [entry("A")] });
  const done = (f) => () => ({ endedAt: f.now(), reason: "notified", tokens: ["A"], notices: [] });

  test("a send landing just BEFORE the exit decision: the watcher sees the token and goes on; no new watcher", async () => {
    let join = null;
    let watcherOpens = 0;
    // The watcher's lock acquisition: the send's whole join runs first (through its own, unhooked lock fs).
    const hooked = {
      ...fsp,
      open: async (...args) => {
        if (watcherOpens++ === 0) join = await joinWatch(sender, { workerId: "w", frontId: "front", entry: entry("B") });
        return fsp.open(...args);
      },
    };
    const f = setup({ lockFs: hooked });
    const sender = { ...f, lock: (id, fn) => withLock(watchLockPath(f.home, id), { now: f.clock.now, sleep: f.clock.sleep }, fn) };
    f.store.write("w", claimed(f));
    const r = await finishBatch(f, { workerId: "w", pid: ME, handled: new Set(["A"]), done: done(f) });
    assert.deepEqual(join, { state: "joined", pid: ME });
    assert.equal(r.state, "continue");
    assert.deepEqual(
      f.read().sinceTokens.map((t) => t.token),
      ["B"],
    );
    assert.equal(f.read().watcherPid, ME);
    assert.deepEqual(f.spawned, []);
    assert.equal(existsSync(watchDonePath(f.home, "w")), false);
  });

  test("reports: an unhandled report keeps the file; a handled one exits; done records its token", async () => {
    const doneRecord = (f) => ({ endedAt: f.now(), reason: "deduped-report", tokens: ["A"], notices: [], reports: ["R1"] });
    const f = setup();
    f.store.write("w", { ...claimed(f), reports: [{ token: "R1", at: 1, text: "t" }, { token: "R2", at: 2, text: "u" }] });
    const r1 = await finishBatch(f, { workerId: "w", pid: ME, handled: new Set(["A"]), handledReports: new Set(["R1"]), done: () => doneRecord(f) });
    assert.equal(r1.state, "continue");
    assert.deepEqual(f.read().reports.map((r) => r.token), ["R2"]);
    assert.deepEqual(f.read().sinceTokens, []);
    const r2 = await finishBatch(f, { workerId: "w", pid: ME, handled: new Set(), handledReports: new Set(["R2"]), done: () => doneRecord(f) });
    assert.equal(r2.state, "exited");
    assert.equal(JSON.parse(readFileSync(watchDonePath(f.home, "w"), "utf8")).reports[0], "R1");
  });

  test("a send landing just AFTER the decision (it waits on the lock meanwhile): file gone, it starts a new watcher", async () => {
    let joinP = null;
    let reads = 0;
    // Inside the watcher's critical section (its read of the file) the send starts and blocks on the lock.
    const storeFs = {
      ...nodeFs,
      readFileSync: (...args) => {
        if (reads++ === 0) joinP = joinWatch(sender, { workerId: "w", frontId: "front", entry: entry("B") });
        return nodeFs.readFileSync(...args);
      },
    };
    const f = setup({ storeFs });
    const sender = f;
    f.store.write("w", claimed(f));
    const r = await finishBatch(f, { workerId: "w", pid: ME, handled: new Set(["A"]), done: done(f) });
    assert.deepEqual(r, { state: "exited" });
    assert.ok(joinP, "the send started inside the watcher's critical section");
    assert.deepEqual(await joinP, { state: "started", pid: 5001 });
    assert.deepEqual(f.read(), file(f, { createdAt: f.read().createdAt, maxAt: f.read().maxAt, sinceTokens: [entry("B")], reports: [] }));
    assert.equal(JSON.parse(readFileSync(watchDonePath(f.home, "w"), "utf8")).tokens[0], "A");
  });
});

describe("confirmer outcomes", () => {
  test("confirmerOutcome: confirmed, notified (delivered or queued notice), silent", () => {
    assert.equal(confirmerOutcome({ delivered: "confirmed" }), "confirmed");
    assert.equal(confirmerOutcome({ delivered: false, notice: { delivered: "confirmed" } }), "notified");
    assert.equal(confirmerOutcome({ delivered: false, notice: { delivered: "queued" } }), "notified");
    assert.equal(confirmerOutcome({ delivered: false, notice: { delivered: false } }), "silent");
    assert.equal(confirmerOutcome({ delivered: false, notice: null }), "silent");
    assert.equal(confirmerOutcome({ delivered: false }), "silent");
    assert.equal(confirmerOutcome(undefined), "silent");
  });

  test("recordConfirmerOutcome writes only into an existing file that holds the token", async () => {
    assert.equal(await recordConfirmerOutcome(d, "w", "A", "notified"), false);
    d.store.write("w", file(d, { sinceTokens: [entry("A"), entry("B")] }));
    assert.equal(await recordConfirmerOutcome(d, "w", "Z", "notified"), false);
    assert.equal(await recordConfirmerOutcome(d, "w", "B", "notified"), true);
    assert.deepEqual(d.read().sinceTokens, [entry("A"), { ...entry("B"), confirmerOutcome: "notified" }]);
  });
});
