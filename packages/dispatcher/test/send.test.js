import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { buildDeps } from "../bin/dispatch.js";
import { runSend, sessionFile, workerCwd, workerPreamble } from "../src/send.js";
import { deadPid, reloadWrapperRows, setupEnv, wrapperRows } from "./helpers/env.js";
import { deferred } from "./helpers/fake-hub.js";

let e;
beforeEach(async () => {
  e = await setupEnv();
});
afterEach(() => e.close());

const tokenIn = (id, token) => e.hub.sessions.get(id).history.filter((h) => h.role === "user" && h.text.includes(token)).length;
const newSessions = () => e.hub.callsTo(/^POST \/api\/new-session/);
const opens = () => e.hub.callsTo(/^POST \/api\/open-session/);

describe("send: match or create", () => {
  test("E2 shape: creates one worker named by the label, delivers with the preamble; the next send reuses it", async () => {
    e.hub.onNewSession = (cwd) => ({ cwd, hideFor: 2 });
    const r1 = await e.run("send", "--labels", "ENG-900001", "--message", "fix the thing");
    assert.equal(r1.code, 0);
    assert.equal(r1.out.action, "created");
    assert.equal(r1.out.name, "ENG-900001");
    assert.equal(r1.out.delivered, "confirmed");
    const id = r1.out.sessionId;
    const w = e.hub.sessions.get(id);
    assert.equal(w.cwd, e.work);
    assert.equal(tokenIn(id, r1.out.token), 1);
    const text = w.history[0].text;
    assert.match(text, /^fix the thing\n\n---\n\[dispatcher\]/);
    assert.ok(text.includes(`PI_HUB_URL='${e.hub.url}' PI_DISPATCHER_HOME='${e.home}' node '`));
    assert.match(text, /bin\/dispatch\.js' report --summary/);
    assert.match(text, /--needs-you/);

    const r2 = await e.run("send", "--labels", "ENG-900001", "--message", "and again");
    assert.deepEqual([r2.code, r2.out.action, r2.out.sessionId], [0, "sent", id]);
    assert.equal(newSessions().length, 1);
    assert.equal(tokenIn(id, r2.out.token), 1);
  });

  test("labels are extracted from the message when --labels is absent; repo#N picks REPOS_ROOT/<repo>", async () => {
    mkdirSync(join(e.repos, "client-oppy"));
    const r = await e.run("send", "--title", "review", "--no-preamble", "--message", "look at https://github.com/netSkope/client-oppy/pull/77 for ENG-5");
    assert.equal(r.out.action, "created");
    assert.equal(r.out.name, "client-oppy#77 ENG-5 review");
    assert.equal(e.hub.sessions.get(r.out.sessionId).cwd, join(e.repos, "client-oppy"));
    assert.ok(!e.hub.sessions.get(r.out.sessionId).history[0].text.includes("[dispatcher]"));
  });

  test("--labels wins over extraction (Deviation 11); --cwd wins over the repo rule", async () => {
    const r = await e.run("send", "--labels", "ENG-1", "--cwd", "/explicit", "--message", "about service#5");
    assert.equal(r.out.name, "ENG-1");
    assert.equal(e.hub.sessions.get(r.out.sessionId).cwd, "/explicit");
  });

  test("no label at all: --title is required, and the new session is named by it (never an arbitrary match)", async () => {
    e.hub.add("other", { sessionName: "ENG-1 something" });
    const bare = await e.run("send", "--message", "write a haiku");
    assert.deepEqual([bare.code, bare.out.error], [2, "usage"]);
    assert.match(bare.out.message, /--title/);
    const blank = await e.run("send", "--title", "  ", "--message", "write a haiku");
    assert.equal(blank.code, 2);
    assert.equal(newSessions().length, 0);
    const r = await e.run("send", "--title", "haiku", "--message", "write a haiku");
    assert.deepEqual([r.code, r.out.action, r.out.name], [0, "created", "haiku"]);
    // a follow-up to unlabeled work goes by --session: no title needed
    const f = await e.run("send", "--session", r.out.sessionId, "--message", "shorter");
    assert.deepEqual([f.code, f.out.action, f.out.sessionId], [0, "sent", r.out.sessionId]);
    assert.equal(newSessions().length, 1);
  });

  test('--labels "" is no labels and no extraction: a new task named by --title, even if the message holds UTF-8', async () => {
    e.hub.add("enc", { sessionName: "UTF-8 old encoding work" });
    e.writeSession("enc-dead", "UTF-8 dead encoding work");
    const msg = "convert the CSV export to UTF-8";
    // Without --labels the fallback takes UTF-8 for a label and routes to that session.
    const extracted = await e.run("send", "--no-preamble", "--message", msg);
    assert.deepEqual([extracted.code, extracted.out.action, extracted.out.sessionId], [0, "sent", "enc"]);
    const noTitle = await e.run("send", "--labels", "", "--message", msg);
    assert.deepEqual([noTitle.code, noTitle.out.error], [2, "usage"]);
    assert.match(noTitle.out.message, /--title/);
    const r = await e.run("send", "--labels", "", "--title", "csv export encoding", "--no-preamble", "--message", msg);
    assert.deepEqual([r.code, r.out.action, r.out.name], [0, "created", "csv export encoding"]);
    assert.notEqual(r.out.sessionId, "enc");
    assert.equal(e.hub.sessions.get(r.out.sessionId).history[0].text, `${msg}\n\n[dispatch-token ${r.out.token}]`);
    assert.deepEqual([newSessions().length, opens().length], [1, 0]);
  });

  test("a multi-line --title is named the way pi stores it, without waiting out NAME_WAIT_MS", async () => {
    const t0 = e.clock.t;
    const r = await e.run("send", "--labels", "ENG-40", "--title", "fix\n  login\n", "--no-preamble", "--message", "x");
    assert.equal(r.out.name, "ENG-40 fix login");
    assert.equal(e.hub.sessions.get(r.out.sessionId).sessionName, r.out.name);
    assert.ok(e.clock.t - t0 < 15000);
  });

  test("E7: a hand-renamed session carrying repo#77 matches; repo#7 does not", async () => {
    e.hub.add("w77", { sessionName: "my notes repo#77" });
    const hit = await e.run("send", "--labels", "repo#77", "--message", "x");
    assert.deepEqual([hit.out.action, hit.out.sessionId], ["sent", "w77"]);
    const miss = await e.run("send", "--labels", "repo#7", "--message", "x");
    assert.equal(miss.out.action, "created");
  });

  test("E6: two live matches return candidates and send nothing; --session delivers and adds labels", async () => {
    e.hub.add("a", { sessionName: "ENG-1 a", busy: true });
    e.hub.add("b", { sessionName: "ENG-1 b" });
    const r = await e.run("send", "--labels", "ENG-1", "--message", "x");
    assert.equal(r.code, 1);
    assert.equal(r.out.action, "candidates");
    assert.deepEqual(r.out.sessions, [
      { sessionId: "a", name: "ENG-1 a", busy: true, cwd: "/work" },
      { sessionId: "b", name: "ENG-1 b", busy: false, cwd: "/work" },
    ]);
    assert.equal(e.hub.callsTo(/\/api\/steer/).length, 0);
    const s = await e.run("send", "--session", "b", "--labels", "ENG-1,service#9", "--message", "x");
    assert.deepEqual([s.code, s.out.action, s.out.sessionId, s.out.name], [0, "sent", "b", "ENG-1 service#9 b"]);
    assert.equal(e.hub.sessions.get("b").sessionName, "ENG-1 service#9 b");
    const t = await e.run("send", "--session", "b", "--message", "no labels: no rename");
    assert.equal(t.out.name, "ENG-1 service#9 b");
    assert.equal(e.hub.callsTo(/rename-session/).length, 1);
  });

  test("the front and any session named dispatcher are never matched", async () => {
    e.writeFront("front");
    e.hub.add("front", { sessionName: "ENG-1 front" });
    e.hub.add("disp", { sessionName: "dispatcher" });
    const r = await e.run("send", "--labels", "ENG-1", "--message", "x");
    assert.equal(r.out.action, "created");
    // a corrupt front.json only loses the exclusion by id
    writeFileSync(join(e.home, "front.json"), "{");
    const r2 = await e.run("send", "--labels", "ENG-1", "--message", "y");
    assert.equal(r2.code, 1);
    assert.equal(r2.out.action, "candidates");
  });

  test("S4: every delivery is a followUp steer; /api/prompt is never used", async () => {
    e.hub.add("w", { sessionName: "ENG-2 w", busy: true, busySeq: [true, false] });
    await e.run("send", "--labels", "ENG-2", "--message", "x");
    const posts = e.hub.calls.filter((c) => c.method === "POST" && c.url.startsWith("/s/"));
    assert.deepEqual(
      posts.map((c) => [c.url, c.body.mode]),
      [["/s/w/api/steer", "followUp"]],
    );
    assert.equal(e.hub.callsTo(/\/api\/prompt/).length, 0);
  });
});

describe("send: concurrency under dispatch.lock (S3/F4, F3)", () => {
  const parallel = (n, label) => Promise.all(Array.from({ length: n }, (_, i) => e.run("send", "--labels", label, "--no-preamble", "--message", `task ${i}`)));

  test("two concurrent sends for a new label create exactly one session", async () => {
    e.hub.onNewSession = (cwd) => ({ cwd, hideFor: 3 });
    const rs = await parallel(2, "ENG-3");
    assert.equal(newSessions().length, 1);
    assert.deepEqual(rs.map((r) => r.out.action).sort(), ["created", "sent"]);
    assert.equal(new Set(rs.map((r) => r.out.sessionId)).size, 1);
  });

  test("three concurrent sends after a killed CLI left the lock (dead pid): one creation, no deadlock", async () => {
    mkdirSync(e.home, { recursive: true });
    writeFileSync(join(e.home, "dispatch.lock"), JSON.stringify({ pid: deadPid(), startedAt: 0, nonce: "killed" }));
    e.hub.onNewSession = (cwd) => ({ cwd, hideFor: 2 });
    const rs = await parallel(3, "ENG-4");
    assert.equal(newSessions().length, 1);
    assert.deepEqual(rs.map((r) => r.out.action).sort(), ["created", "sent", "sent"]);
    assert.equal(existsSync(join(e.home, "dispatch.lock")), false);
  });

  test("control: matching outside the lock does create two sessions", async () => {
    e.hub.onNewSession = (cwd) => ({ cwd, hideFor: 3 });
    const noLock = { ...e.io, lockOpts: {} };
    const deps = buildDeps(e.env, noLock);
    const unlocked = { ...deps, lock: (fn) => fn({ remaining: () => 60000, check: () => {} }) };
    await Promise.all([1, 2].map((i) => runSend({ labels: ["ENG-5"], message: `m${i}`, preamble: false }, unlocked)));
    assert.equal(newSessions().length, 2);
  });
});

describe("send: dead sessions are reopened, never replaced (S5, F6, F1)", () => {
  test("S5/F6: a crashed worker found by label is reopened by id only, keeping the label a report added", async () => {
    // name history: created as "ENG-6 fix", then `report --label service#9` renamed it.
    const file = e.writeSession("w6", ["ENG-6 fix", "ENG-6 service#9 fix"]);
    e.writeDiscovery("w6", { sessionFile: file });
    e.hub.add("w6", { live: false, sessionName: "ENG-6 service#9 fix" });
    const r = await e.run("send", "--labels", "service#9", "--message", "approve it");
    assert.equal(r.code, 0);
    assert.deepEqual([r.out.action, r.out.sessionId, r.out.name], ["reopened", "w6", "ENG-6 service#9 fix"]);
    assert.deepEqual(
      opens().map((c) => c.body),
      [{ sessionId: "w6" }],
    );
    assert.equal(newSessions().length, 0);
    assert.deepEqual(readdirSync(e.bridge), []); // stale discovery claimed before open
    assert.ok(e.clock.sleeps.includes(5000)); // two observations GAP_MS apart
  });

  test("killed through the hub (no discovery file left): reopened", async () => {
    e.writeSession("w7", "ENG-7 x");
    e.hub.add("w7", { live: false, sessionName: "ENG-7 x" });
    const r = await e.run("send", "--labels", "ENG-7", "--message", "again");
    assert.equal(r.out.action, "reopened");
  });

  test("F1: a scan hit that is not dead (reload gap: live wrapper) is waited for and never opened", async () => {
    e.writeSession("w8", "ENG-8 x");
    e.psRows = wrapperRows("w8");
    e.hub.add("w8", { live: false, sessionName: "ENG-8 x" });
    let polls = 0;
    const orig = e.io.sleep;
    e.io.sleep = async (ms) => {
      if (++polls === 4) e.hub.sessions.get("w8").live = true;
      await orig(ms);
    };
    const r = await e.run("send", "--labels", "ENG-8", "--message", "x");
    assert.deepEqual([r.out.action, r.out.sessionId], ["sent", "w8"]);
    assert.equal(opens().length + newSessions().length, 0);
  });

  test("not dead and never back: session_transitioning, nothing created or opened", async () => {
    e.writeSession("w9", "ENG-9 x");
    writeFileSync(join(e.bridge, "w9.json.recovering"), "{}");
    const r = await e.run("send", "--labels", "ENG-9", "--message", "x");
    assert.deepEqual([r.code, r.out.error, r.out.sessionId], [1, "session_transitioning", "w9"]);
    assert.equal(opens().length + newSessions().length, 0);
  });

  test("an unparsable discovery file counts as alive", async () => {
    e.writeSession("w10", "ENG-10 x");
    writeFileSync(join(e.bridge, "w10.json"), "{");
    const r = await e.run("send", "--labels", "ENG-10", "--message", "x");
    assert.equal(r.out.error, "session_transitioning");
  });

  test("several dead matches are candidates", async () => {
    e.writeSession("d1", "ENG-11 a", { fileUuid: "f1" });
    e.writeSession("d2", "ENG-11 b", { fileUuid: "f2" });
    const r = await e.run("send", "--labels", "ENG-11", "--message", "x");
    assert.equal(r.code, 1);
    assert.equal(r.out.action, "candidates");
    assert.deepEqual(r.out.sessions.map((s) => [s.sessionId, s.dead]).sort(), [
      ["d1", true],
      ["d2", true],
    ]);
  });

  test("a claim lost to another recoverer is treated as transitioning", async () => {
    e.writeSession("w12", "ENG-12 x");
    e.writeDiscovery("w12");
    e.hub.add("w12", { live: false, sessionName: "ENG-12 x" });
    const deps = buildDeps(e.env, e.io);
    let polls = 0;
    const r = await runSend(
      { labels: ["ENG-12"], message: "x", preamble: false },
      {
        ...deps,
        claim: () => "lost",
        sleep: async (ms) => {
          if (++polls === 3) e.hub.sessions.get("w12").live = true;
          await e.clock.sleep(ms);
        },
      },
    );
    assert.equal(r.out.action, "sent");
    assert.equal(opens().length, 0);
  });

  test("reopened but never visible: session_transitioning", async () => {
    e.writeSession("w13", "ENG-13 x");
    e.hub.onOpenSession = () => {};
    const r = await e.run("send", "--labels", "ENG-13", "--message", "x");
    assert.deepEqual([r.out.error, r.out.sessionId], ["session_transitioning", "w13"]);
    assert.equal(opens().length, 1);
  });
});

describe("send --session", () => {
  test("no live session, no file, no discovery: session_not_found", async () => {
    const r = await e.run("send", "--session", "ghost", "--message", "x");
    assert.deepEqual([r.code, r.out.error], [1, "session_not_found"]);
  });

  test("a dead discovery file but no session file: session_not_found (after the liveness check)", async () => {
    e.writeDiscovery("g2");
    const r = await e.run("send", "--session", "g2", "--message", "x");
    assert.equal(r.out.error, "session_not_found");
  });

  test("resumed session (first-line id differs from the filename): reopened, labels added", async () => {
    e.writeSession("canon", "ENG-14 x", { fileUuid: "file-uuid" });
    e.hub.add("canon", { live: false, sessionName: "ENG-14 x" });
    const r = await e.run("send", "--session", "canon", "--labels", "service#3", "--message", "x");
    assert.deepEqual([r.out.action, r.out.name], ["reopened", "ENG-14 service#3 x"]);
    assert.deepEqual(
      opens().map((c) => c.body),
      [{ sessionId: "canon" }],
    );
  });

  test("a wrapper still running for it: session_transitioning", async () => {
    e.writeSession("t1", "ENG-15 x");
    e.psRows = wrapperRows("t1");
    const r = await e.run("send", "--session", "t1", "--message", "x");
    assert.equal(r.out.error, "session_transitioning");
  });
});

describe("send: failures and hand-off", () => {
  test("a created session that never appears: session_start_timeout with the pid", async () => {
    e.hub.onNewSession = () => null;
    const r = await e.run("send", "--labels", "ENG-16", "--message", "x");
    assert.equal(r.code, 1);
    assert.equal(r.out.error, "session_start_timeout");
    assert.equal(typeof r.out.pid, "number");
  });

  test("lock_hold_timeout: a step past the hold deadline aborts and releases", async () => {
    e.writeSession("w17", "ENG-17 x");
    e.io.lockOpts = { holdDeadlineMs: 1000 };
    const r = await e.run("send", "--labels", "ENG-17", "--message", "x");
    assert.deepEqual([r.code, r.out.error], [1, "lock_hold_timeout"]);
    assert.equal(existsSync(join(e.home, "dispatch.lock")), false);
    assert.equal(opens().length, 0);
  });

  test("lock_timeout: stealing keeps failing", async () => {
    mkdirSync(e.home, { recursive: true });
    writeFileSync(join(e.home, "dispatch.lock"), JSON.stringify({ pid: deadPid() }));
    mkdirSync(join(e.home, "dispatch.lock.steal"));
    e.io.lockOpts = { maxWaitMs: 1000, arbiterStaleMs: 1e12 };
    const r = await e.run("send", "--labels", "ENG-18", "--message", "x");
    assert.deepEqual([r.code, r.out.error], [1, "lock_timeout"]);
    assert.equal(newSessions().length, 0);
  });

  test("created then lost: exit 1 with the session id so the front can retry", async () => {
    e.hub.onNewSession = (cwd) => ({ cwd, dropIdle: 99 });
    const r = await e.run("send", "--labels", "ENG-19", "--message", "x");
    assert.equal(r.code, 1);
    assert.deepEqual([r.out.action, r.out.delivered, r.out.reason], ["created", false, "timeout"]);
    assert.ok(r.out.sessionId);
  });

  test("busy target past BUSY_DEADLINE_MS: queued, the loop goes to a detached confirmer", async () => {
    e.hub.add("w", { sessionName: "ENG-20 w", busy: true });
    const r = await e.run("send", "--labels", "ENG-20", "--message", "x");
    assert.equal(r.code, 0);
    assert.deepEqual([r.out.delivered, r.out.confirmed, r.out.confirmerPid], ["queued", false, 4242]);
    const [child] = e.spawned;
    assert.equal(child.cmd, process.execPath);
    assert.match(child.args[0], /bin\/dispatch\.js$/);
    assert.deepEqual(child.args.slice(1, 3), ["_confirm", r.out.token]);
    assert.deepEqual([child.opts.detached, child.opts.stdio, child.unrefd], [true, "ignore", true]);
    const handoff = JSON.parse(readFileSync(child.args[3], "utf8"));
    assert.equal(handoff.notifyFront, true);
    assert.equal(handoff.state.sessionId, "w");
    assert.ok(e.clock.t - Date.now() < 90000);
  });
});

describe("helpers", () => {
  test("workerCwd and the preamble", () => {
    const dirExists = (p) => p === "/r/service";
    assert.equal(workerCwd({ labels: ["ENG-1", "service#2"], reposRoot: "/r", workCwd: "/w", dirExists }), "/r/service");
    assert.equal(workerCwd({ labels: ["nope#2"], reposRoot: "/r", workCwd: "/w", dirExists }), "/w");
    assert.equal(workerCwd({ cwd: "/c", labels: ["service#2"], reposRoot: "/r", workCwd: "/w", dirExists }), "/c");
    assert.match(workerPreamble({ reportCmd: "node /x report" }), /node \/x report --summary/);
  });
});

describe("send: the front is excluded from the dead scan too", () => {
  test("a dead front whose file carries the label is not reopened as a worker", async () => {
    e.writeFront("f0");
    e.writeSession("f0", "ENG-21 front");
    const r = await e.run("send", "--labels", "ENG-21", "--message", "x");
    assert.equal(r.out.action, "created");
    assert.equal(opens().length, 0);
  });
});

describe("init-front", () => {
  const front = () => JSON.parse(readFileSync(join(e.home, "front.json"), "utf8"));

  test("creates the front named dispatcher in the hub's default cwd; front.json at once, bootstrapped only after the bootstrap landed", async () => {
    let frontJsonAtSteer = null;
    e.hub.onNewSession = () => ({ hideFor: 1 });
    const origSteer = e.hub.server.listeners("request")[0];
    e.hub.server.removeAllListeners("request");
    e.hub.server.on("request", (req, res) => {
      if (req.url.endsWith("/api/steer")) frontJsonAtSteer = existsSync(join(e.home, "front.json")) ? front() : false;
      origSteer(req, res);
    });
    const r = await e.run("init-front");
    assert.equal(r.code, 0);
    assert.equal(r.out.action, "created");
    assert.equal(r.out.delivered, "confirmed");
    assert.deepEqual(
      newSessions().map((c) => c.body),
      [{ env: { SCG_HOME: join(e.home, "front-scg") } }],
    );
    const s = e.hub.sessions.get(r.out.sessionId);
    assert.equal(s.sessionName, "dispatcher");
    assert.match(s.history[0].text, /You are the dispatcher front\. Read `.*\/skill\/SKILL\.md` in full/);
    assert.match(s.history[0].text, /PI_HUB_URL=.* node '.*\/bin\/dispatch\.js'/);
    assert.deepEqual(frontJsonAtSteer, { sessionId: r.out.sessionId, bootstrapped: false });
    assert.deepEqual(front(), { sessionId: r.out.sessionId, bootstrapped: true });
  });

  test("--cwd and --no-bootstrap: front.json written under the lock as bootstrapped, no message", async () => {
    const r = await e.run("init-front", "--cwd", "/somewhere", "--no-bootstrap");
    assert.deepEqual([r.code, r.out.action], [0, "created"]);
    assert.equal(r.out.delivered, undefined);
    assert.deepEqual(
      newSessions().map((c) => c.body),
      [{ cwd: "/somewhere", env: { SCG_HOME: join(e.home, "front-scg") } }],
    );
    assert.deepEqual(front(), { sessionId: r.out.sessionId, bootstrapped: true });
    assert.equal(e.hub.callsTo(/\/api\/steer/).length, 0);
  });

  test("kept when live; kept when absent but not dead (E5: inside a reload gap); never a second process", async () => {
    e.writeFront("f1");
    e.hub.add("f1", { sessionName: "dispatcher" });
    // older front.json shape (no `bootstrapped`): counts as bootstrapped, no bootstrap resent
    assert.deepEqual((await e.run("init-front")).out, { action: "kept", sessionId: "f1" });
    assert.equal(e.hub.callsTo(/\/api\/steer/).length, 0);
    e.hub.sessions.get("f1").live = false;
    e.writeSession("f1", "dispatcher");
    e.psRows = [
      { pid: 7000, ppid: 1, pgid: 7000, comm: "zsh", args: `zsh -c setopt no_multios clobber; sleep 1 && tail -f /dev/null | PI_HTTP_PORT=1 pi --mode rpc --session '/s/2026-12-16T00-00-00-000Z_f1.jsonl'` },
      { pid: 7001, ppid: 7000, pgid: 7000, comm: "sleep", args: "sleep 1" },
    ];
    assert.deepEqual((await e.run("init-front")).out, { action: "kept", sessionId: "f1" });
    assert.equal(opens().length + newSessions().length, 0);
  });

  test("a crashed front is reopened with the same id and front.json unchanged", async () => {
    e.writeFront("f2");
    e.writeSession("f2", "dispatcher");
    e.writeDiscovery("f2");
    e.hub.add("f2", { live: false, sessionName: "dispatcher" });
    const r = await e.run("init-front");
    assert.deepEqual([r.code, r.out.action, r.out.sessionId, r.out.delivered], [0, "reopened", "f2", "confirmed"]);
    assert.deepEqual(
      opens().map((c) => c.body),
      [{ sessionId: "f2", env: { SCG_HOME: join(e.home, "front-scg") } }],
    );
    assert.equal(newSessions().length, 0);
    assert.deepEqual(front(), { sessionId: "f2" });
  });

  test("a dead front with no session file is replaced; a claim lost means kept", async () => {
    e.writeFront("f3");
    const r = await e.run("init-front", "--no-bootstrap");
    assert.equal(r.out.action, "created");
    assert.notEqual(front().sessionId, "f3");
    // a never-prompted front reloaded before its bootstrap (new id; the old one is dead with no file): replaced too
    writeFileSync(join(e.home, "front.json"), JSON.stringify({ sessionId: "f3b", bootstrapped: false }));
    const b = await e.run("init-front");
    assert.deepEqual([b.code, b.out.action, b.out.delivered], [0, "created", "confirmed"]);
    assert.deepEqual(front(), { sessionId: b.out.sessionId, bootstrapped: true });

    e.writeFront("f4");
    e.writeSession("f4", "dispatcher");
    e.writeDiscovery("f4");
    const deps = buildDeps(e.env, e.io);
    const { runInitFront } = await import("../src/send.js");
    const k = await runInitFront({ bootstrap: true }, { ...deps, claim: () => "changed" });
    assert.deepEqual(k.out, { action: "kept", sessionId: "f4" });
  });

  test("front_json_corrupt never creates a second front", async () => {
    mkdirSync(e.home, { recursive: true });
    writeFileSync(join(e.home, "front.json"), "{");
    const r = await e.run("init-front");
    assert.deepEqual([r.code, r.out.error], [1, "front_json_corrupt"]);
    assert.equal(newSessions().length, 0);
  });

  test("reopened but never visible: session_transitioning", async () => {
    e.writeFront("f5");
    e.writeSession("f5", "dispatcher");
    e.hub.onOpenSession = () => {};
    const r = await e.run("init-front");
    assert.deepEqual([r.code, r.out.error], [1, "session_transitioning"]);
  });

  test("bootstrap lost: exit 1 with the id; a rerun keeps that front and retries the bootstrap (no second front)", async () => {
    e.hub.onNewSession = () => ({ dropIdle: 99 });
    const r = await e.run("init-front");
    assert.deepEqual([r.code, r.out.action, r.out.delivered], [1, "created", false]);
    const id = r.out.sessionId;
    assert.ok(id);
    assert.deepEqual(front(), { sessionId: id, bootstrapped: false });

    e.hub.sessions.get(id).dropIdle = 0;
    const again = await e.run("init-front");
    assert.deepEqual([again.code, again.out.action, again.out.sessionId, again.out.delivered], [0, "kept", id, "confirmed"]);
    assert.equal(newSessions().length, 1);
    assert.match(e.hub.sessions.get(id).history.at(-1).text, /You are the dispatcher front/);
    assert.deepEqual(front(), { sessionId: id, bootstrapped: true });
    // bootstrapped: a further run only keeps it
    assert.deepEqual((await e.run("init-front")).out, { action: "kept", sessionId: id });
    assert.equal(e.hub.sessions.get(id).history.length, 1);
  });

  test("bootstrap queued: confirmer without a front notice; front.json names the front, not yet bootstrapped", async () => {
    e.hub.onNewSession = () => ({ busy: true });
    const q = await e.run("init-front");
    assert.deepEqual([q.code, q.out.delivered, q.out.confirmerPid], [0, "queued", 4242]);
    const h = JSON.parse(readFileSync(e.spawned[0].args[3], "utf8"));
    assert.equal(h.notifyFront, false);
    // Its confirmer marks this front bootstrapped once it sees the token (bin _confirm tests).
    assert.equal(h.bootstrapFront, q.out.sessionId);
    assert.deepEqual(front(), { sessionId: q.out.sessionId, bootstrapped: false });
  });

  test("two concurrent init-front create one front; the second keeps it while the first still delivers its bootstrap", async () => {
    const listener = e.hub.server.listeners("request")[0];
    e.hub.server.removeAllListeners("request");
    // The first bootstrap steer is held until one CLI has returned, so that bootstrap
    // cannot land before the other CLI has decided under the lock.
    const release = deferred();
    let held = false;
    e.hub.server.on("request", (req, res) => {
      if (!held && req.url.endsWith("/api/steer")) {
        held = true;
        release.promise.then(() => listener(req, res));
        return;
      }
      listener(req, res);
    });
    const runs = [e.run("init-front"), e.run("init-front")];
    Promise.race(runs).then(release.resolve);
    const rs = await Promise.all(runs);
    assert.equal(newSessions().length, 1);
    assert.deepEqual(rs.map((r) => r.out.action).sort(), ["created", "kept"]);
    assert.equal(new Set(rs.map((r) => r.out.sessionId)).size, 1);
    assert.deepEqual(rs.map((r) => r.out.delivered), ["confirmed", "confirmed"]);
    assert.deepEqual(front(), { sessionId: rs[0].out.sessionId, bootstrapped: true });
  });

  test("a front.json naming another front by the time the bootstrap lands is left alone", async () => {
    e.hub.onNewSession = () => ({});
    const deps = buildDeps(e.env, e.io);
    const { runInitFront } = await import("../src/send.js");
    const r = await runInitFront(
      { bootstrap: true },
      {
        ...deps,
        deliver: async (id, text) => {
          const out = await deps.deliver(id, text);
          e.writeFront("replacement");
          return out;
        },
      },
    );
    assert.deepEqual([r.exitCode, r.out.action, r.out.delivered], [0, "created", "confirmed"]);
    assert.deepEqual(front(), { sessionId: "replacement" });
  });

  describe("--no-kept-bootstrap (the supervisor's runs)", () => {
    const steers = () => e.hub.callsTo(/\/api\/steer$/).length;
    const notBootstrapped = (id) => {
      mkdirSync(e.home, { recursive: true });
      writeFileSync(join(e.home, "front.json"), JSON.stringify({ sessionId: id, bootstrapped: false }));
    };

    test("a kept front saying bootstrapped:false gets no bootstrap; without the flag it does", async () => {
      notBootstrapped("fk");
      e.hub.add("fk", { sessionName: "dispatcher" });
      const r = await e.run("init-front", "--no-kept-bootstrap");
      assert.deepEqual([r.code, r.out], [0, { action: "kept", sessionId: "fk" }]);
      assert.equal(steers(), 0);
      assert.deepEqual(front(), { sessionId: "fk", bootstrapped: false });
      const human = await e.run("init-front");
      assert.deepEqual([human.code, human.out.action, human.out.delivered], [0, "kept", "confirmed"]);
      assert.equal(steers(), 1);
    });

    test("created and reopened fronts still get their bootstrap", async () => {
      const c = await e.run("init-front", "--no-kept-bootstrap");
      assert.deepEqual([c.code, c.out.action, c.out.delivered], [0, "created", "confirmed"]);
      e.writeFront("fr");
      e.writeSession("fr", "dispatcher");
      e.writeDiscovery("fr");
      e.hub.add("fr", { live: false, sessionName: "dispatcher" });
      const o = await e.run("init-front", "--no-kept-bootstrap");
      assert.deepEqual([o.code, o.out.action, o.out.delivered], [0, "reopened", "confirmed"]);
      assert.equal(steers(), 2);
    });

    test("a queued bootstrap (confirmer alive), then the front absent from the list (not dead) and listed again: exactly one bootstrap in total", async () => {
      e.hub.onNewSession = () => ({ busy: true });
      const q = await e.run("init-front");
      assert.deepEqual([q.code, q.out.action, q.out.delivered], [0, "created", "queued"]);
      const id = q.out.sessionId;
      assert.equal(steers(), 1);
      // A reload gap: not listed, its wrapper alive.
      e.hub.sessions.get(id).live = false;
      e.writeSession(id, "dispatcher");
      e.psRows = reloadWrapperRows(id, "pi");
      for (let i = 0; i < 3; i++) {
        const k = await e.run("init-front", "--no-kept-bootstrap");
        assert.deepEqual([k.code, k.out], [0, { action: "kept", sessionId: id }]);
      }
      e.hub.sessions.get(id).live = true;
      e.psRows = [];
      const k = await e.run("init-front", "--no-kept-bootstrap");
      assert.deepEqual([k.code, k.out], [0, { action: "kept", sessionId: id }]);
      assert.equal(steers(), 1);
      assert.deepEqual(front(), { sessionId: id, bootstrapped: false });
    });

    test("pm2-restart-style double init-front: two concurrent kept runs send none", async () => {
      notBootstrapped("fd");
      e.hub.add("fd", { sessionName: "dispatcher" });
      const rs = await Promise.all([e.run("init-front", "--no-kept-bootstrap"), e.run("init-front", "--no-kept-bootstrap")]);
      assert.deepEqual(
        rs.map((r) => [r.code, r.out]),
        [
          [0, { action: "kept", sessionId: "fd" }],
          [0, { action: "kept", sessionId: "fd" }],
        ],
      );
      assert.equal(steers(), 0);
    });
  });

  test("kept and reopened never rewrite the front.json read at lock start (a concurrent bootstrapped:true survives)", async () => {
    const { runInitFront } = await import("../src/send.js");
    for (const path of ["kept", "reopened"]) {
      const id = `fl-${path}`;
      mkdirSync(e.home, { recursive: true });
      writeFileSync(join(e.home, "front.json"), JSON.stringify({ sessionId: id, bootstrapped: false }));
      if (path === "kept") e.hub.add(id, { sessionName: "dispatcher" });
      else {
        e.writeSession(id, "dispatcher");
        e.writeDiscovery(id);
        e.hub.add(id, { live: false, sessionName: "dispatcher" });
      }
      const deps = buildDeps(e.env, e.io);
      // Another init-front's outside-the-lock write lands while this one holds the lock.
      const concurrent = () => writeFileSync(join(e.home, "front.json"), JSON.stringify({ sessionId: id, bootstrapped: true }));
      const client = {
        ...deps.client,
        listSessions: async () => {
          const list = await deps.client.listSessions();
          if (path === "kept") concurrent();
          return list;
        },
        openSession: async (sid) => {
          const r = await deps.client.openSession(sid);
          concurrent();
          return r;
        },
      };
      const r = await runInitFront({ bootstrap: false }, { ...deps, client });
      assert.deepEqual([r.exitCode, r.out.action], [0, path], path);
      assert.deepEqual(front(), { sessionId: id, bootstrapped: true }, path);
    }
  });
});

describe("a reload wrapper of a never-prompted session (P4 S3': pi starts a new id) does not keep the old id alive", () => {
  const front = () => JSON.parse(readFileSync(join(e.home, "front.json"), "utf8"));
  const PHASES = ["sleep", "node", "pi"];

  for (const phase of PHASES) {
    test(`isDead, ${phase} phase: dead without a session file, alive (process) with one`, async () => {
      e.psRows = [...reloadWrapperRows("front-old", phase, 7100), ...reloadWrapperRows("worker-old", phase, 7200)];
      const deps = buildDeps(e.env, e.io);
      for (const id of ["front-old", "worker-old"]) {
        assert.deepEqual(await deps.isDead(id, sessionFile(deps, id)), { dead: true, reason: null, discovery: { state: "absent" } }, id);
        e.writeSession(id, "x");
        assert.deepEqual(await deps.isDead(id, sessionFile(deps, id)), { dead: false, reason: "process", discovery: { state: "absent" } }, id);
      }
    });

    test(`init-front, ${phase} phase: a never-prompted front is replaced; with its file it is kept (reload gap)`, async () => {
      mkdirSync(e.home, { recursive: true });
      writeFileSync(join(e.home, "front.json"), JSON.stringify({ sessionId: "f-old", bootstrapped: false }));
      e.psRows = reloadWrapperRows("f-old", phase);
      const r = await e.run("init-front");
      assert.deepEqual([r.code, r.out.action, r.out.delivered], [0, "created", "confirmed"]);
      assert.notEqual(r.out.sessionId, "f-old");
      assert.deepEqual(front(), { sessionId: r.out.sessionId, bootstrapped: true });
      assert.equal(newSessions().length, 1);

      e.writeFront("f-prompted");
      e.writeSession("f-prompted", "dispatcher");
      e.psRows = reloadWrapperRows("f-prompted", phase);
      assert.deepEqual((await e.run("init-front")).out, { action: "kept", sessionId: "f-prompted" });
      assert.equal(newSessions().length + opens().length, 1);
    });

    test(`send --session, ${phase} phase: a never-prompted worker is session_not_found; with its file the reload gap is waited for`, async () => {
      e.writeDiscovery("w-old"); // left behind by the reloaded pi (dead piPid)
      e.psRows = reloadWrapperRows("w-old", phase);
      const r = await e.run("send", "--session", "w-old", "--message", "x");
      assert.deepEqual([r.code, r.out.error, r.out.sessionId], [1, "session_not_found", "w-old"]);
      assert.equal(opens().length + newSessions().length, 0);

      e.writeSession("w-prompted", "ENG-70 x");
      e.psRows = reloadWrapperRows("w-prompted", phase);
      e.hub.add("w-prompted", { live: false, sessionName: "ENG-70 x" });
      let polls = 0;
      const orig = e.io.sleep;
      e.io.sleep = async (ms) => {
        if (++polls === 4) e.hub.sessions.get("w-prompted").live = true;
        await orig(ms);
      };
      const back = await e.run("send", "--session", "w-prompted", "--message", "y");
      assert.deepEqual([back.code, back.out.action, back.out.sessionId], [0, "sent", "w-prompted"]);
      assert.equal(opens().length + newSessions().length, 0);
    });
  }
});

describe("init-front: the front-only environment (self-consistency-guard off)", () => {
  test("the front's spawn carries SCG_HOME=<home>/front-scg with scg-mode off; a worker's create carries no env", async () => {
    const r = await e.run("init-front", "--no-bootstrap");
    assert.equal(r.code, 0);
    const body = e.hub.callsTo(/^POST \/api\/new-session/)[0].body;
    assert.deepEqual(body, { env: { SCG_HOME: join(e.home, "front-scg") } });
    // a missing scg-mode reads as "on" in the guard, so the file must say off
    assert.equal(readFileSync(join(e.home, "front-scg", "scg-mode"), "utf8"), "off\n");
    // a worker created by send gets no env (the reopened dead worker's body is asserted in the S5/F6 test)
    await e.run("send", "--labels", "ENG-1", "--message", "work");
    const worker = e.hub.callsTo(/^POST \/api\/new-session/)[1];
    assert.equal("env" in worker.body, false);
    // a dead front reopened by id (send --session <frontId>) keeps its env
    const ffile = e.writeSession(r.out.sessionId, ["dispatcher"]);
    e.writeDiscovery(r.out.sessionId, { sessionFile: ffile });
    e.hub.sessions.get(r.out.sessionId).live = false;
    const back = await e.run("send", "--session", r.out.sessionId, "--message", "hello front");
    assert.equal(back.out.action, "reopened");
    assert.deepEqual(e.hub.callsTo(/^POST \/api\/open-session/).at(-1).body, { sessionId: r.out.sessionId, env: { SCG_HOME: join(e.home, "front-scg") } });
  });
});

describe("ls", () => {
  test("live sessions with isFront; --label filters; no live match lists dead ones", async () => {
    e.writeFront("f");
    e.hub.add("f", { sessionName: "dispatcher", lastActiveAt: 5 });
    e.hub.add("w", { sessionName: "ENG-30 w", busy: true });
    const all = await e.run("ls");
    assert.deepEqual(all.out.sessions, [
      { sessionId: "f", name: "dispatcher", busy: false, cwd: "/work", lastActiveAt: 5, isFront: true },
      { sessionId: "w", name: "ENG-30 w", busy: true, cwd: "/work", lastActiveAt: 0, isFront: false },
    ]);
    const hit = await e.run("ls", "--label", "ENG-30");
    assert.deepEqual(
      hit.out.sessions.map((s) => s.sessionId),
      ["w"],
    );
    assert.equal(hit.out.dead, undefined);
    const file = e.writeSession("d", "ENG-31 old");
    const dead = await e.run("ls", "--label", "netSkope/x#1");
    assert.deepEqual(dead.out, { sessions: [], dead: [] });
    const d2 = await e.run("ls", "--label", "ENG-31");
    assert.equal(d2.out.dead[0].sessionId, "d");
    assert.equal(d2.out.dead[0].file, file);
  });

  test("--label: a dead front whose file carries the label is not in the dead list (as in send)", async () => {
    e.writeFront("f0");
    e.writeSession("f0", "ENG-21 front", { fileUuid: "uf" });
    e.writeSession("w0", "ENG-21 worker", { fileUuid: "uw" });
    const r = await e.run("ls", "--label", "ENG-21");
    assert.deepEqual(r.out.sessions, []);
    assert.deepEqual(
      r.out.dead.map((h) => h.sessionId),
      ["w0"],
    );
  });

  test("--label A,B lists only sessions carrying every label, live and dead", async () => {
    e.hub.add("one", { sessionName: "ENG-32 one" });
    e.hub.add("both", { sessionName: "ENG-32 service#4 both" });
    const live = await e.run("ls", "--label", "ENG-32,service#4");
    assert.deepEqual(
      live.out.sessions.map((s) => s.sessionId),
      ["both"],
    );
    e.writeSession("d1", "ENG-33 x", { fileUuid: "u1" });
    e.writeSession("d2", "ENG-33 service#5 x", { fileUuid: "u2" });
    const dead = await e.run("ls", "--label", "ENG-33 service#5");
    assert.deepEqual(dead.out.sessions, []);
    assert.deepEqual(
      dead.out.dead.map((h) => h.sessionId),
      ["d2"],
    );
  });
});

describe("label (rename a live worker without a message)", () => {
  const renames = () => e.hub.callsTo(/\/api\/rename-session/);
  const nameOf = (id) => e.hub.sessions.get(id).sessionName;
  const turns = (id) => e.hub.sessions.get(id).history.length;

  test("--add adds every label after the leading ones, keeps the title, delivers nothing, and leaves the front alone", async () => {
    e.writeFront("f");
    e.hub.add("f", { sessionName: "dispatcher" });
    e.hub.add("w", { sessionName: "csv export" });
    const r = await e.run("label", "--session", "w", "--add", "ENG-5,service#9");
    assert.deepEqual([r.code, r.out], [0, { action: "label", sessionId: "w", name: "ENG-5 service#9 csv export", changed: true }]);
    assert.equal(nameOf("w"), "ENG-5 service#9 csv export");
    assert.equal(turns("w"), 0);
    assert.equal(e.hub.callsTo(/\/s\/w\/api\/(steer|prompt)/).length, 0);
    assert.equal(nameOf("f"), "dispatcher");
    // routed by every given label now
    const ls = await e.run("ls", "--label", "ENG-5,service#9");
    assert.deepEqual(ls.out.sessions.map((s) => s.sessionId), ["w"]);
  });

  test("--remove drops labels, also a punctuation-wrapped one; both in one call; an emptied name is worker", async () => {
    e.hub.add("w", { sessionName: "ENG-1 csv UTF-8, export" });
    const r = await e.run("label", "--session", "w", "--remove", "UTF-8", "--add", "ENG-2");
    assert.deepEqual([r.code, r.out.name, r.out.changed], [0, "ENG-1 ENG-2 csv export", true]);
    e.hub.add("v", { sessionName: "ENG-3" });
    assert.equal((await e.run("label", "--session", "v", "--remove", "ENG-3")).out.name, "worker");
  });

  test("a no-op (label already there, label absent) answers changed:false and calls no rename", async () => {
    e.hub.add("w", { sessionName: "ENG-1 x" });
    assert.deepEqual((await e.run("label", "--session", "w", "--add", "ENG-1")).out, { action: "label", sessionId: "w", name: "ENG-1 x", changed: false });
    assert.equal((await e.run("label", "--session", "w", "--remove", "ENG-9")).out.changed, false);
    e.hub.add("u", { sessionName: "" });
    assert.equal((await e.run("label", "--session", "u", "--remove", "ENG-9")).out.changed, false);
    assert.equal(renames().length, 0);
  });

  test("a label another live worker carries is refused with label_taken (all of them listed, nothing renamed); --force overrides", async () => {
    e.writeFront("f");
    e.hub.add("f", { sessionName: "dispatcher" });
    e.hub.add("w", { sessionName: "work" });
    e.hub.add("a", { sessionName: "ENG-1 first" });
    e.hub.add("b", { sessionName: "service#2 second" });
    const r = await e.run("label", "--session", "w", "--add", "ENG-1,service#2,ENG-3");
    assert.equal(r.code, 1);
    assert.equal(r.out.error, "label_taken");
    assert.deepEqual(r.out.taken.map((t) => [t.label, t.sessions.map((s) => s.sessionId)]), [["ENG-1", ["a"]], ["service#2", ["b"]]]);
    assert.equal(renames().length, 0);
    const f = await e.run("label", "--session", "w", "--add", "ENG-1", "--force");
    assert.deepEqual([f.code, f.out.name], [0, "ENG-1 work"]);
  });

  test("the front's own name never counts as a holder, and the front is never renamed", async () => {
    e.writeFront("f");
    e.hub.add("f", { sessionName: "dispatcher ENG-7" });
    e.hub.add("w", { sessionName: "work" });
    assert.equal((await e.run("label", "--session", "w", "--add", "ENG-7")).out.name, "ENG-7 work");
    assert.deepEqual((await e.run("label", "--session", "f", "--add", "ENG-8")).out, { error: "session_is_front", sessionId: "f" });
    // a session named like the front is the front even if front.json is gone
    e.hub.add("g", { sessionName: "dispatcher" });
    assert.equal((await e.run("label", "--session", "g", "--add", "ENG-8")).out.error, "session_is_front");
  });

  test("a label the session already carries is not a collision with itself", async () => {
    e.hub.add("w", { sessionName: "ENG-1 x" });
    assert.equal((await e.run("label", "--session", "w", "--add", "ENG-1")).out.changed, false);
    e.hub.add("a", { sessionName: "ENG-2 y" });
    assert.equal((await e.run("label", "--session", "a", "--add", "ENG-2")).out.changed, false);
  });

  test("a label that cannot be removed (part of a longer word) is label_not_removable and nothing is renamed", async () => {
    e.hub.add("w", { sessionName: "ENG-1/ENG-2 x" });
    const r = await e.run("label", "--session", "w", "--remove", "ENG-1");
    assert.deepEqual([r.code, r.out.error, r.out.labels, r.out.name], [1, "label_not_removable", ["ENG-1"], "ENG-1/ENG-2 x"]);
    assert.equal(renames().length, 0);
    assert.equal(nameOf("w"), "ENG-1/ENG-2 x");
  });

  test("a dead or unknown session is session_not_live: no reopen, no rename", async () => {
    e.writeSession("dead", "ENG-4 old");
    e.hub.add("dead", { live: false, sessionName: "ENG-4 old" });
    for (const id of ["dead", "ghost"]) {
      const r = await e.run("label", "--session", id, "--add", "ENG-5");
      assert.deepEqual([r.code, r.out], [1, { error: "session_not_live", sessionId: id }]);
    }
    assert.equal(renames().length, 0);
    assert.equal(opens().length, 0);
  });
});
