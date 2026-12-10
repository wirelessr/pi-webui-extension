import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildSessionList,
  diffBusyTransitions,
  lastMessageTimestamp,
  lastUserMessageTimestamp,
  parseProxyPath,
  pickSession,
  readWakes,
  scanSessionActivity,
  updateUnread,
} from "../src/hub-helpers.js";

describe("parseProxyPath", () => {
  const cases = [
    { url: "/s/abc/api/status", expected: { sessionId: "abc", rest: "/api/status" } },
    { url: "/s/abc/api/prompt?x=1", expected: { sessionId: "abc", rest: "/api/prompt?x=1" } },
    { url: "/s/abc", expected: { sessionId: "abc", rest: "/" } },
    { url: "/s/abc/", expected: { sessionId: "abc", rest: "/" } },
    { url: "/s/019f-77%2Fweird/api", expected: { sessionId: "019f-77/weird", rest: "/api" } },
    { url: "/api/sessions", expected: null },
    { url: "/app.js", expected: null },
    { url: "/", expected: null },
  ];
  for (const c of cases) {
    test(c.url, () => assert.deepEqual(parseProxyPath(c.url), c.expected));
  }
});

describe("pickSession", () => {
  const sessions = [{ sessionId: "a" }, { sessionId: "b" }];
  test("finds by id", () => assert.equal(pickSession(sessions, "b").sessionId, "b"));
  test("null when absent", () => assert.equal(pickSession(sessions, "z"), null));
});

describe("buildSessionList", () => {
  const alive = (pid) => pid === 100 || pid === 101 || pid === 103;

  test("keeps only live pids", () => {
    const list = buildSessionList(
      [
        { sessionId: "a", pid: 100, port: 7331 },
        { sessionId: "b", pid: 999, port: 7332 }, // dead
      ],
      alive,
    );
    assert.deepEqual(list.map((s) => s.sessionId), ["a"]);
  });

  test("dedupes by sessionId keeping newest startedAt", () => {
    const list = buildSessionList(
      [
        { sessionId: "a", pid: 100, port: 7331, startedAt: 1, sessionName: "old" },
        { sessionId: "a", pid: 101, port: 7333, startedAt: 5, sessionName: "new" },
      ],
      alive,
    );
    assert.equal(list.length, 1);
    assert.equal(list[0].sessionName, "new");
    assert.equal(list[0].port, 7333);
  });

  test("sorts by last activity, newest first; port breaks ties", () => {
    const list = buildSessionList(
      [
        { sessionId: "a", pid: 103, port: 7335, sessionFile: "/a.jsonl" },
        { sessionId: "b", pid: 101, port: 7331, sessionFile: "/b.jsonl" },
        { sessionId: "c", pid: 100, port: 7333, sessionFile: "/c.jsonl" },
      ],
      alive,
      (f) => ({ "/a.jsonl": 900, "/b.jsonl": 100, "/c.jsonl": 100 })[f],
    );
    assert.deepEqual(list.map((s) => [s.sessionId, s.lastActiveAt]), [["a", 900], ["b", 100], ["c", 100]]);
  });

  test("lastActiveAt falls back to startedAt when there is no file or it is unreadable", () => {
    const list = buildSessionList(
      [
        { sessionId: "nofile", pid: 100, port: 7331, startedAt: 50 },
        { sessionId: "gone", pid: 101, port: 7332, startedAt: 70, sessionFile: "/x.jsonl" },
        { sessionId: "bare", pid: 103, port: 7333 },
      ],
      alive,
      () => null,
    );
    assert.deepEqual(list.map((s) => [s.sessionId, s.lastActiveAt]), [["gone", 70], ["nofile", 50], ["bare", 0]]);
  });

  test("liveness follows piPid, not pid — a dead pi under a live shell is a ghost", () => {
    // `pi -p`/manual run: pid is the user's long-lived interactive shell (alive),
    // piPid is the pi process (dead). Must be dropped, not shown as alive.
    const list = buildSessionList(
      [
        { sessionId: "ghost", pid: 100, piPid: 999, port: 7335 }, // shell alive, pi dead
        { sessionId: "real", pid: 100, piPid: 101, port: 7331 }, // both alive
      ],
      alive,
    );
    assert.deepEqual(list.map((s) => s.sessionId), ["real"]);
  });

  test("piPid alive keeps the session even when the recorded pid is dead", () => {
    const list = buildSessionList([{ sessionId: "a", pid: 999, piPid: 101, port: 7331 }], alive);
    assert.deepEqual(list.map((s) => s.sessionId), ["a"]);
  });

  test("skips malformed entries", () => {
    const list = buildSessionList([null, {}, { sessionId: "a" }, { sessionId: "a", pid: 100, port: 7331 }], alive);
    assert.deepEqual(list.map((s) => s.sessionId), ["a"]);
  });

  test("projects only the browser-facing fields", () => {
    const list = buildSessionList([{ sessionId: "a", pid: 100, port: 7331, sessionName: "x", cwd: "/c", secret: "nope" }], alive);
    assert.deepEqual(list[0], { sessionId: "a", sessionName: "x", port: 7331, pid: 100, cwd: "/c", lastActiveAt: 0 });
  });
});

describe("diffBusyTransitions", () => {
  test("fires done on busy -> idle", () => {
    const prev = new Map([["a", true]]);
    const { done, nextBusy } = diffBusyTransitions(prev, [{ sessionId: "a", sessionName: "A", busy: false }]);
    assert.deepEqual(done, [{ sessionId: "a", sessionName: "A" }]);
    assert.equal(nextBusy.get("a"), false);
  });

  test("does not fire on first sight (idle)", () => {
    const { done } = diffBusyTransitions(new Map(), [{ sessionId: "a", busy: false }]);
    assert.deepEqual(done, []);
  });

  test("does not fire on first sight (busy)", () => {
    const { done, nextBusy } = diffBusyTransitions(new Map(), [{ sessionId: "a", busy: true }]);
    assert.deepEqual(done, []);
    assert.equal(nextBusy.get("a"), true);
  });

  test("does not fire while still busy", () => {
    const { done } = diffBusyTransitions(new Map([["a", true]]), [{ sessionId: "a", busy: true }]);
    assert.deepEqual(done, []);
  });

  test("does not fire on idle -> busy", () => {
    const { done } = diffBusyTransitions(new Map([["a", false]]), [{ sessionId: "a", busy: true }]);
    assert.deepEqual(done, []);
  });

  test("unknown (null) keeps the last value and reports no transition", () => {
    const { done, nextBusy } = diffBusyTransitions(new Map([["a", true]]), [{ sessionId: "a", busy: null }]);
    assert.deepEqual(done, []);
    assert.equal(nextBusy.get("a"), true);
  });

  test("busy -> unknown -> idle still fires done once", () => {
    let busy = new Map([["a", true]]);
    busy = diffBusyTransitions(busy, [{ sessionId: "a", busy: null }]).nextBusy;
    const { done } = diffBusyTransitions(busy, [{ sessionId: "a", sessionName: "A", busy: false }]);
    assert.deepEqual(done, [{ sessionId: "a", sessionName: "A" }]);
  });

  test("unknown with no prior value is not recorded", () => {
    const { done, nextBusy } = diffBusyTransitions(new Map(), [{ sessionId: "a", busy: null }]);
    assert.deepEqual(done, []);
    assert.equal(nextBusy.has("a"), false);
  });

  test("null sessionName defaults to null", () => {
    const { done } = diffBusyTransitions(new Map([["a", true]]), [{ sessionId: "a", busy: false }]);
    assert.equal(done[0].sessionName, null);
  });

  test("handles multiple sessions independently", () => {
    const prev = new Map([["a", true], ["b", true]]);
    const { done } = diffBusyTransitions(prev, [
      { sessionId: "a", sessionName: "A", busy: false },
      { sessionId: "b", sessionName: "B", busy: true },
    ]);
    assert.deepEqual(done, [{ sessionId: "a", sessionName: "A" }]);
  });
});

// buildSpawnCommand / buildOpenSessionCommand now live in the shared
// @wirelessr/pi-webui-components/session-spawn.js and are tested there.

describe("updateUnread", () => {
  test("a finished turn marks its session unread, keeping earlier ones", () => {
    const next = updateUnread(new Set(["a"]), [{ sessionId: "b" }], ["a", "b", "c"]);
    assert.deepEqual([...next].sort(), ["a", "b"]);
  });
  test("drops sessions that are no longer live", () => {
    const next = updateUnread(new Set(["a", "gone"]), [{ sessionId: "dead" }], ["a"]);
    assert.deepEqual([...next], ["a"]);
  });
  test("does not mutate the previous set", () => {
    const prev = new Set(["a"]);
    updateUnread(prev, [{ sessionId: "b" }], ["a", "b"]);
    assert.deepEqual([...prev], ["a"]);
  });
});

describe("lastMessageTimestamp", () => {
  const msg = (ts) => JSON.stringify({ type: "message", timestamp: ts, message: { role: "assistant" } });
  const info = (ts) => JSON.stringify({ type: "session_info", timestamp: ts, name: "x" });

  test("ignores later non-conversation entries (rename/resume must not look like activity)", () => {
    const text = [msg("2026-11-17T02:19:44.017Z"), info("2026-11-19T00:44:31.874Z"), ""].join("\n");
    assert.equal(lastMessageTimestamp(text, true), Date.parse("2026-11-17T02:19:44.017Z"));
  });
  test("takes the last message, skipping blank and corrupt lines", () => {
    const text = [msg("2026-01-01T00:00:00Z"), msg("2026-01-02T00:00:00Z"), "{not json", "", ""].join("\n");
    assert.equal(lastMessageTimestamp(text, true), Date.parse("2026-01-02T00:00:00Z"));
  });
  test("skips an entry whose timestamp does not parse", () => {
    const text = [msg("2026-01-01T00:00:00Z"), msg("garbage")].join("\n");
    assert.equal(lastMessageTimestamp(text, true), Date.parse("2026-01-01T00:00:00Z"));
  });
  test("null when there is no conversation entry", () => {
    assert.equal(lastMessageTimestamp(info("2026-01-01T00:00:00Z"), true), null);
    assert.equal(lastMessageTimestamp("", true), null);
  });
  test("a tail starting mid-file drops its partial first line", () => {
    const partial = `${msg("2026-05-05T00:00:00Z").slice(20)}\n${info("2026-06-01T00:00:00Z")}`;
    assert.equal(lastMessageTimestamp(partial, false), null); // the cut message is not trusted
    assert.equal(lastMessageTimestamp(`${partial}\n${msg("2026-05-06T00:00:00Z")}`, false), Date.parse("2026-05-06T00:00:00Z"));
  });
});

describe("lastUserMessageTimestamp", () => {
  const msg = (role, ts) => JSON.stringify({ type: "message", timestamp: ts, message: { role } });
  const U = "2026-01-01T00:00:00Z";
  const cases = [
    // agent output streaming after the user's send must not count as activity
    { name: "later assistant and toolResult entries are ignored", text: [msg("user", U), msg("assistant", "2026-01-02T00:00:00Z"), msg("toolResult", "2026-01-03T00:00:00Z")], want: U },
    { name: "takes the last user entry", text: [msg("user", "2025-12-01T00:00:00Z"), msg("assistant", "2025-12-02T00:00:00Z"), msg("user", U)], want: U },
    { name: "non-message entries with a user role are ignored", text: [msg("user", U), JSON.stringify({ type: "custom", timestamp: "2026-02-01T00:00:00Z", message: { role: "user" } })], want: U },
    { name: "an entry without message is ignored", text: [msg("user", U), JSON.stringify({ type: "message", timestamp: "2026-02-01T00:00:00Z" })], want: U },
    { name: "null when only agent entries", text: [msg("assistant", U)], want: null },
    { name: "null on empty text", text: [""], want: null },
  ];
  for (const c of cases) {
    test(c.name, () => assert.equal(lastUserMessageTimestamp(c.text.join("\n"), true), c.want && Date.parse(c.want)));
  }
  test("a tail starting mid-file drops its partial first line", () => {
    assert.equal(lastUserMessageTimestamp(`${msg("user", U).slice(10)}\n${msg("assistant", U)}`, false), null);
  });
});

describe("scanSessionActivity", () => {
  // A non-ASCII payload keeps byte offsets and string lengths apart.
  const line = (role, ts) => `${JSON.stringify({ type: "message", timestamp: ts, message: { role, content: "名前" } })}\n`;
  const OLD = "2025-12-01T00:00:00Z";
  const U = "2026-01-01T00:00:00Z";
  const A = "2026-01-02T00:00:00Z";
  const at = (ts) => Date.parse(ts);
  const bytes = (s) => Buffer.byteLength(s);
  // A synthetic file that records which byte ranges were read.
  const file = (text) => {
    const buf = Buffer.from(text);
    const reads = [];
    return { size: buf.length, reads, read: (pos, len) => { reads.push([pos, len]); return buf.subarray(pos, pos + len); } };
  };
  const scan = (prev, text, opts) => {
    const f = file(text);
    return { ...scanSessionActivity(prev, f.size, f.read, opts), reads: f.reads, size: f.size };
  };

  describe("full tail scan (no usable previous scan)", () => {
    const prior = line("user", OLD);
    const cases = [
      { name: "no previous scan", prev: undefined },
      { name: "file shrank", prev: { size: 10_000, scannedTo: 10_000, at: at(OLD) } },
      { name: "same size, rewritten", prev: { size: bytes(prior + line("user", U) + line("assistant", A)), scannedTo: 5, at: at(OLD) } },
      { name: "previous scan had no line boundary", prev: { size: 1, scannedTo: null, at: at(OLD) } },
    ];
    for (const c of cases) {
      test(c.name, () => {
        const text = prior + line("user", U) + line("assistant", A);
        const r = scan(c.prev, text);
        assert.deepEqual([r.at, r.scannedTo, r.reads], [at(U), r.size, [[0, r.size]]]);
      });
    }
    test("widens the tail past a huge agent entry", () => {
      const text = line("user", U) + line("assistant", A) + line("toolResult", A);
      const r = scan(undefined, text, { tailStart: 8 });
      assert.equal(r.at, at(U));
      assert.deepEqual(r.reads.map(([, len]) => len), [8, 32, 128, r.size]);
    });
    test("tail cap without a user entry keeps the previous time", () => {
      const text = line("user", U) + line("assistant", A);
      const r = scan({ size: 1, scannedTo: null, at: at(OLD) }, text, { tailStart: 8, tailMax: 8 });
      assert.deepEqual([r.at, r.scannedTo], [at(OLD), r.size]);
    });
    test("tail cap with no user entry ever seen is null", () => {
      assert.equal(scan(undefined, line("assistant", A), { tailStart: 8, tailMax: 8 }).at, null);
    });
    test("a window inside one line has no boundary to resume from", () => {
      const r = scan(undefined, `${line("user", U)}${"x".repeat(64)}`, { tailStart: 8, tailMax: 8 });
      assert.equal(r.scannedTo, null);
    });
    test("a whole file without a newline resumes from its start", () => {
      const r = scan(undefined, line("user", U).trimEnd());
      assert.deepEqual([r.at, r.scannedTo], [at(U), 0]);
    });
    test("an empty file", () => {
      assert.deepEqual(scanSessionActivity(undefined, 0, () => Buffer.alloc(0)), { at: null, scannedTo: 0 });
    });
  });

  describe("incremental scan of the appended bytes", () => {
    const base = line("user", OLD) + line("assistant", OLD);
    const prev = { size: bytes(base), scannedTo: bytes(base), at: at(OLD) };
    test("reads only from the previous boundary", () => {
      const r = scan(prev, base + line("assistant", A));
      assert.deepEqual(r.reads, [[prev.scannedTo, r.size - prev.scannedTo]]);
    });
    test("a complete first line that is a user entry is not lost", () => {
      const r = scan(prev, base + line("user", U) + line("assistant", A));
      assert.deepEqual([r.at, r.scannedTo], [at(U), r.size]);
    });
    test("no user entry in the appended bytes keeps the previous time", () => {
      const r = scan(prev, base + line("assistant", A) + line("toolResult", A));
      assert.deepEqual([r.at, r.scannedTo], [at(OLD), r.size]);
    });
    test("a trailing partial line is not parsed and is rescanned next time", () => {
      const partial = base + line("assistant", A) + line("user", U).trimEnd();
      const first = scan(prev, partial);
      assert.deepEqual([first.at, first.scannedTo], [at(OLD), bytes(base + line("assistant", A))]);
      const second = scan({ size: first.size, scannedTo: first.scannedTo, at: first.at }, `${partial}\n`);
      assert.deepEqual([second.at, second.scannedTo, second.reads[0][0]], [at(U), second.size, first.scannedTo]);
    });
    test("a previous scan that stopped before a partial line rereads it", () => {
      const r = scan({ size: bytes(base) + 3, scannedTo: bytes(base), at: at(OLD) }, base + line("user", U));
      assert.deepEqual([r.at, r.reads[0][0]], [at(U), bytes(base)]);
    });
  });
});

describe("readWakes", () => {
  // Same literals as test_wake_me.py: NOW and the 24h boundary (expired when older than DAY).
  const NOW = 1764000000000;
  const DAY = 86400000;
  const DIR = "/bridge/wakes";
  const io = (files, alive = () => true) => ({
    dir: DIR,
    readdir: (d) => {
      assert.equal(d, DIR);
      return Object.keys(files);
    },
    readFile: (p) => files[p.slice(DIR.length + 1)],
    isAlive: alive,
    now: () => NOW,
  });
  const rec = (o) => JSON.stringify({ sessionId: "s1", pid: 100, message: "m", notify: "pending", dueAt: NOW, endedAt: null, ...o });

  test("no wakes directory means no wakes", () => {
    const wakes = readWakes({ ...io({}), readdir: () => { throw new Error("ENOENT"); } });
    assert.equal(wakes.size, 0);
  });

  const cases = [
    { name: "a running wait counts as waiting", r: { status: "waiting" }, waiting: 1, ended: 0, lost: false },
    { name: "a waiting record whose pid is dead is lost, not waiting", r: { status: "waiting", pid: 999 }, waiting: 0, ended: 1, lost: true },
    { name: "a waiting record with no pid is lost", r: { status: "waiting", pid: undefined }, waiting: 0, ended: 1, lost: true },
    { name: "a finished wait counts as ended", r: { status: "time-up", notify: "sent", endedAt: NOW - 5 }, waiting: 0, ended: 1, lost: false },
    { name: "a finished record is never lost, whatever its pid", r: { status: "check timed out", pid: 999, endedAt: NOW }, waiting: 0, ended: 1, lost: false },
    { name: "endedAt exactly 24h old is kept", r: { status: "time-up", endedAt: NOW - DAY }, waiting: 0, ended: 1, lost: false },
    { name: "endedAt older than 24h is expired", r: { status: "time-up", endedAt: NOW - DAY - 1, dueAt: NOW }, expired: true },
    { name: "no endedAt falls back to dueAt for expiry", r: { status: "waiting", dueAt: NOW - DAY - 1 }, expired: true },
    { name: "a future dueAt is kept", r: { status: "waiting", dueAt: NOW + DAY * 2 }, waiting: 1, ended: 0, lost: false },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const wakes = readWakes(io({ "a.json": rec(c.r) }, (pid) => pid === 100));
      if (c.expired) return assert.equal(wakes.size, 0);
      const s = wakes.get("s1");
      assert.deepEqual([s.waiting, s.ended, s.wakes[0].lost], [c.waiting, c.ended, c.lost]);
    });
  }

  test("skips bad, partial and non-record files; ignores .log and .tmp", () => {
    const wakes = readWakes(
      io({
        "bad.json": "{not json",
        "null.json": "null",
        "nosession.json": rec({ sessionId: undefined, status: "waiting" }),
        "notime.json": rec({ dueAt: undefined, status: "waiting" }),
        "x.json.log": rec({ status: "waiting" }),
        "x.json.tmp": rec({ status: "waiting" }),
        "ok.json": rec({ status: "waiting" }),
      }),
    );
    assert.deepEqual([...wakes.keys()], ["s1"]);
    assert.equal(wakes.get("s1").wakes.length, 1);
  });

  test("groups by session and counts after the expiry filter", () => {
    const wakes = readWakes(
      io({
        "1.json": rec({ status: "waiting" }),
        "2.json": rec({ status: "waiting", dueAt: NOW - DAY - 1 }),
        "3.json": rec({ status: "check passed", endedAt: NOW }),
        "4.json": rec({ sessionId: "s2", status: "waiting" }),
      }),
    );
    assert.deepEqual([wakes.get("s1").waiting, wakes.get("s1").ended, wakes.get("s1").wakes.length], [1, 1, 2]);
    assert.deepEqual([wakes.get("s2").waiting, wakes.get("s2").ended], [1, 0]);
  });

  test("returns only the whitelisted fields (never tail or wake_text)", () => {
    const wakes = readWakes(io({ "a.json": rec({ status: "time-up", notify: "sent", endedAt: NOW, tail: "SECRET", wake_text: "w", waited_s: 3 }) }));
    assert.deepEqual(wakes.get("s1").wakes, [{ message: "m", status: "time-up", notify: "sent", dueAt: NOW, endedAt: NOW, lost: false }]);
  });

  test("missing optional fields come back as null", () => {
    const wakes = readWakes(io({ "a.json": JSON.stringify({ sessionId: "s1", endedAt: NOW }) }));
    assert.deepEqual(wakes.get("s1").wakes, [{ message: null, status: null, notify: null, dueAt: null, endedAt: NOW, lost: false }]);
  });
});
