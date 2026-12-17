/**
 * `reply`: print the full reply of a worker for the scope an idle notice
 * cut. It replays the watcher's own read: the `user` entry carrying the
 * notice's earliest send token is found in the worker's hub history (the active
 * branch, as the watcher reads it), the entries after it are read to the end,
 * and `turnReplies` gives the replies, of which the first `turns` are the
 * notice's. The text is worker output: it comes back inside the same
 * untrusted-data fence as a notice, with a fresh token.
 */

import { escapeFence, fenceClose, fenceOpen, joinReplies, turnReplies } from "./transcript.js";
import { readFrom, scanBack } from "./watch.js";

/**
 * @param {object} opts — {session: string, since: string, turns?: number}
 * @param {object} deps — client, historyMax, newToken()
 * @returns {Promise<{exitCode: number, out: object}>} out.raw is the text to print as is
 */
export async function runReply({ session, since, turns }, deps) {
  const index = await scanBack(deps.client, session, since, deps.historyMax);
  if (index === null) return { exitCode: 1, out: { error: "token_not_found", sessionId: session, since } };
  const { start, entries } = await readFrom(deps.client, session, index, deps.historyMax);
  const replies = turnReplies(entries.slice(index - start + 1)).slice(0, turns);
  if (!replies.length) return { exitCode: 1, out: { error: "no_reply", sessionId: session, since } };
  const token = deps.newToken();
  return { exitCode: 0, out: { raw: [fenceOpen(token), escapeFence(joinReplies(replies)), fenceClose(token)].join("\n") } };
}
