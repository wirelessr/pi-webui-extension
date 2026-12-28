/**
 * The worker watcher (impl-plan-watch.md): the detached `_watch <workerId>`
 * process that notices when a dispatched worker has finished and wakes the
 * front, without the worker doing anything.
 *
 * Each poll (`pollMs`) it re-reads its watch file (joined tokens, confirmer
 * outcomes, cap, front), the hub list (front present, worker name) and the
 * worker's /api/status. A failed hub list read decides nothing that poll (it
 * neither counts toward the front being gone nor lets the worker be judged).
 * A token without an established absolute history index (queued) is looked
 * for in the tail window each poll. The history is read in full scope only
 * once the worker has been idle for `settleMs`, and then once per idle spell:
 * the result is cached until something changes (a busy or failed status
 * reading, a token, index or confirmer outcome), so the rest of the settle,
 * the error settle and a report wait read nothing. A backwards scan for a
 * token that keeps missing is backed off (doubling from `pollMs` to
 * SCAN_BACKOFF_MAX_MS) and process probes are cached for LIVENESS_CACHE_MS.
 *
 * Completion: the latest pending token is a `user` entry at its index (checked
 * on every read; when the entry moved, a backwards scan re-establishes it),
 * the worker was seen busy since it joined or an assistant entry follows it,
 * and `busy === false` has held for `settleMs` (for `errorSettleMs` when the
 * transcript ends interrupted or has no assistant text after the token: the
 * notice then says so). A status read failure resets the settle timer.
 *
 * Never reached: a token absent from history (full backwards scan) without a
 * live confirmer or a `notified` outcome, after the worker was seen busy then
 * idle (a queued token, or one whose send died before settling it, counts as
 * seen busy), gets a `[dispatcher watch]`
 * notice; the tokens that did run get their idle notice first.
 *
 * No judgement while a token's sender (the `send` still delivering it) or
 * its confirmer is alive. A confirmer outcome
 * `notified` drops its token silently; `confirmed` is handled normally;
 * `silent` or none falls to the never-reached rule.
 *
 * A report the worker deferred (`report` while the watcher holds pending tokens,
 * stored in the watch file's `reports`): delivered at the same point as the idle
 * notice, after the self-check settles; a report in the turn a rewrite nudge
 * replaced is dropped (the idle notice carries the rewrite), otherwise it is
 * delivered and suppresses the idle notice when no later tool work or user entry
 * follows it. A report-only batch reads its scope from the last real user entry.
 *
 * Other ends: worker confirmed dead (liveness rule after repeated status
 * failures while it is absent from the hub list) -> `[dispatcher ended]`;
 * `maxAt` -> `[dispatcher watch-timeout]` (checked before the hub list read,
 * so a failing hub cannot keep it past its cap); the fixed front absent from
 * successful list reads for `frontGoneMs` -> silent exit. Every exit decision
 * runs in finishBatch under the watch lock, and writes the done record first;
 * when the lock cannot be had until `endRetryMs`, the done record is written
 * without it (a later takeover drops the tokens it lists, so nothing is
 * notified twice).
 */

import { DELIVER_DEADLINE_MS } from "./deliver.js";
import { addLabelsToName, labelsInName } from "./labels.js";
import {
  carriesToken,
  clipReply,
  endedNotice,
  harvestPrLabels,
  idleNotice,
  isAssistant,
  isAssistantText,
  isReportFrom,
  isSelfCheckEntry,
  isTranscriptInterrupted,
  joinReplies,
  neverReachedNotice,
  reportIndex,
  SINCE_RE,
  selfCheckIndex,
  selfCheckReplies,
  selfCheckState,
  timeoutNotice,
  volunteeredReport,
  wentOnAfter,
} from "./transcript.js";
import { finishBatch, sameProcess } from "./watch-file.js";

export const WATCH_POLL_MS = 2000;
export const WATCH_SETTLE_MS = 5000;
export const WATCH_ERROR_SETTLE_MS = 60000;
export const WATCH_MAX_MS = 21600000;
export const WATCH_START_GRACE_MS = 10000;
export const WATCH_HISTORY_MAX = 4000;
export const WATCH_REPLY_MAX_CHARS = 3000;
/** Tail window read each poll to find a queued token; forward/backward page size. */
export const TAIL_WINDOW = 200;
export const HISTORY_PAGE = 500;
/** Consecutive failed status reads before the liveness rule is asked. */
export const STATUS_FAILURES = 2;
/** A process probe (`kill 0` + `ps`) result is reused this long. */
export const LIVENESS_CACHE_MS = 5000;
/** Ceiling of the backoff between backwards scans for a token that keeps missing. */
export const SCAN_BACKOFF_MAX_MS = 30000;
/**
 * The worker's self-consistency-guard (SCG) check runs after its turn is idle. The
 * watcher gives a checking banner the start window to land (Round 1 takes p50
 * 4.7 s, p99 28 s on the live log) and waits for the check to conclude up to the
 * cap. A worker without SCG pays the start window, never the cap.
 */
export const WATCH_SCG_START_MS = 15000;
export const WATCH_SCG_WAIT_MS = 240000;
/** How often the history is re-read while the watcher waits for the guard. */
export const WATCH_SCG_POLL_MS = 5000;
/** How long an exit decision retries a watch lock it cannot get (two full lock waits). */
export const END_RETRY_MS = 90000;

const pageStart = (r) => (Number.isInteger(r?.start) ? r.start : (r?.total ?? 0) - (r?.history?.length ?? 0));

/**
 * Absolute index of the `user` entry carrying `token` (that `match` accepts),
 * paging backwards from the tail with `before` until found, the history
 * start, or `max` entries.
 * @returns {Promise<number|null>} null = not in the scanned history
 */
export async function scanBack(client, id, token, max, match = carriesToken) {
  let before;
  let scanned = 0;
  for (;;) {
    const r = await client.history(id, before === undefined ? { limit: HISTORY_PAGE } : { limit: HISTORY_PAGE, before });
    const h = r?.history ?? [];
    const start = pageStart(r);
    for (let i = h.length - 1; i >= 0; i--) if (match(h[i], token)) return start + i;
    scanned += h.length;
    if (start <= 0 || !h.length || scanned >= max) return null;
    before = start;
  }
}

/**
 * Entries from absolute `index` to the real end. The first page ends at
 * `index + max` so its `start <= index` however the history grew (never the
 * moving tail window); more entries are read forward page by page.
 * @returns {Promise<{start: number, entries: object[]}>}
 */
export async function readFrom(client, id, index, max) {
  const first = await client.history(id, { limit: max, before: index + max });
  const start = pageStart(first);
  const entries = [...(first?.history ?? [])];
  let total = first?.total ?? entries.length;
  while (start + entries.length < total) {
    const end = start + entries.length;
    const r = await client.history(id, { limit: HISTORY_PAGE, before: end + HISTORY_PAGE });
    // The last page starts at `total - limit`, before `end`: keep only what follows `end`. A page
    // starting after it (the path changed) ends the read; the index check catches the change.
    const at = pageStart(r);
    const more = at <= end ? (r?.history ?? []).slice(end - at) : [];
    if (!more.length) break;
    entries.push(...more);
    total = r.total;
  }
  return { start, entries };
}

async function readBusy(client, id) {
  try {
    return !!(await client.status(id))?.busy;
  } catch {
    return null;
  }
}

/**
 * @param {object} o
 * @param {string} o.workerId
 * @param {number} o.pid — this watcher's pid (it owns the file)
 * @param {object} o.client — hub client
 * @param {() => number} o.now
 * @param {(ms: number) => Promise<void>} o.sleep
 * @param {object} o.wf — watch-file deps (store, lock)
 * @param {(pid: number) => boolean} o.pidAlive
 * @param {(pid: number) => string|null} o.procStart
 * @param {(pid: number) => string|null} o.procArgs
 * @param {(id: string) => Promise<boolean>} o.isDead — the liveness rule
 * @param {(frontId: string, text: string, token: string) => Promise<{delivered: any}>} o.notify
 * @param {() => string} o.newToken
 * @param {string} [o.replyCmd] — the `reply` command (path and env prefix) a truncated idle notice names
 * @param {object} [o.cfg] — pollMs, settleMs, errorSettleMs, historyMax, replyMaxChars, frontGoneMs, livenessCacheMs, endRetryMs
 * @returns {Promise<{reason: string, tokens?: string[], notices?: string[]}>}
 */
export async function runWatcher(o) {
  const { workerId, client, now } = o;
  const cfg = {
    pollMs: WATCH_POLL_MS,
    settleMs: WATCH_SETTLE_MS,
    errorSettleMs: WATCH_ERROR_SETTLE_MS,
    historyMax: WATCH_HISTORY_MAX,
    replyMaxChars: WATCH_REPLY_MAX_CHARS,
    frontGoneMs: DELIVER_DEADLINE_MS,
    livenessCacheMs: LIVENESS_CACHE_MS,
    endRetryMs: END_RETRY_MS,
    scgStartMs: WATCH_SCG_START_MS,
    scgWaitMs: WATCH_SCG_WAIT_MS,
    scgPollMs: WATCH_SCG_POLL_MS,
    ...o.cfg,
  };
  const procs = { pidAlive: o.pidAlive, procStart: o.procStart };
  const mem = new Map(); // token -> {index: number|null, busySeen: boolean, fileIndex: boolean}
  const scans = new Map(); // token -> {wait, nextAt}: backoff of a token that keeps missing
  const probes = new Map(); // probe key -> {at, alive}
  const handledAll = [];
  const handledReports = new Set();
  const notices = [];
  let name = null; // null = never seen in a list read (unknown, never renamed)
  let idleSince = null;
  let failures = 0;
  let frontGoneMs = 0;
  let absentStreak = false; // the last successful list read lacked the front
  let lastListAt = null;
  let lastReply = "";
  let facts = null; // {sig, f}: the history read of the current idle spell
  let silentConfirmed = -1; // absolute index of the `[self-check]` entry already confirmed on a fresh read

  const done = (reason) => () => ({ endedAt: now(), reason, tokens: [...handledAll], notices: [...notices], ...(handledReports.size ? { reports: [...handledReports] } : {}) });
  /** The exit decision under the lock, retried while the lock cannot be had; then the done record is written without it. */
  async function finish(reason, handled, frontId) {
    const since = now();
    for (;;) {
      try {
        return await finishBatch(o.wf, { workerId, pid: o.pid, handled, handledReports, done: done(reason), frontId });
      } catch {
        if (now() - since >= cfg.endRetryMs) {
          try {
            o.wf.store.writeDone(workerId, done(reason)());
          } catch {}
          return { state: "exited" };
        }
        await o.sleep(cfg.pollMs);
      }
    }
  }
  /** End a batch; null = go on (newer tokens remain or the front changed). */
  const end = async (reason, tokens, frontId) => {
    const handled = new Set(tokens);
    for (const t of tokens) if (!handledAll.includes(t)) handledAll.push(t);
    const r = await finish(reason, handled, frontId);
    if (r.state === "superseded") return { reason: "superseded" };
    if (r.state === "exited") return { reason, tokens: handledAll, notices };
    idleSince = null;
    frontGoneMs = 0;
    absentStreak = false;
    facts = null;
    silentConfirmed = -1;
    return null;
  };
  /** Deliver one notice (`build(watchToken)`); the done record lists those delivered or queued. */
  const send = async (frontId, build) => {
    const token = o.newToken();
    let r = null;
    try {
      r = await o.notify(frontId, build(token), token);
    } catch {}
    if (r && r.delivered !== false) notices.push(token);
  };
  /** Deliver one deferred report under its own token; a lost report is not announced (same as a lost notice). */
  const sendReport = async (frontId, report) => {
    let r = null;
    try {
      r = await o.notify(frontId, report.text, report.token);
    } catch {}
    handledReports.add(report.token);
    const confirmed = !!r && r.delivered === "confirmed";
    if (r && r.delivered !== false) notices.push(report.token);
    return confirmed;
  };
  const probe = (key, fn) => {
    const hit = probes.get(key);
    if (hit && now() - hit.at < cfg.livenessCacheMs) return hit.alive;
    const alive = fn();
    probes.set(key, { at: now(), alive });
    return alive;
  };
  const procAlive = (p) => !!p && probe(`p ${p.pid} ${p.lstart}`, () => sameProcess(p.pid, p.lstart, procs));
  const heldBack = (t) => procAlive(t.sender) || (!t.confirmerOutcome && procAlive(t.confirmer));
  const reportConfirmerAlive = (rep) =>
    Number.isInteger(rep.confirmerPid) &&
    probe(`r ${rep.confirmerPid} ${rep.token}`, () => o.pidAlive(rep.confirmerPid) && String(o.procArgs(rep.confirmerPid) ?? "").includes(`_confirm ${rep.token}`));

  /** scanBack, backed off while the token keeps missing; undefined = not scanned now. */
  async function scanToken(token) {
    const s = scans.get(token);
    if (s && now() < s.nextAt) return undefined;
    const i = await scanBack(client, workerId, token, cfg.historyMax);
    if (i === null) {
      const wait = s ? Math.min(s.wait * 2, SCAN_BACKOFF_MAX_MS) : cfg.pollMs;
      scans.set(token, { wait, nextAt: now() + wait });
    } else scans.delete(token);
    return i;
  }

  /**
   * Whether a volunteered report already told this front (item 6); "wait" while its confirmer runs.
   * Only the report's own delivery found in the front's history counts (read once per idle spell),
   * timestamped after the latest token was sent and reached the worker: a JSON line the worker
   * merely printed never suppresses, nor does an echo of the token of an earlier real report.
   */
  async function reportSuppresses(f, frontId) {
    const rep = f.rep;
    if (rep.frontId !== frontId || typeof rep.token !== "string") return false;
    if (rep.delivered !== "confirmed" && rep.delivered !== "queued") return false;
    if (rep.delivered === "queued" && reportConfirmerAlive(rep)) return "wait";
    const match = (e, tk) => isReportFrom(e, workerId, tk) && Date.parse(e.timestamp) > f.reportAfter;
    f.inFront ??= (await scanBack(client, frontId, rep.token, cfg.historyMax, match)) !== null;
    return f.inFront;
  }

  const sig = (pending, reports, frontId) => JSON.stringify([frontId, pending.map((t) => [t.token, mem.get(t.token).index, t.confirmerOutcome ?? null]), reports.map((r) => r.token)]);

  /** What the worker's history says about the pending tokens; null = cannot tell yet (retry next poll). */
  async function readFacts(pending, reports) {
    const idx = (t) => mem.get(t.token).index;
    for (const t of pending) {
      if (idx(t) !== null) continue;
      const i = await scanToken(t.token);
      if (i === undefined) return null; // backed off: a missing token is judged on a fresh full scan only
      mem.get(t.token).index = i;
    }
    const ran = pending.filter((t) => idx(t) !== null);
    const missing = pending.filter((t) => idx(t) === null);
    if (!ran.length) {
      if (!reports.length) return { ran, missing, scope: [] };
      // A report-only batch: scope from the last real user entry (the turn the report came from).
      const tail = await client.history(workerId, { limit: TAIL_WINDOW });
      const tailStart = pageStart(tail);
      let anchor = -1;
      (tail?.history ?? []).forEach((e, i) => {
        if (e?.role === "user" && !isSelfCheckEntry(e)) anchor = tailStart + i;
      });
      const from = anchor >= 0 ? anchor : tailStart;
      const { start, entries } = await readFrom(client, workerId, from, cfg.historyMax);
      const scope = entries.slice(from - start + 1);
      return {
        ran,
        missing,
        lastRan: null,
        scopeStart: from + 1,
        scope,
        assistantAfter: scope.some(isAssistant),
        interrupted: isTranscriptInterrupted(entries) || !scope.some(isAssistantText),
        rep: null,
        reportAfter: 0,
      };
    }
    const earliest = Math.min(...ran.map(idx));
    const { start, entries } = await readFrom(client, workerId, earliest, cfg.historyMax);
    let moved = false;
    for (const t of ran) {
      if (carriesToken(entries[idx(t) - start], t.token)) continue;
      // Tree navigation or a branch change moved it: re-establish, judge next poll.
      mem.get(t.token).index = (await scanToken(t.token)) ?? null;
      moved = true;
    }
    if (moved) return null;
    // The latest token that ran; a missing latest one must have been seen busy then idle.
    const lastRan = ran.reduce((a, t) => (idx(t) > idx(a) ? t : a));
    const after = entries.slice(idx(lastRan) - start + 1);
    // A report of this batch reached the front after the latest token was sent and after the worker got it.
    const reportAfter = Math.max(lastRan.at ?? 0, Date.parse(entries[idx(lastRan) - start].timestamp) || 0);
    return {
      ran,
      missing,
      lastRan,
      scopeStart: earliest + 1,
      scope: entries.slice(earliest - start + 1),
      assistantAfter: after.some(isAssistant),
      interrupted: isTranscriptInterrupted(entries) || !after.some(isAssistantText),
      rep: volunteeredReport(after),
      reportAfter,
    };
  }

  /** Judge the pending tokens and reports once the worker is settled idle; null = not yet. */
  async function evaluate(pending, reports, frontId) {
    if (pending.some(heldBack)) return null;
    const s = sig(pending, reports, frontId);
    if (facts?.sig !== s) {
      const f = await readFacts(pending, reports);
      if (!f) return null;
      facts = { sig: s, f, readAt: now() };
    }
    const f = facts.f;
    const seen = (t) => mem.get(t.token).busySeen;
    const latest = pending.at(-1);
    if (!f.ran.length && !reports.length) return seen(latest) ? { ran: [], missing: f.missing, scope: [], reports: [] } : null;
    if (pending.length) {
      if (mem.get(latest.token).index === null && !seen(latest)) return null;
      if (f.ran.length && !seen(f.lastRan) && !f.assistantAfter) return null;
    }
    if (now() - idleSince < (f.interrupted ? cfg.errorSettleMs : cfg.settleMs)) return null;
    // The self-consistency-guard checks the idle reply and may inject a `[self-check]`
    // turn with the correction: do not relay before it settles (facts re-read each poll).
    const scg = selfCheckState(f.scope);
    const scgPaused = () => {
      if (now() - facts.readAt >= cfg.scgPollMs) facts = null; // re-read what the guard appended
      return null;
    };
    // "awaiting-nudge" with no `[self-check]` entry yet: the nudge was sent, its turn has not
    // started. With the entry present and no reply, the turn may be starting (the busy reading
    // came first) or may have ended without text: confirm on the next poll, then there is
    // nothing to wait for (selfCheckReplies falls back to the reply).
    // "silent": the last `[self-check]` entry is in the current turn (no later user entry) and has no reply yet.
    const scgAt = selfCheckIndex(f.scope);
    const silent = scg === "awaiting-nudge" && scgAt >= 0 && !f.scope.slice(scgAt + 1).some((e) => e?.role === "user" && !isSelfCheckEntry(e));
    const silentAbs = f.scopeStart + scgAt; // absolute, so a later batch's index cannot collide
    if (!silent) silentConfirmed = -1;
    if (silent && silentConfirmed !== silentAbs) {
      silentConfirmed = silentAbs;
      facts = null; // confirm on a fresh read: the nudge turn may be starting
      return null;
    }
    if (scg === "checking" || (scg === "awaiting-nudge" && !silent)) {
      if (now() - idleSince < cfg.scgWaitMs) return scgPaused();
    } else if (scg === "none" && now() - idleSince < cfg.settleMs + cfg.scgStartMs) {
      return scgPaused();
    }
    // Judge on a fresh read: the cached facts may predate the banner that ends the window.
    if (scg === "none" && cfg.scgStartMs > 0 && now() - facts.readAt >= cfg.pollMs) {
      facts = null;
      return null;
    }
    // A report volunteered before a nudge is already excluded by volunteeredReport
    // (a later user entry, the `[self-check]` nudge, means the worker went on).
    const suppress = f.rep ? await reportSuppresses(f, frontId) : false;
    if (suppress === "wait") return null;
    return { ran: f.ran, missing: f.missing, scope: f.scope, scopeStart: f.scopeStart, interrupted: f.interrupted, suppress, reports };
  }

  for (;;) {
    const file = o.wf.store.read(workerId);
    if (!file || file.watcherPid !== o.pid) return { reason: "superseded" };
    const frontId = file.frontId;
    for (const t of file.sinceTokens) {
      if (!mem.has(t.token)) mem.set(t.token, { index: null, busySeen: false, fileIndex: false });
      const m = mem.get(t.token);
      // send records the index after delivery; taken once (a moved entry is re-established by a scan, never reset to it).
      if (!m.fileIndex && Number.isInteger(t.index)) {
        m.fileIndex = true;
        m.index ??= t.index;
      }
      // A queued token: the worker was busy when it was posted. A token whose send died before settling it (killed
      // before or after its POST: no index, no confirmer) counts the same, so once the worker settles idle without
      // it a full scan judges it never reached instead of it blocking every notice until the cap.
      if (t.confirmer || (t.sender && !procAlive(t.sender))) m.busySeen = true;
    }
    const all = file.sinceTokens.map((t) => t.token);
    const pending = file.sinceTokens.filter((t) => t.confirmerOutcome !== "notified");
    const reports = (file.reports ?? []).filter((r) => !handledReports.has(r.token));
    if (!pending.length && !reports.length) {
      const r = await end("no-pending", all);
      if (r) return r;
      continue;
    }
    // Before the list read, so a hub that keeps failing cannot keep the watcher past its cap: one try at the
    // notice, then it ends whether or not that was delivered.
    if (now() >= file.maxAt) {
      const since = Math.min(...pending.map((t) => t.at ?? now()), ...reports.map((r) => r.at ?? now()));
      const hours = Number(((now() - since) / 3600000).toFixed(1));
      for (const rep of reports) await sendReport(frontId, rep);
      await send(frontId, (watchToken) => timeoutNotice({ workerId, name, hours, watchToken }));
      const r = await end("cap", all);
      if (r) return r;
      continue;
    }

    let list = null;
    try {
      list = await client.listSessions();
    } catch {}
    const prevListAt = lastListAt;
    lastListAt = now();
    if (!list) {
      // A failed list read says nothing about the front or the worker: it neither counts toward front-gone nor judges.
      idleSince = null;
      facts = null;
      await o.sleep(cfg.pollMs);
      continue;
    }
    const worker = list.find((s) => s.sessionId === workerId);
    if (worker) name = worker.sessionName ?? "";
    if (list.some((s) => s.sessionId === frontId)) {
      frontGoneMs = 0;
      absentStreak = false;
    } else {
      // Its fixed front is absent: no notice goes anywhere; give up silently after frontGoneMs counted by
      // successful reads saying so (each counts the time since the read before it, never a failed read's).
      if (absentStreak) frontGoneMs += now() - prevListAt;
      absentStreak = true;
      // The worker is not looked at meanwhile: its settle (and history read) starts afresh when the front is back.
      idleSince = null;
      facts = null;
      failures = 0;
      if (frontGoneMs >= cfg.frontGoneMs) {
        for (const rep of reports) handledReports.add(rep.token);
        const r = await end("front-gone", all, frontId);
        if (r) return r;
        continue;
      }
      await o.sleep(cfg.pollMs);
      continue;
    }

    const busy = await readBusy(client, workerId);
    if (busy === null) {
      idleSince = null;
      facts = null;
      failures++;
      if (failures >= STATUS_FAILURES && !worker && (await o.isDead(workerId))) {
        for (const rep of reports) await sendReport(frontId, rep);
        await send(frontId, (watchToken) => endedNotice({ workerId, name, reply: lastReply, watchToken }));
        const r = await end("ended", all);
        if (r) return r;
        continue;
      }
    } else {
      failures = 0;
      if (busy) {
        idleSince = null;
        facts = null;
        silentConfirmed = -1;
        for (const t of pending) mem.get(t.token).busySeen = true;
      } else idleSince ??= now();
      if (pending.some((t) => mem.get(t.token).index === null)) {
        try {
          const r = await client.history(workerId, { limit: TAIL_WINDOW });
          const start = pageStart(r);
          (r?.history ?? []).forEach((e, i) => {
            for (const t of pending) if (mem.get(t.token).index === null && carriesToken(e, t.token)) mem.get(t.token).index = start + i;
          });
        } catch {}
      }
      if (!busy && now() - idleSince >= cfg.settleMs) {
        let d = null;
        try {
          d = await evaluate(pending, reports, frontId);
        } catch {}
        if (d) {
          const r = await act(d, frontId, all);
          if (r) return r;
          continue;
        }
      }
    }
    await o.sleep(cfg.pollMs);
  }

  /** Send the notices for a judged batch, harvest labels, end the batch. */
  async function act(d, frontId, all) {
    let newLabels = [];
    let reportSuppressed = false;
    const scgAt = selfCheckIndex(d.scope);
    const { replies, kind } = selfCheckReplies(d.scope);
    if (d.reports.length) {
      // The guard's rewrite replaces only the turn before its nudge (selfCheckReplies): a
      // report in that turn is superseded; one in an earlier turn, or before a wait/steered
      // nudge (the reply is kept), is still delivered. A report-only batch has no idle
      // notice to fall back on, so its reports are never dropped.
      let judgedFrom = -1;
      if (d.ran.length && scgAt >= 0 && kind === "replaced") {
        judgedFrom = 0;
        for (let i = 0; i < scgAt; i++) if (d.scope[i]?.role === "user") judgedFrom = i;
      }
      for (const rep of d.reports) {
        const at = reportIndex(d.scope, rep.token);
        // A needs-you question is never dropped: the front must still know the worker waits for the user.
        if (judgedFrom >= 0 && at >= judgedFrom && at < scgAt && !rep.text.startsWith("[dispatcher needs-you]")) {
          handledReports.add(rep.token);
          continue;
        }
        const confirmed = await sendReport(frontId, rep);
        if (confirmed && at >= 0 && !wentOnAfter(d.scope, at)) reportSuppressed = true;
      }
    }
    if (d.ran.length) {
      const full = joinReplies(replies);
      lastReply = clipReply(full, cfg.replyMaxChars);
      const have = labelsInName(name);
      const found = harvestPrLabels(d.scope).filter((l) => !have.has(l));
      // An unknown name (never listed) is not renamed: the labels would replace it.
      const next = found.length ? addLabelsToName(name, found) : null;
      if (next !== null) {
        try {
          await client.renameSession(workerId, next);
          name = next;
          newLabels = found;
        } catch {}
      }
      // Over the cap: head and tail, and the command that reads the whole reply again from the worker's history
      // (`reply-cmd.js` replays this scope): from the earliest token that ran, at the index this watcher read it.
      const first = d.ran.reduce((a, t) => (mem.get(t.token).index < mem.get(a.token).index ? t : a));
      const cut = full.length > cfg.replyMaxChars && o.replyCmd && SINCE_RE.test(first.token);
      const reply = cut ? clipReply(full, cfg.replyMaxChars, true) : lastReply;
      const scgArg = scgAt >= 0 && kind !== "none" ? ` --after ${d.scopeStart + scgAt}` : "";
      const replyCmd = cut ? `${o.replyCmd} --session ${workerId} --since ${first.token} --index ${mem.get(first.token).index} --turns ${replies.length}${scgArg}` : null;
      if (!d.suppress && !reportSuppressed) await send(frontId, (watchToken) => idleNotice({ workerId, name, interrupted: d.interrupted, reply, replyCmd, newLabels, selfCheck: kind, watchToken }));
    }
    if (d.missing.length) await send(frontId, (watchToken) => neverReachedNotice({ workerId, tokens: d.missing.map((t) => t.token), watchToken }));
    return end(d.missing.length ? "never-reached" : d.suppress || reportSuppressed ? "deduped-report" : "notified", all);
  }
}
