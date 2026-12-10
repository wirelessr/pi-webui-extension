/**
 * Pure helpers for the hub — no IO, unit-tested. The server wires real
 * filesystem / http around these.
 */

/**
 * Parse a reverse-proxy path of the form `/s/<sessionId>/<rest>`.
 * @param {string} url — request url (may include query string)
 * @returns {{sessionId: string, rest: string} | null} null if not a /s/ path
 */
export function parseProxyPath(url) {
  const m = url.match(/^\/s\/([^/?#]+)(.*)$/);
  if (!m) return null;
  const sessionId = decodeURIComponent(m[1]);
  let rest = m[2] || "/";
  if (!rest.startsWith("/")) rest = `/${rest}`;
  return { sessionId, rest };
}

/**
 * Pick a session by id from a discovery list.
 * @param {Array<{sessionId: string}>} sessions
 * @param {string} id
 * @returns {object | null}
 */
export function pickSession(sessions, id) {
  return sessions.find((s) => s.sessionId === id) || null;
}

/**
 * Build the browser-facing session list from raw discovery-file contents.
 * Keeps only live sessions (pid alive), dedupes by sessionId keeping the
 * newest (highest startedAt), sorts most-recently-active first (port breaks
 * ties). Activity = time of the session's last user entry (see
 * lastUserMessageTimestamp), falling back to startedAt when it is unknown.
 *
 * @param {Array<object>} discoveries — parsed discovery file objects
 * @param {(pid: number) => boolean} isPidAlive
 * @param {(file: string) => number|null} [fileMtimeMs] — last activity in ms, null if unreadable
 * @returns {Array<{sessionId, sessionName, port, pid, cwd, lastActiveAt}>}
 */
export function buildSessionList(discoveries, isPidAlive, fileMtimeMs = () => null) {
  const byId = new Map();
  for (const d of discoveries) {
    // Liveness = the PI process (piPid) is alive, NOT the recorded `pid`. For a
    // hub-spawned session `pid` is the `sh -c` group leader; for a manually-run
    // `pi -p`/`pi` session `pid` is the user's long-lived interactive shell,
    // which outlives pi and would keep a dead session looking alive (a ghost the
    // hub then fails to proxy). Prefer piPid; fall back to pid for legacy files
    // written before piPid existed.
    const livenessPid = d?.piPid ?? d?.pid;
    if (!d?.sessionId || !livenessPid || !isPidAlive(livenessPid)) continue;
    const existing = byId.get(d.sessionId);
    if (!existing || (d.startedAt ?? 0) > (existing.startedAt ?? 0)) {
      byId.set(d.sessionId, d);
    }
  }
  return Array.from(byId.values())
    .map((d) => ({
      sessionId: d.sessionId,
      sessionName: d.sessionName ?? null,
      port: d.port,
      pid: d.pid,
      cwd: d.cwd ?? null,
      lastActiveAt: (d.sessionFile ? fileMtimeMs(d.sessionFile) : null) ?? d.startedAt ?? 0,
    }))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.port - b.port);
}

// Session spawn/resume command builders + findSessionCwd live in the shared
// @wirelessr/pi-webui-components/session-spawn.js (single source of truth for
// both hub and extension). server.js imports them from there directly.

/**
 * Detect busy→idle transitions between polls (a session "finishing").
 *
 * A null `busy` means the poll couldn't tell (status timed out): the last known
 * value is carried over and no transition is reported, so a briefly unresponsive
 * session neither flips to idle nor loses its busy history.
 *
 * @param {Map<string, boolean>} prevBusy — sessionId → busy at the last poll
 * @param {Array<{sessionId: string, sessionName?: string|null, busy: boolean|null}>} current
 * @returns {{done: Array<{sessionId: string, sessionName: string|null}>, nextBusy: Map<string, boolean>}}
 */
export function diffBusyTransitions(prevBusy, current) {
  const done = [];
  const nextBusy = new Map();
  for (const s of current) {
    if (s.busy == null) {
      if (prevBusy.has(s.sessionId)) nextBusy.set(s.sessionId, prevBusy.get(s.sessionId));
      continue;
    }
    nextBusy.set(s.sessionId, s.busy);
    // Only fire when we have a prior "busy" observation flipping to idle —
    // never on first sight (avoids a spurious notification on hub startup).
    if (prevBusy.get(s.sessionId) === true && s.busy === false) {
      done.push({ sessionId: s.sessionId, sessionName: s.sessionName ?? null });
    }
  }
  return { done, nextBusy };
}

/**
 * Time (ms) of the last conversation entry in a chunk of session JSONL, or
 * null if the chunk has none. The file's mtime is NOT usable for this: pi also
 * appends session_info / model_change / custom entries on resume, rename and
 * reload, which would make an idle session look freshly active.
 *
 * @param {string} text — JSONL text, possibly the tail of a larger file
 * @param {boolean} startsAtFileStart — false when `text` begins mid-file, so
 *   its first (partial) line is dropped
 * @returns {number|null}
 */
export function lastMessageTimestamp(text, startsAtFileStart) {
  return lastEntryTimestamp(text, startsAtFileStart, () => true);
}

/**
 * Like lastMessageTimestamp, but only entries the user sent count. Agent output
 * (assistant, tool results) streams in continuously and must not reorder the
 * sidebar while several sessions run at once.
 *
 * @param {string} text
 * @param {boolean} startsAtFileStart
 * @returns {number|null}
 */
export function lastUserMessageTimestamp(text, startsAtFileStart) {
  return lastEntryTimestamp(text, startsAtFileStart, (entry) => entry.message?.role === "user");
}

function lastEntryTimestamp(text, startsAtFileStart, keep) {
  const lines = text.split("\n");
  if (!startsAtFileStart) lines.shift();
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (entry?.type !== "message" || !keep(entry)) continue;
    const t = Date.parse(entry.timestamp);
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

/**
 * Last user-input time of a session file, reading only what is needed. With a
 * previous scan of the same file that has since grown, only the bytes from its
 * `scannedTo` (always a line boundary) are read; otherwise the tail is widened
 * from `tailStart` until a user entry is found, the whole file is read, or
 * `tailMax` is reached. A trailing line without its newline may still be being
 * written, so `scannedTo` stops before it and the next scan rereads it.
 *
 * @param {{size: number, scannedTo: number|null, at: number|null}|undefined} prev
 *   — result of the previous scan (plus the size it saw), if any
 * @param {number} size — current file size in bytes
 * @param {(position: number, length: number) => Buffer} read — file bytes
 * @param {{tailStart?: number, tailMax?: number}} [opts]
 * @returns {{at: number|null, scannedTo: number|null}} `at` falls back to
 *   `prev.at` when no user entry was read; `scannedTo` is null when the bytes
 *   read hold no line boundary (the next scan is then a full one)
 */
export function scanSessionActivity(prev, size, read, { tailStart = 64 * 1024, tailMax = 16 * 1024 * 1024 } = {}) {
  if (prev?.scannedTo != null && size > prev.size) {
    const buf = read(prev.scannedTo, size - prev.scannedTo);
    const end = buf.lastIndexOf(10) + 1;
    const at = lastUserMessageTimestamp(buf.subarray(0, end).toString("utf-8"), true);
    return { at: at ?? prev.at, scannedTo: prev.scannedTo + end };
  }
  let at = null;
  let buf;
  let n;
  // A conversation entry can be huge (tool output), so widen the tail until
  // a user entry is found or the whole file has been read.
  for (let len = tailStart; ; len *= 4) {
    n = Math.min(len, size);
    buf = read(size - n, n);
    at = lastUserMessageTimestamp(buf.toString("utf-8"), n === size);
    if (at != null || n === size || len >= tailMax) break;
  }
  const nl = buf.lastIndexOf(10);
  const scannedTo = nl >= 0 ? size - n + nl + 1 : n === size ? 0 : null;
  return { at: at ?? prev?.at ?? null, scannedTo };
}

/**
 * Sessions that finished a turn and haven't been looked at yet. A completed
 * turn marks its session unread; dead sessions are dropped. Clearing happens
 * elsewhere (the viewing client reports it), so this only ever adds.
 *
 * @param {Set<string>} unread — current unread session ids
 * @param {Array<{sessionId: string}>} done — from diffBusyTransitions
 * @param {Iterable<string>} liveIds
 * @returns {Set<string>}
 */
export function updateUnread(unread, done, liveIds) {
  const live = new Set(liveIds);
  const next = new Set();
  for (const id of [...unread, ...done.map((d) => d.sessionId)]) {
    if (live.has(id)) next.add(id);
  }
  return next;
}

const WAKE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * wake_me.py records in `dir` (one `*.json` per wait, written only by the
 * worker), grouped by sessionId. A record is expired, and not returned, when
 * `(endedAt ?? dueAt)` is more than 24h before `now()`; the same rule as the
 * worker's prune. `lost` = still `waiting` but the worker pid is not alive.
 * Only whitelisted fields are returned: `tail` (untrusted check output) and
 * `wake_text` never reach the browser. Bad or partial files are skipped.
 *
 * @param {{dir: string, readdir: (dir: string) => string[], readFile: (path: string) => string,
 *   isAlive: (pid: number) => boolean, now: () => number}} io
 * @returns {Map<string, {wakes: Array<object>, waiting: number, ended: number}>}
 */
export function readWakes({ dir, readdir, readFile, isAlive, now }) {
  const bySession = new Map();
  let files;
  try {
    files = readdir(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return bySession; // no wakes/ directory yet
  }
  const t = now();
  for (const f of files) {
    let r;
    try {
      r = JSON.parse(readFile(`${dir}/${f}`));
    } catch {
      continue;
    }
    const ref = r?.endedAt ?? r?.dueAt;
    if (!r?.sessionId || typeof ref !== "number" || t - ref > WAKE_TTL_MS) continue;
    const lost = r.status === "waiting" && !(r.pid > 0 && isAlive(r.pid));
    let entry = bySession.get(r.sessionId);
    if (!entry) {
      entry = { wakes: [], waiting: 0, ended: 0 };
      bySession.set(r.sessionId, entry);
    }
    entry.wakes.push({
      message: r.message ?? null,
      status: r.status ?? null,
      notify: r.notify ?? null,
      dueAt: r.dueAt ?? null,
      endedAt: r.endedAt ?? null,
      lost,
    });
    if (r.status === "waiting" && !lost) entry.waiting++;
    else entry.ended++;
  }
  return bySession;
}
