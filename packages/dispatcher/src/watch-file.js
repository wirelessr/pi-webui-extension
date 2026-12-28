/**
 * The watch file protocol (impl-plan-watch.md items 2, 3, 4, 9b, 10).
 *
 * `watch/<workerId>.json` = {workerId, frontId, watcherPid, watcherLstart,
 * createdAt, maxAt, sinceTokens:[{token, at, index?, sender?:{pid, lstart},
 * confirmer?:{pid, lstart}, confirmerOutcome?}], reports:[{token, at, text}]}. Every read-modify-write runs inside
 * `withLock(watch/<workerId>.lock)` (the caller's `lock(workerId, fn)`), so a
 * `send` joining and the watcher deciding to exit are serialized: a join
 * either lands before the decision (the watcher sees the token and goes on) or
 * after it (the file is gone and the send starts a new watcher). Writes are
 * atomic (temp + rename), so a read outside the lock sees a whole file.
 *
 * A file is stale when its `watcherPid` is dead or runs with another start
 * time (`lstart`), or, while `watcherPid` is still null (the watcher has not
 * claimed it yet), once it is older than `startGraceMs`. A stale file is taken
 * over with its pending tokens, less those a done record already lists (a
 * watcher that notified but could not take the lock to delete its file).
 *
 * `send` registers its token BEFORE delivering it (with `sender`, the send
 * process, so no watcher judges a token still being delivered) and starts the
 * watcher then, so the preamble can tell the worker whether it is watched;
 * after delivery `settleWatch` records the outcome (index, confirmer) or
 * removes a lost token.
 *
 * `frontId` is the front at send time. A send from another front (the old one
 * was replaced) rewrites it and drops the old front's pending tokens: their
 * notices are never redirected to a front that did not send them.
 */

import * as nodeFs from "node:fs";
import { join } from "node:path";

/** The watch lock is held for a few fs calls and one spawn. */
export const WATCH_LOCK = { holdDeadlineMs: 10000, staleAfterMs: 40000, maxWaitMs: 45000 };

export const watchDir = (home) => join(home, "watch");
export const watchFilePath = (home, id) => join(home, "watch", `${id}.json`);
export const watchLockPath = (home, id) => join(home, "watch", `${id}.lock`);
export const watchDonePath = (home, id) => join(home, "watch", `${id}.done.json`);

/**
 * File access for one dispatcher home (sync, atomic writes).
 * @param {string} home
 * @param {object} [o]
 * @param {object} [o.fs] — readFileSync, writeFileSync, renameSync, rmSync, mkdirSync
 */
export function createWatchStore(home, { fs = nodeFs } = {}) {
  const writeAtomic = (file, obj) => {
    fs.mkdirSync(watchDir(home), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`);
    fs.renameSync(tmp, file);
  };
  return {
    /** The watch file, or null when it is missing or not a watch file. */
    read(id) {
      let data;
      try {
        data = JSON.parse(fs.readFileSync(watchFilePath(home, id), "utf8"));
      } catch {
        return null;
      }
      return data && typeof data === "object" && Array.isArray(data.sinceTokens) ? data : null;
    },
    write: (id, obj) => writeAtomic(watchFilePath(home, id), obj),
    remove: (id) => fs.rmSync(watchFilePath(home, id), { force: true }),
    writeDone: (id, obj) => writeAtomic(watchDonePath(home, id), obj),
    /** The tokens the worker's last done record lists (empty when there is none or it is unreadable). */
    doneTokens(id) {
      try {
        const t = JSON.parse(fs.readFileSync(watchDonePath(home, id), "utf8"))?.tokens;
        return new Set(Array.isArray(t) ? t : []);
      } catch {
        return new Set();
      }
    },
    /** The report tokens the worker's last done record lists (empty when there is none or it is unreadable). */
    doneReports(id) {
      try {
        const t = JSON.parse(fs.readFileSync(watchDonePath(home, id), "utf8"))?.reports;
        return new Set(Array.isArray(t) ? t : []);
      } catch {
        return new Set();
      }
    },
  };
}

/**
 * Whether a recorded process (`pid` + `ps -o lstart=` start time) is still
 * that process. An unreadable start time (ps failed) is no evidence of reuse.
 */
export function sameProcess(pid, lstart, { pidAlive, procStart }) {
  if (!Number.isInteger(pid) || !pidAlive(pid)) return false;
  if (!lstart) return true;
  const now = procStart(pid);
  return now == null || now === lstart;
}

/** @param {object} file @param {object} d — now, pidAlive, procStart, startGraceMs */
export function isStaleWatch(file, d) {
  if (file.watcherPid == null) return d.now() - (file.createdAt ?? 0) >= d.startGraceMs;
  return !sameProcess(file.watcherPid, file.watcherLstart, d);
}

/**
 * Whether the confirmer of `token` may stay silent at its cap (item 9b): a live
 * (or still starting) watcher's file holds that token for the same front, so
 * the watcher owns the follow-through. Otherwise (`--no-watch`, a failed join,
 * a token dropped when a new front took the watcher over) the confirmer
 * notifies as before.
 */
export function watcherOwns(d, workerId, token, frontId) {
  const file = d.store.read(workerId);
  return !!file && !isStaleWatch(file, d) && file.frontId === frontId && file.sinceTokens.some((t) => t.token === token);
}

/** spawnWatcher, once more when it threw or gave no pid. */
function spawnWithRetry(d, workerId) {
  for (let i = 0; i < 2; i++) {
    let pid;
    try {
      pid = d.spawnWatcher(workerId);
    } catch {}
    if (Number.isInteger(pid)) return pid;
  }
  return undefined;
}

/**
 * `send`, before delivering: add the token to the worker's watcher, starting
 * one when there is none (or the file is stale; a takeover keeps the pending
 * tokens a done record does not list). A spawn that fails twice (a throw, or no
 * pid) restores the file as it was (or removes it), so no later send joins a
 * watcher that does not exist.
 * @param {object} d — store, lock(id, fn), now, pidAlive, procStart, startGraceMs, maxMs, spawnWatcher(id)
 * @param {object} a — {workerId, frontId, entry: {token, at, sender?}}
 * @returns {Promise<{state: "started"|"joined"|"failed", pid?: number}>}
 */
export function joinWatch(d, { workerId, frontId, entry }) {
  return d.lock(workerId, async () => {
    const cur = d.store.read(workerId);
    const maxAt = d.now() + d.maxMs;
    if (cur && !isStaleWatch(cur, d)) {
      const sameFront = cur.frontId === frontId;
      const kept = sameFront ? cur.sinceTokens : [];
      const reports = sameFront ? (cur.reports ?? []) : [];
      d.store.write(workerId, { ...cur, frontId, sinceTokens: [...kept, entry], reports, maxAt: Math.max(cur.maxAt ?? 0, maxAt) });
      return Number.isInteger(cur.watcherPid) ? { state: "joined", pid: cur.watcherPid } : { state: "joined" };
    }
    const handled = cur ? d.store.doneTokens(workerId) : new Set();
    const handledReports = cur ? d.store.doneReports(workerId) : new Set();
    const kept = cur && cur.frontId === frontId ? cur.sinceTokens.filter((t) => !handled.has(t.token)) : [];
    const keptReports = cur && cur.frontId === frontId ? (cur.reports ?? []).filter((r) => !handledReports.has(r.token)) : [];
    d.store.write(workerId, { workerId, frontId, watcherPid: null, watcherLstart: null, createdAt: d.now(), maxAt, sinceTokens: [...kept, entry], reports: keptReports });
    const pid = spawnWithRetry(d, workerId);
    if (Number.isInteger(pid)) return { state: "started", pid };
    if (cur) d.store.write(workerId, cur);
    else d.store.remove(workerId);
    return { state: "failed" };
  });
}

/**
 * `report`, while a watcher holds pending tokens for this worker and front:
 * append the report to the watch file so the watcher delivers it after the
 * worker's self-check settles (and can suppress the idle notice when the report
 * is the worker's current final report). Returns true when it was queued,
 * false when there is no live watcher to hand it to (the caller delivers).
 * @param {object} d — store, lock, now, pidAlive, procStart, startGraceMs
 * @param {object} a — {workerId, frontId, report: {token, at, text}}
 * @returns {Promise<boolean>}
 */
export function joinReport(d, { workerId, frontId, report }) {
  return d.lock(workerId, async () => {
    const cur = d.store.read(workerId);
    if (!cur || cur.frontId !== frontId || isStaleWatch(cur, d) || cur.protocol !== 2 || (!cur.sinceTokens.length && !(cur.reports ?? []).length)) return false;
    d.store.write(workerId, { ...cur, reports: [...(cur.reports ?? []), report] });
    return true;
  });
}

/**
 * `send`, after delivering: a lost token leaves the file; a delivered one
 * loses its `sender` mark and gains its absolute `index` (confirmed) or the
 * fields `prepare()` returns (queued: send spawns the confirmer there, inside
 * the lock, and records its pid). Without the file or the token (a new front
 * dropped it) nothing is written and `prepare` does not run.
 * @param {object} d — store, lock
 * @param {object} a — {workerId, token, delivered, index?, prepare?}
 * @returns {Promise<boolean>} written
 */
export function settleWatch(d, { workerId, token, delivered, index, prepare }) {
  return d.lock(workerId, async () => {
    const cur = d.store.read(workerId);
    if (!cur?.sinceTokens.some((t) => t.token === token)) return false;
    const settle = ({ sender, ...t }) => ({ ...t, ...(Number.isInteger(index) ? { index } : {}), ...(prepare ? prepare() : {}) });
    const sinceTokens = delivered === false ? cur.sinceTokens.filter((t) => t.token !== token) : cur.sinceTokens.map((t) => (t.token === token ? settle(t) : t));
    d.store.write(workerId, { ...cur, sinceTokens });
    return true;
  });
}

/**
 * `_watch` startup: claim the file (write own pid and start time, and protocol 2:
 * it handles `reports`) when it exists and its watcherPid is null or already this pid.
 * @returns {Promise<"claimed"|"missing"|"foreign">}
 */
export function claimWatch(d, workerId, pid, lstart) {
  return d.lock(workerId, async () => {
    const cur = d.store.read(workerId);
    if (!cur) return "missing";
    if (cur.watcherPid != null && cur.watcherPid !== pid) return "foreign";
    d.store.write(workerId, { ...cur, watcherPid: pid, watcherLstart: lstart, protocol: 2 });
    return "claimed";
  });
}

/**
 * The watcher's exit decision, under the lock: drop the `handled` tokens; if
 * newer ones remain it goes on, else it writes the done record and deletes
 * the file. A file that is gone or names another watcher was taken over: the
 * caller leaves without touching it. With `frontId`, a file whose front
 * changed meanwhile (a new front sent new work) goes on instead.
 * @param {object} d — store, lock
 * @param {object} a — {workerId, pid, handled: Set<string>, done: () => object, frontId?}
 * @returns {Promise<{state: "continue", file: object}|{state: "exited"}|{state: "superseded"}>}
 */
export function finishBatch(d, { workerId, pid, handled, handledReports = new Set(), done, frontId }) {
  return d.lock(workerId, async () => {
    const cur = d.store.read(workerId);
    if (!cur || cur.watcherPid !== pid) return { state: "superseded" };
    if (frontId !== undefined && cur.frontId !== frontId) return { state: "continue", file: cur };
    const remaining = cur.sinceTokens.filter((t) => !handled.has(t.token));
    const remainingReports = (cur.reports ?? []).filter((r) => !handledReports.has(r.token));
    if (remaining.length || remainingReports.length) {
      const file = { ...cur, sinceTokens: remaining, reports: remainingReports };
      d.store.write(workerId, file);
      return { state: "continue", file };
    }
    d.store.writeDone(workerId, done());
    d.store.remove(workerId);
    return { state: "exited" };
  });
}

/**
 * What a confirmer's end means to the watcher: `confirmed` (the token
 * landed), `notified` (its lost notice was delivered or queued to the
 * recorded front), else `silent`.
 */
export function confirmerOutcome(result) {
  if (result?.delivered === "confirmed") return "confirmed";
  const n = result?.notice?.delivered;
  return n === "confirmed" || n === "queued" ? "notified" : "silent";
}

/**
 * The confirmer writes its outcome into the watch file, only if the file
 * exists and still holds its token.
 * @returns {Promise<boolean>} written
 */
export function recordConfirmerOutcome(d, workerId, token, outcome) {
  return d.lock(workerId, async () => {
    const cur = d.store.read(workerId);
    if (!cur?.sinceTokens.some((t) => t.token === token)) return false;
    d.store.write(workerId, { ...cur, sinceTokens: cur.sinceTokens.map((t) => (t.token === token ? { ...t, confirmerOutcome: outcome } : t)) });
    return true;
  });
}
