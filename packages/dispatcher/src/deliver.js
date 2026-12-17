/**
 * deliver(): followUp delivery with a unique token, confirmed only by the
 * token appearing as a `user` entry in the target's /api/history (design S6,
 * Deviation 9). The bridge answers `{ok:true}` from both its busy and idle
 * branches and pi may drop the message afterwards (compaction, a run that is
 * settling), so the POST result proves nothing.
 *
 * Busy is read from `/s/<id>/api/status` (the hub list lags). A queued
 * followUp is absent from history until its turn runs; Phase 0 P5 measured it
 * appearing while the target is still busy, so by busy-to-idle it is there.
 *
 * Resend (same token) when a history read shows the token absent (a failed
 * read decides nothing: the token may be there) and
 *   (a) the target was seen busy and is now idle, or
 *   (b) the target was idle at the POST and stayed not-busy for IDLE_RESEND_MS;
 * at most `maxAttempts` POSTs.
 *
 * Inline outcomes: `confirmed`; `queued` when the deadline (or, for a target
 * busy at POST time, `busyCapMs`) passes while the target is still busy: the
 * caller hands the loop to the detached confirmer (`state` carries it);
 * `lost` (`delivered:false`) when attempts are exhausted or the deadline
 * passes with the target idle (`timeout`) or unreachable (`unreachable`).
 *
 * Confirmer mode does not stop at the deadline while the target is busy (a
 * manual /compact can outlast it). It ends on the token, on attempts
 * exhausted, when the target is confirmed dead (liveness rule; a target merely
 * missing from the hub list is transitioning and watched further), or at
 * `maxMs` (CONFIRMER_MAX_MS).
 *
 * History is read as the last HISTORY_WINDOW entries, polled every pollMs, so
 * the token is seen long before that many entries follow it.
 */

export const DELIVER_DEADLINE_MS = 90000;
export const BUSY_DEADLINE_MS = 10000;
export const IDLE_RESEND_MS = 15000;
export const CONFIRMER_MAX_MS = 1800000;
export const DELIVER_POLL_MS = 1000;
export const HISTORY_WINDOW = 200;
export const MAX_ATTEMPTS = 3;

export const tokenTag = (token) => `[dispatch-token ${token}]`;

/** The text with the token appended (once). */
export function withToken(text, token) {
  return text.includes(token) ? text : `${text}\n\n${tokenTag(token)}`;
}

/** Whether a `user` history entry carries the token. */
export function historyHasToken(history, token) {
  return (history ?? []).some((e) => e?.role === "user" && typeof e.text === "string" && e.text.includes(token));
}

/**
 * Absolute index of the `user` entry carrying the token in a history page
 * (`start + i`; a page without `start` is a tail window), or -1.
 * @param {{history?: object[], start?: number, total?: number}} page
 */
export function tokenIndex(page, token) {
  const h = page?.history ?? [];
  const i = h.findIndex((e) => e?.role === "user" && typeof e.text === "string" && e.text.includes(token));
  if (i < 0) return -1;
  const start = Number.isInteger(page.start) ? page.start : (page.total ?? h.length) - h.length;
  return start + i;
}

async function readBusy(client, id) {
  try {
    return !!(await client.status(id))?.busy;
  } catch {
    return null;
  }
}

/** {seen, index}: seen null when the read failed; index = the token entry's absolute index. */
async function readSeen(client, id, token, limit) {
  try {
    const i = tokenIndex(await client.history(id, { limit }), token);
    return { seen: i >= 0, index: i >= 0 ? i : null };
  } catch {
    return { seen: null, index: null };
  }
}

async function post(client, state) {
  try {
    await client.steer(state.sessionId, state.message, "followUp");
  } catch {
    return false;
  }
  state.attempts++;
  return true;
}

const outcome = (state, delivered, extra = {}) => ({
  delivered,
  confirmed: delivered === "confirmed",
  attempts: state.attempts,
  token: state.token,
  ...extra,
});

/**
 * The confirm/resend loop shared by deliver() and the confirmer.
 * @param {object} state — {sessionId, token, message, attempts, firstPostAt, seenBusy, idleSince, busyAtPost}
 * @param {object} o
 */
export async function watch(state, o) {
  const {
    client,
    now,
    sleep,
    mode = "inline",
    pollMs = DELIVER_POLL_MS,
    idleResendMs = IDLE_RESEND_MS,
    maxAttempts = MAX_ATTEMPTS,
    historyWindow = HISTORY_WINDOW,
    deadlineMs = DELIVER_DEADLINE_MS,
    busyCapMs = null,
    maxMs = CONFIRMER_MAX_MS,
    startedAt = now(),
    isGone = async () => false,
  } = o;
  for (;;) {
    // Status before history: an idle reading followed by a history without the
    // token means the turn ended without it (it appears while still busy).
    const busy = await readBusy(client, state.sessionId);
    const { seen, index } = await readSeen(client, state.sessionId, state.token, historyWindow);
    if (seen) return outcome(state, "confirmed", { index });
    const t = now();
    if (busy === true) {
      state.seenBusy = true;
      state.idleSince = null;
    } else if (busy === false && seen !== null) {
      // (A failed history read proves nothing either way: no resend decision on it, F5.)
      const ruleA = state.seenBusy;
      if (!ruleA && state.idleSince == null) state.idleSince = t;
      if (ruleA || t - state.idleSince >= idleResendMs) {
        if (state.attempts >= maxAttempts) return outcome(state, false, { reason: "timeout" });
        if (await post(client, state)) {
          state.seenBusy = false;
          state.idleSince = now();
        }
      }
    } else if (busy === null && mode === "confirmer" && (await isGone())) {
      return outcome(state, false, { reason: "dead" });
    }
    if (mode === "inline") {
      const elapsed = t - state.firstPostAt;
      if (busy === true && busyCapMs != null && state.busyAtPost && elapsed >= busyCapMs) return outcome(state, "queued", { state });
      if (elapsed >= deadlineMs) {
        if (busy === true) return outcome(state, "queued", { state });
        return outcome(state, false, { reason: busy === null ? "unreachable" : "timeout" });
      }
    } else if (t - startedAt >= maxMs) {
      return outcome(state, false, { reason: "cap" });
    }
    await sleep(pollMs);
  }
}

/**
 * Deliver `text` (plus its token) to `sessionId` as a followUp, never through
 * /api/prompt (design S4).
 * @returns {Promise<{delivered: "confirmed"|"queued"|false, confirmed: boolean, attempts: number, token: string, index?: number, reason?: string, state?: object}>}
 *   index = absolute history index of the confirmed token entry
 */
export async function deliver(o) {
  const { client, sessionId, text, token, now, sleep, pollMs = DELIVER_POLL_MS, deadlineMs = DELIVER_DEADLINE_MS } = o;
  const state = {
    sessionId,
    token,
    message: withToken(text, token),
    attempts: 0,
    firstPostAt: null,
    seenBusy: false,
    idleSince: null,
    busyAtPost: false,
  };
  const start = now();
  for (;;) {
    const busy = await readBusy(client, sessionId);
    if (await post(client, state)) {
      state.firstPostAt = now();
      state.busyAtPost = busy === true;
      state.seenBusy = busy === true;
      state.idleSince = busy === false ? state.firstPostAt : null;
      break;
    }
    if (now() - start >= deadlineMs) return outcome(state, false, { reason: "unreachable" });
    await sleep(pollMs);
  }
  return watch(state, { ...o, mode: "inline" });
}

/**
 * The detached confirmer's loop: watch in confirmer mode, then on a loss tell
 * the front (`notify`, omitted when the front is the target). The notify
 * result (a deliver() outcome, or null when it sent nothing or threw) is
 * returned as `notice`, so the caller can tell the watcher what happened.
 * @param {object} state — the `state` of a queued outcome
 * @param {object} o — watch options plus `notify(result)`
 */
export async function runConfirmer(state, o) {
  const result = await watch(state, { ...o, mode: "confirmer", startedAt: o.now() });
  if (result.delivered === false && o.notify) {
    try {
      result.notice = (await o.notify(result)) ?? null;
    } catch {
      result.notice = null;
    }
  }
  return result;
}

/** Text of the loss notice the confirmer sends to the front. */
export function lostNotice(state, reason) {
  return `[dispatcher] Delivery to session ${state.sessionId} of token ${state.token} could not be confirmed (${reason}). Check that session's history for the token before resending.`;
}
