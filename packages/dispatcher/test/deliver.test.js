import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  BUSY_DEADLINE_MS,
  CONFIRMER_MAX_MS,
  DELIVER_DEADLINE_MS,
  deliver,
  historyHasToken,
  IDLE_RESEND_MS,
  lostNotice,
  runConfirmer,
  tokenIndex,
  tokenTag,
  withToken,
} from "../src/deliver.js";
import { createHubClient } from "../src/hub-client.js";
import { fakeClock, startFakeHub } from "./helpers/fake-hub.js";

let hub;
let client;
before(async () => {
  hub = await startFakeHub();
  client = createHubClient({ baseUrl: hub.url });
});
after(() => hub.close());
beforeEach(() => {
  hub.sessions.clear();
  hub.calls.length = 0;
});

const tokenCount = (s, token) => s.history.filter((e) => e.role === "user" && e.text.includes(token)).length;
const run = (sessionId, over = {}) => {
  const clock = over.clock ?? fakeClock();
  return deliver({ client, sessionId, text: "do the thing", token: over.token ?? "tok-1", now: clock.now, sleep: clock.sleep, ...over });
};

test("defaults (Deviation 9)", () => {
  assert.deepEqual([DELIVER_DEADLINE_MS, BUSY_DEADLINE_MS, IDLE_RESEND_MS, CONFIRMER_MAX_MS], [90000, 10000, 15000, 1800000]);
});

describe("token helpers", () => {
  test("withToken appends once; historyHasToken looks at user entries only", () => {
    assert.equal(withToken("hi", "T"), `hi\n\n${tokenTag("T")}`);
    assert.equal(withToken("hi T", "T"), "hi T");
    assert.equal(historyHasToken([{ role: "assistant", text: "T" }, { role: "user" }], "T"), false);
    assert.equal(historyHasToken([{ role: "user", text: "x T" }], "T"), true);
    assert.equal(historyHasToken(undefined, "T"), false);
    assert.match(lostNotice({ sessionId: "w1", token: "T" }, "dead"), /w1.*T.*dead/);
  });
});

describe("the confirmed token's absolute index", () => {
  test("past 200 entries: start + i of the tail window, not the position in the page", async () => {
    const s = hub.add("w", { history: Array.from({ length: 250 }, (_, i) => ({ role: "assistant", text: `e${i}` })) });
    const r = await run("w");
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.index, 250);
    assert.ok(s.history[250].text.includes("tok-1"));
    assert.ok(hub.callsTo(/\/api\/history\?limit=200$/).length >= 1);
  });

  test("tokenIndex: absolute by `start`, a page without start is a tail window, -1 when absent", () => {
    const h = [{ role: "assistant", text: "T" }, { role: "user", text: "x T" }];
    assert.equal(tokenIndex({ history: h, start: 40, total: 100 }, "T"), 41);
    assert.equal(tokenIndex({ history: h, total: 100 }, "T"), 99);
    assert.equal(tokenIndex({ history: h }, "T"), 1);
    assert.equal(tokenIndex({ history: h, start: 0 }, "nope"), -1);
    assert.equal(tokenIndex(null, "T"), -1);
  });
});

describe("deliver inline", () => {
  test("idle target: confirmed on the first read; followUp only, never /api/prompt (S4)", async () => {
    const s = hub.add("w");
    const r = await run("w");
    assert.deepEqual(
      { delivered: r.delivered, confirmed: r.confirmed, attempts: r.attempts },
      { delivered: "confirmed", confirmed: true, attempts: 1 },
    );
    assert.equal(tokenCount(s, "tok-1"), 1);
    assert.deepEqual(
      hub.callsTo(/\/api\/(steer|prompt)/).map((c) => [c.url, c.body.mode]),
      [["/s/w/api/steer", "followUp"]],
    );
  });

  test("S6/F5: a queued followUp is absent while busy, appears at idle, and is not resent", async () => {
    const s = hub.add("w", { busy: true, busySeq: [true, true, true, false] });
    const r = await run("w");
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.attempts, 1);
    assert.equal(tokenCount(s, "tok-1"), 1);
  });

  test("F2: the bridge answers ok:true but drops the followUp while idle: resend after IDLE_RESEND_MS (rule b)", async () => {
    const s = hub.add("w", { dropIdle: 1 });
    const clock = fakeClock();
    const r = await run("w", { clock });
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.attempts, 2);
    assert.equal(tokenCount(s, "tok-1"), 1);
    assert.ok(clock.t - 1_000_000 >= IDLE_RESEND_MS);
  });

  test("dropped while reporting busy (e.g. /compact): resend at busy-to-idle (rule a)", async () => {
    const s = hub.add("w", { busy: true, dropBusy: 1, busySeq: [true, true, false] });
    const r = await run("w");
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.attempts, 2);
    assert.equal(tokenCount(s, "tok-1"), 1);
  });

  test("lost: attempts exhausted with the target idle and the token absent", async () => {
    hub.add("w", { dropIdle: 99 });
    const r = await run("w", { maxAttempts: 3 });
    assert.deepEqual(
      { delivered: r.delivered, reason: r.reason, attempts: r.attempts },
      { delivered: false, reason: "timeout", attempts: 3 },
    );
  });

  test("deadline: still busy -> queued with the loop state; idle -> lost timeout", async () => {
    hub.add("busy", { busy: true });
    const q = await run("busy", { deadlineMs: 5000, idleResendMs: 1e9 });
    assert.equal(q.delivered, "queued");
    assert.equal(q.confirmed, false);
    assert.deepEqual(
      { sessionId: q.state.sessionId, token: q.state.token, attempts: q.state.attempts, seenBusy: q.state.seenBusy },
      { sessionId: "busy", token: "tok-1", attempts: 1, seenBusy: true },
    );
    assert.match(q.state.message, /dispatch-token tok-1/);
    hub.add("idle", { dropIdle: 1 });
    const l = await run("idle", { deadlineMs: 5000, idleResendMs: 1e9 });
    assert.deepEqual([l.delivered, l.reason], [false, "timeout"]);
  });

  test("target vanishing after the POST: lost unreachable at the deadline", async () => {
    const clock = fakeClock();
    const t = hub.add("w2", { dropIdle: 1 });
    let n = 0;
    const r2 = await deliver({
      client: {
        ...client,
        status: async (id) => {
          if (n++ > 0) throw new Error("gone");
          return client.status(id);
        },
      },
      sessionId: "w2",
      text: "x",
      token: "tok-2",
      now: clock.now,
      sleep: clock.sleep,
      deadlineMs: 3000,
      idleResendMs: 1e9,
    });
    assert.deepEqual([r2.delivered, r2.reason], [false, "unreachable"]);
    assert.equal(tokenCount(t, "tok-2"), 0);
  });

  test("the first POST failing is retried until it succeeds, or reported unreachable", async () => {
    const s = hub.add("w", { live: false });
    const clock = fakeClock();
    let sleeps = 0;
    const r = await run("w", {
      clock,
      sleep: async (ms) => {
        if (++sleeps === 2) s.live = true;
        await clock.sleep(ms);
      },
    });
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.attempts, 1);
    const r2 = await run("missing", { deadlineMs: 3000 });
    assert.deepEqual([r2.delivered, r2.reason, r2.attempts], [false, "unreachable", 0]);
  });

  test("F5: a history read failing after the token landed is no reason to resend (busy-to-idle)", async () => {
    // status: busy at the POST, busy, then idle (the queued followUp lands in history)
    const s = hub.add("w", { busy: true, busySeq: [true, true, false] });
    let reads = 0;
    const flaky = {
      ...client,
      history: async (id, o) => {
        // the second read is the first after busy-to-idle: the token is already in history
        if (++reads === 2) throw new Error("history 502");
        return client.history(id, o);
      },
    };
    const r = await run("w", { client: flaky });
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.attempts, 1);
    assert.equal(tokenCount(s, "tok-1"), 1);
    assert.equal(hub.callsTo(/\/api\/steer/).length, 1);
    assert.equal(reads, 3);
  });

  test("busyCapMs applies only to a target busy at POST time", async () => {
    hub.add("busy", { busy: true });
    const q = await run("busy", { busyCapMs: BUSY_DEADLINE_MS });
    assert.equal(q.delivered, "queued");
    const s = hub.add("later", { busySeq: [false, false, true, true, true, true, false] });
    const clock = fakeClock();
    const r = await run("later", { clock, busyCapMs: 1 });
    assert.equal(r.delivered, "confirmed");
    assert.equal(tokenCount(s, "tok-1"), 1);
  });
});

describe("detached confirmer loop (Deviation 9)", () => {
  async function queuedOn(id, fields) {
    hub.add(id, fields);
    const q = await run(id, { busyCapMs: BUSY_DEADLINE_MS });
    assert.equal(q.delivered, "queued");
    return q.state;
  }
  const confirm = (state, over = {}) => {
    const clock = over.clock ?? fakeClock(2_000_000);
    return runConfirmer(state, { client, now: clock.now, sleep: clock.sleep, ...over });
  };

  test("a followUp dropped while busy is resent after busy-to-idle", async () => {
    const state = await queuedOn("w", { busy: true, dropBusy: 1 });
    const s = hub.sessions.get("w");
    s.busySeq = [true, true, false];
    const r = await confirm(state);
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.attempts, 2);
    assert.equal(tokenCount(s, "tok-1"), 1);
  });

  test("keeps watching past DELIVER_DEADLINE_MS while the target stays busy", async () => {
    const state = await queuedOn("w", { busy: true });
    const s = hub.sessions.get("w");
    s.busySeq = [...Array(200).fill(true), false];
    const clock = fakeClock(2_000_000);
    const r = await confirm(state, { clock });
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.attempts, 1);
    assert.ok(clock.t - 2_000_000 > DELIVER_DEADLINE_MS);
  });

  test("a reload gap (absent, not dead) is watched through; the dropped followUp is resent on return", async () => {
    const state = await queuedOn("w", { busy: true });
    const s = hub.sessions.get("w");
    s.live = false;
    s.queue.length = 0; // a reload drops the in-memory followUp
    s.busy = false;
    let gone = 0;
    const r = await confirm(state, {
      isGone: async () => {
        if (++gone === 3) s.live = true;
        return false;
      },
    });
    assert.equal(r.delivered, "confirmed");
    assert.equal(r.attempts, 2);
    assert.equal(gone, 3);
  });

  test("a confirmed-dead target is lost and the front is notified", async () => {
    const state = await queuedOn("w", { busy: true });
    hub.sessions.get("w").live = false;
    const notices = [];
    const r = await confirm(state, { isGone: async () => true, notify: async (x) => notices.push(x) });
    assert.deepEqual([r.delivered, r.reason], [false, "dead"]);
    assert.equal(notices.length, 1);
  });

  test("attempts exhausted: lost notification; a failing notify is swallowed", async () => {
    const state = await queuedOn("w", { busy: true, dropBusy: 1 });
    const s = hub.sessions.get("w");
    s.dropIdle = 99;
    s.busySeq = [false];
    const r = await confirm(state, {
      maxAttempts: 2,
      notify: async () => {
        throw new Error("front down");
      },
    });
    assert.deepEqual([r.delivered, r.reason, r.attempts], [false, "timeout", 2]);
  });

  test("the wall-clock cap ends a watch on a target that never goes idle", async () => {
    const state = await queuedOn("w", { busy: true });
    const clock = fakeClock(2_000_000);
    const r = await confirm(state, { clock, maxMs: 30_000 });
    assert.deepEqual([r.delivered, r.reason], [false, "cap"]);
    assert.equal(clock.t - 2_000_000, 30_000);
  });
});

describe("send/report mutual wait (Deviation 9)", () => {
  /**
   * The front runs `send` to a busy worker; the worker's turn is a `report`
   * to the front, which is busy for as long as its `send` runs. Each party is
   * idle again only when its own CLI call returns.
   */
  async function stall(busyCapMs) {
    const front = hub.add("front", { busy: true });
    const worker = hub.add("worker", { busy: true });
    const sendClock = fakeClock(1_000_000);
    const reportClock = fakeClock(1_000_000);
    const returns = []; // in return order, each with its own elapsed time
    const send = deliver({ client, sessionId: "worker", text: "task", token: "send-tok", now: sendClock.now, sleep: sendClock.sleep, busyCapMs }).then((r) => {
      returns.push({ who: "send", elapsed: sendClock.t - 1_000_000, delivered: r.delivered });
      hub.setBusy("front", false); // the front's bash tool returned: its turn ends
      return r;
    });
    const report = deliver({ client, sessionId: "front", text: "done", token: "report-tok", now: reportClock.now, sleep: reportClock.sleep }).then((r) => {
      returns.push({ who: "report", elapsed: reportClock.t - 1_000_000, delivered: r.delivered });
      hub.setBusy("worker", false);
      return r;
    });
    const [s, r] = await Promise.all([send, report]);
    return { s, r, sendClock, reportClock, front, worker, returns };
  }

  test("without the inline busy cap the first side to return only does so at the whole deadline", async () => {
    const { returns } = await stall(null);
    assert.equal(returns.length, 2);
    const [first] = returns;
    assert.ok(first.elapsed >= DELIVER_DEADLINE_MS, JSON.stringify(returns));
    assert.equal(first.delivered, "queued"); // still stalled when it gave up
  });

  test("with BUSY_DEADLINE_MS the send hands off, the front goes idle and the report is confirmed", async () => {
    const { s, r, sendClock, front } = await stall(BUSY_DEADLINE_MS);
    assert.equal(s.delivered, "queued");
    assert.ok(sendClock.t - 1_000_000 < DELIVER_DEADLINE_MS);
    assert.ok(sendClock.t - 1_000_000 >= BUSY_DEADLINE_MS);
    assert.equal(r.delivered, "confirmed");
    assert.equal(tokenCount(front, "report-tok"), 1);
  });
});
