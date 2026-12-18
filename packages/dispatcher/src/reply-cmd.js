/**
 * `reply`: print the full reply of a worker for the scope an idle notice
 * cut. It replays the watcher's own read: the `user` entry carrying the
 * notice's earliest send token is found in the worker's hub history (the active
 * branch, as the watcher reads it), the entries after it are read to the end,
 * and `turnReplies` gives the replies, of which the first `turns` are the
 * notice's. `index` (the watcher's own index of that entry) is tried first. The text is worker output: it comes back inside the same
 * untrusted-data fence as a notice, with a fresh token.
 */

import { carriesToken, escapeFence, fenceClose, fenceOpen, joinReplies, selfCheckReplies } from "./transcript.js";
import { readFrom, scanBack } from "./watch.js";

/**
 * The entries from the `user` entry carrying `since` to the end of the history.
 * `hint` is the index the watcher read the scope from (a token can occur twice, or
 * lie further back than the scan bound): used when that entry still carries the
 * token, else the token is searched from the tail as the watcher does.
 * @returns {Promise<{start: number, entries: object[], index: number}|null>} null = the token is not there
 */
async function locate({ client, historyMax }, session, since, hint) {
  const tries = hint === undefined ? [] : [hint];
  for (let i = 0; i <= tries.length; i++) {
    const index = i < tries.length ? tries[i] : await scanBack(client, session, since, historyMax);
    if (index === null) return null;
    const read = await readFrom(client, session, index, historyMax);
    // Re-checked after the read, as the watcher does: a branch change in between moves the entry.
    if (carriesToken(read.entries[index - read.start], since)) return { ...read, index };
  }
  return null;
}

/**
 * @param {object} opts — {session: string, since: string, index?: number, turns?: number}
 * @param {object} deps — client, historyMax, newToken()
 * @returns {Promise<{exitCode: number, out: object}>} out.raw is the text to print as is
 */
export async function runReply({ session, since, index: hint, turns, after }, deps) {
  const found = await locate(deps, session, since, hint);
  if (!found) return { exitCode: 1, out: { error: "token_not_found", sessionId: session, since } };
  const scope = found.entries.slice(found.index - found.start + 1);
  // Same reading as the idle notice: the `--after` index the notice named is the
  // `[self-check]` entry it read from; only when that entry is still there and is
  // one does the nudge rule apply (no later nudge in the history is picked up).
  const at = Number.isInteger(after) && after >= found.index + 1 ? after - (found.index + 1) : -1;
  const replies = selfCheckReplies(scope, at < scope.length ? at : -1).replies.slice(0, turns);
  if (!replies.length) return { exitCode: 1, out: { error: "no_reply", sessionId: session, since } };
  const token = deps.newToken();
  return { exitCode: 0, out: { raw: [fenceOpen(token), escapeFence(joinReplies(replies)), fenceClose(token)].join("\n") } };
}
