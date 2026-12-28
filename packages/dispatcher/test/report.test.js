import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { reportText } from "../src/report.js";
import { reloadWrapperRows, setupEnv } from "./helpers/env.js";

let e;
beforeEach(async () => {
  e = await setupEnv();
  e.env.PI_SESSION_ID = "w1";
  e.writeFront("front");
});
afterEach(() => e.close());

const frontEntries = () => e.hub.sessions.get("front").history.filter((h) => h.role === "user");

describe("report", () => {
  test("E9 shape: --label adds to the worker's own name (keeping the title), then the front gets the report", async () => {
    e.hub.add("front", { sessionName: "dispatcher" });
    e.hub.add("w1", { sessionName: "ENG-40 fix login" });
    const r = await e.run("report", "--label", "netSkope/service#9", "--summary", "opened the PR");
    assert.equal(r.code, 0);
    assert.deepEqual([r.out.action, r.out.frontId, r.out.name, r.out.delivered], ["reported", "front", "ENG-40 service#9 fix login", "confirmed"]);
    assert.equal(e.hub.sessions.get("w1").sessionName, "ENG-40 service#9 fix login");
    const [entry] = frontEntries();
    assert.match(entry.text, /^\[dispatcher report\] worker w1 "ENG-40 service#9 fix login" \(labels: ENG-40, service#9\) reports:\nopened the PR/);
    assert.ok(entry.text.includes(r.out.token));
    // the label is now routable
    const ls = await e.run("ls", "--label", "service#9");
    assert.deepEqual(
      ls.out.sessions.map((s) => s.sessionId),
      ["w1"],
    );
  });

  test("--label for a worker not in the list read (its name unknown): no rename, so its name is never replaced by the label", async () => {
    e.hub.add("front");
    const w = e.hub.add("w1", { sessionName: "ENG-42 fix login", hideFor: 1 });
    const r = await e.run("report", "--label", "service#9", "--summary", "done");
    assert.deepEqual([r.code, r.out.name], [0, null]);
    assert.equal(e.hub.callsTo(/rename-session/).length, 0);
    assert.equal(w.sessionName, "ENG-42 fix login");
  });

  test("--label for a listed worker without a name: the label becomes its name", async () => {
    e.hub.add("front");
    const w = e.hub.add("w1");
    const r = await e.run("report", "--label", "service#9", "--summary", "done");
    assert.equal(r.out.name, "service#9");
    assert.equal(w.sessionName, "service#9");
  });

  test("--needs-you with --summary-file; no rename without --label", async () => {
    e.hub.add("front");
    e.hub.add("w1", { sessionName: "ENG-41 x" });
    const f = join(e.base, "sum.txt");
    writeFileSync(f, "context here");
    const r = await e.run("report", "--needs-you", "which branch?", "--summary-file", f);
    assert.equal(r.code, 0);
    const [entry] = frontEntries();
    assert.match(entry.text, /^\[dispatcher needs-you\] worker w1 "ENG-41 x" \(labels: ENG-41\) needs the user:\nQuestion: which branch\?\ncontext here\n.*send --session w1/);
    assert.equal(e.hub.callsTo(/rename-session/).length, 0);
  });

  test("a busy front past the inline deadline: queued, the same detached confirmer, no self-notice", async () => {
    e.hub.add("front", { busy: true });
    e.hub.add("w1");
    const r = await e.run("report", "--summary", "done");
    assert.deepEqual([r.code, r.out.delivered, r.out.confirmerPid], [0, "queued", 4242]);
    assert.ok(e.clock.t - Date.now() >= 0);
    const handoff = JSON.parse(readFileSync(e.spawned[0].args[3], "utf8"));
    assert.deepEqual([handoff.notifyFront, handoff.state.sessionId], [false, "front"]);
  });

  test("lost: exit 1 with delivered:false", async () => {
    e.hub.add("front", { dropIdle: 99 });
    const r = await e.run("report", "--summary", "done");
    assert.deepEqual([r.code, r.out.delivered, r.out.reason], [1, false, "timeout"]);
  });

  test("front unavailable: no front.json, or the front is dead; front.json corrupt", async () => {
    const dead = await e.run("report", "--summary", "x");
    assert.deepEqual([dead.code, dead.out.error, dead.out.delivered, dead.out.frontId], [1, "front_unavailable", false, "front"]);
    writeFileSync(join(e.home, "front.json"), "{");
    const corrupt = await e.run("report", "--summary", "x");
    assert.deepEqual([corrupt.code, corrupt.out.error], [1, "front_json_corrupt"]);
    rmSync(join(e.home, "front.json"));
    const none = await e.run("report", "--summary", "x");
    assert.deepEqual([none.code, none.out.error, none.out.reason], [1, "front_unavailable", "front_unavailable"]);
  });

  test("a front in a reload gap (absent, not dead) is still delivered to", async () => {
    const front = e.hub.add("front", { hideFor: 1 });
    e.psRows = [
      { pid: 7000, ppid: 1, pgid: 7000, comm: "zsh", args: "zsh -c sleep 1 && tail -f /dev/null | PI_HTTP_PORT=1 pi --mode rpc --session '/s/x_front.jsonl'" },
      { pid: 7001, ppid: 7000, pgid: 7000, comm: "sleep", args: "sleep 1" },
    ];
    const r = await e.run("report", "--summary", "x");
    assert.equal(r.out.delivered, "confirmed");
    assert.equal(front.history.length, 1);
  });

  test("a never-prompted front reloaded (its old id has no file, pi started a new id): front_unavailable, not delivered to", async () => {
    e.hub.add("w1");
    for (const phase of ["sleep", "node", "pi"]) {
      e.psRows = reloadWrapperRows("front", phase);
      const r = await e.run("report", "--summary", "x");
      assert.deepEqual([r.code, r.out.error, r.out.frontId], [1, "front_unavailable", "front"], phase);
    }
    assert.equal(e.hub.callsTo(/\/s\/front\//).length, 0);
  });

  test("usage: no PI_SESSION_ID, nothing to report", async () => {
    delete e.env.PI_SESSION_ID;
    const r = await e.run("report", "--summary", "x");
    assert.deepEqual([r.code, r.out.error], [2, "usage"]);
    assert.match(r.out.message, /PI_SESSION_ID/);
    e.env.PI_SESSION_ID = "w1";
    assert.equal((await e.run("report")).code, 2);
    assert.equal((await e.run("report", "--summary", "a", "--summary-file", "b")).code, 2);
    assert.equal((await e.run("report", "--summary-file", join(e.base, "missing"))).code, 2);
    assert.equal((await e.run("report", "--label", "nope", "--summary", "x")).code, 2);
  });

  /** A live watch file holding a pending token for worker w1 and front. */
  const liveWatch = (over = {}) => {
    mkdirSync(join(e.home, "watch"), { recursive: true });
    const wf = join(e.home, "watch", "w1.json");
    writeFileSync(
      wf,
      JSON.stringify({
        workerId: "w1",
        frontId: "front",
        watcherPid: null,
        watcherLstart: null,
        createdAt: e.clock.t,
        maxAt: e.clock.t + 600000,
        sinceTokens: [{ token: "T1", at: e.clock.t, index: 0 }],
        protocol: 2,
        ...over,
      }),
    );
    return wf;
  };

  test("while a watcher is watching: the report is deferred to it (nothing delivered now), with its token", async () => {
    e.hub.add("front", { sessionName: "dispatcher" });
    e.hub.add("w1", { sessionName: "ENG-40 fix login" });
    const wf = liveWatch();
    const r = await e.run("report", "--summary", "done");
    assert.equal(r.code, 0);
    assert.deepEqual([r.out.action, r.out.frontId, r.out.name, r.out.deferred], ["reported", "front", "ENG-40 fix login", true]);
    assert.ok(r.out.token);
    assert.equal(frontEntries().length, 0);
    const saved = JSON.parse(readFileSync(wf, "utf8"));
    assert.equal(saved.reports.length, 1);
    assert.deepEqual([saved.reports[0].token, saved.reports[0].at], [r.out.token, e.clock.t]);
    assert.match(saved.reports[0].text, /^\[dispatcher report\] worker w1 "ENG-40 fix login" \(labels: ENG-40\) reports:\ndone/);
  });

  test("watching disabled: the report is delivered now even with a live watch file", async () => {
    e.hub.add("front");
    e.hub.add("w1");
    liveWatch();
    e.env.PI_DISPATCHER_WATCH = "0";
    const r = await e.run("report", "--summary", "done");
    assert.equal(r.out.delivered, "confirmed");
    assert.equal(frontEntries().length, 1);
  });

  test("a watch file for another front or with no pending token: the report is delivered now", async () => {
    e.hub.add("front");
    e.hub.add("w1");
    liveWatch({ frontId: "old-front" });
    const other = await e.run("report", "--summary", "x");
    assert.equal(other.out.delivered, "confirmed");
    liveWatch({ sinceTokens: [] });
    const noTokens = await e.run("report", "--summary", "y");
    assert.equal(noTokens.out.delivered, "confirmed");
    assert.equal(frontEntries().length, 2);
  });

  test("registerReport throwing (e.g. a busy watch lock) falls back to inline delivery", async () => {
    e.hub.add("front");
    e.hub.add("w1");
    liveWatch();
    e.io.registerReport = () => {
      throw new Error("lock_timeout");
    };
    const r = await e.run("report", "--summary", "done");
    assert.equal(r.code, 0);
    assert.equal(r.out.delivered, "confirmed");
    assert.equal(frontEntries().length, 1);
  });

  test("reportText without a name", () => {
    assert.equal(reportText({ workerId: "w", name: null, summary: "s" }), "[dispatcher report] worker w reports:\ns");
  });
});
