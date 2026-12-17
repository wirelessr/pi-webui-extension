/**
 * A fake hub plus per-session fake bridges on one real `node:http` server
 * (ephemeral 127.0.0.1 port). It speaks the routes the dispatcher uses:
 * /api/sessions, /api/new-session, /api/open-session and the session-scoped
 * /s/<id>/api/{status,history,steer,rename-session}. No timers: busy changes
 * only through `busySeq` (consumed one value per status call), `onStatus(s)`
 * (called first on every status call) or `setBusy`. History entries have the
 * bridge's shape (`{role, text?, toolCalls?, toolCallId?, toolName?, isError?}`)
 * and pages follow its `paginateHistory` (`limit`, `offset`, `before`, `start`).
 *
 * pi semantics modelled from Phase 0 P5: a followUp to an idle session is a
 * user entry at once; to a busy session it is queued and lands in history
 * when the session goes idle (before the idle reading). `dropBusy` / `dropIdle`
 * make the bridge answer `{ok:true}` and lose the message (design F2/S6).
 */
import { createServer } from "node:http";

export const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

export function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => resolve(raw));
  });
}

const json = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
};

export async function startFakeHub() {
  const sessions = new Map();
  const calls = [];
  let nextPid = 5000;
  const hub = {
    sessions,
    calls,
    url: "",
    /** Optional clock: every recorded call gets `at: now()`. */
    now: null,
    /** Called for POST /api/new-session: (cwd, pid) => session fields or null (never appears). */
    onNewSession: (cwd) => ({ cwd }),
    /** Called for POST /api/open-session: (id, body) => void (default: the session becomes live). */
    onOpenSession: (id) => {
      const s = sessions.get(id);
      if (s) s.live = true;
    },
    add(id, fields = {}) {
      const s = {
        sessionId: id,
        sessionName: null,
        pid: nextPid++,
        cwd: "/work",
        lastActiveAt: 0,
        live: true,
        busy: false,
        busySeq: [],
        history: [],
        queue: [],
        dropBusy: 0,
        dropIdle: 0,
        hideFor: 0, // list calls before a live session shows up
        statusFail: 0, // status calls answered 502 (a bridge restarting)
        ...fields,
      };
      sessions.set(id, s);
      return s;
    },
    setBusy(id, busy) {
      const s = sessions.get(id);
      if (s.busy && !busy) hub.flush(s);
      s.busy = busy;
    },
    flush(s) {
      for (const text of s.queue.splice(0)) s.history.push({ role: "user", text });
    },
    callsTo: (pattern) => calls.filter((c) => pattern.test(`${c.method} ${c.url}`)),
  };

  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}
    const url = req.url;
    calls.push({ method: req.method, url, body, at: hub.now?.() });
    if (hub.down) return json(res, 500, { error: "down" });

    if (url === "/api/sessions") {
      const list = [];
      for (const s of sessions.values()) {
        if (!s.live) continue;
        if (s.hideFor > 0) {
          s.hideFor--;
          continue;
        }
        list.push({ sessionId: s.sessionId, sessionName: s.sessionName, pid: s.pid, cwd: s.cwd, lastActiveAt: s.lastActiveAt, busy: s.busy });
      }
      return json(res, 200, hub.bareList ? list : { sessions: list });
    }
    if (url === "/api/new-session" && req.method === "POST") {
      const pid = nextPid++;
      const fields = hub.onNewSession(body.cwd, pid);
      if (fields) hub.add(fields.sessionId ?? `new-${pid}`, { pid, ...fields });
      return json(res, 200, { ok: true, pid });
    }
    if (url === "/api/open-session" && req.method === "POST") {
      hub.onOpenSession(body.sessionId, body);
      return json(res, 200, { ok: true, pid: sessions.get(body.sessionId)?.pid ?? 1 });
    }
    const m = url.match(/^\/s\/([^/]+)(\/[^?]*)(\?.*)?$/);
    const s = m && sessions.get(decodeURIComponent(m[1]));
    if (!s?.live) return json(res, 404, { error: "Unknown session" });
    const path = m[2];
    if (path === "/api/status") {
      s.onStatus?.(s);
      if (s.statusFail > 0) {
        s.statusFail--;
        return json(res, 502, { error: "bad gateway" });
      }
      if (s.busySeq.length) hub.setBusy(s.sessionId, s.busySeq.shift());
      return json(res, 200, { status: "ok", busy: s.busy, sessionId: s.sessionId, sessionName: s.sessionName });
    }
    if (path === "/api/history") {
      // The bridge's paginateHistory (extension/helpers.js): limit<=0 is everything,
      // `before` (absolute) ends the page, else `offset` from the tail; start = absolute index.
      const q = new URLSearchParams(m[3] ?? "");
      const limit = Number.parseInt(q.get("limit") || "0", 10);
      const offset = Number.parseInt(q.get("offset") || "0", 10);
      const before = Number.parseInt(q.get("before") || "", 10);
      const total = s.history.length;
      if (limit <= 0) return json(res, 200, { history: s.history, total, start: 0 });
      const end = Number.isInteger(before) ? Math.min(total, Math.max(0, before)) : Math.max(0, total - offset);
      const start = Math.max(0, end - limit);
      return json(res, 200, { history: s.history.slice(start, end), total, start });
    }
    if (path === "/api/steer" && req.method === "POST") {
      if (s.busy) {
        if (s.dropBusy > 0) s.dropBusy--;
        else s.queue.push(body.message);
      } else if (s.dropIdle > 0) s.dropIdle--;
      else s.history.push({ role: "user", text: body.message });
      return json(res, 200, { ok: true });
    }
    if (path === "/api/rename-session" && req.method === "POST") {
      // pi's appendSessionInfo: newlines become spaces, then trim.
      s.sessionName = String(body.name).replace(/[\r\n]+/g, " ").trim();
      return json(res, 200, { ok: true, name: body.name });
    }
    return json(res, 404, { error: "no route" });
  });
  const port = await listen(server);
  hub.url = `http://127.0.0.1:${port}`;
  hub.port = port;
  hub.close = () => new Promise((r) => server.close(r));
  hub.server = server;
  return hub;
}

/** A clock that only advances when `sleep` is awaited (yielding to the event loop). */
export function fakeClock(start = 1_000_000) {
  const c = {
    t: start,
    now: () => c.t,
    sleeps: [],
    sleep: async (ms) => {
      c.sleeps.push(ms);
      c.t += ms;
      await new Promise((r) => setImmediate(r));
    },
  };
  return c;
}

export function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
