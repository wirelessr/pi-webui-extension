/**
 * report: a worker wakes the front. The worker is `$PI_SESSION_ID` (pi sets
 * it in the bash tool, Phase 0 P3); `--label` first adds identifiers it
 * created to its own name (keeping the title), then the report or question is
 * delivered to the front from front.json. A front busy past the inline
 * deadline gets the same detached confirmer as `send` (Deviation 9), so a
 * report to a compacting front is not abandoned.
 *
 * While a watcher holds pending tokens for this worker, the report is handed to
 * it instead of being delivered here: the watcher waits out the worker's
 * self-consistency-guard check (which runs only after the worker's turn ends, so
 * this command cannot wait for it) and delivers the report, or the rewritten
 * idle notice when the guard rewrote the reply. Without a live watcher (no
 * watch, --no-watch, a watcher already ended) the report is delivered now.
 */

import { addLabelsToName, labelsInName } from "./labels.js";
import { DispatchError, sessionFile } from "./send.js";

/** The message the front receives. */
export function reportText({ workerId, name, needsYou, summary }) {
  const labels = [...labelsInName(name)];
  const who = `worker ${workerId}${name ? ` "${name}"` : ""}${labels.length ? ` (labels: ${labels.join(", ")})` : ""}`;
  const lines = [needsYou ? `[dispatcher needs-you] ${who} needs the user:` : `[dispatcher report] ${who} reports:`];
  if (needsYou) lines.push(`Question: ${needsYou}`);
  if (summary) lines.push(summary);
  if (needsYou) lines.push(`Relay the question to the user; send the answer back with: send --session ${workerId} --message "<answer>"`);
  return lines.join("\n");
}

/**
 * @param {object} opts — {needsYou?, labels: string[], summary?}
 * @param {object} deps — env, client, readFront(), isDead(id, {fileBase, hasFile}), sessionFileExists(id),
 *   findSessionFileById(id), deliver(sessionId, text), spawnConfirmer(state, opts), now(), newToken(),
 *   watchEnabled, registerReport({workerId, frontId, report})
 */
export async function runReport(opts, deps) {
  const workerId = deps.env.PI_SESSION_ID;
  if (!workerId) throw new DispatchError("usage", { message: "PI_SESSION_ID is not set (run report from the worker's bash tool)" });
  const front = deps.readFront();
  if (!front) throw new DispatchError("front_unavailable", { delivered: false, reason: "front_unavailable" });

  const list = await deps.client.listSessions();
  const listed = list.find((s) => s.sessionId === workerId);
  let name = listed?.sessionName ?? null;
  if (opts.labels?.length && listed) {
    // Only a name read from the list is extended: an unlisted worker's name is unknown, never replaced.
    const next = addLabelsToName(listed.sessionName ?? "", opts.labels);
    if (next !== (listed.sessionName ?? "")) {
      await deps.client.renameSession(workerId, next);
      name = next;
    }
  }

  if (!list.some((s) => s.sessionId === front.sessionId) && (await deps.isDead(front.sessionId, sessionFile(deps, front.sessionId))).dead) {
    throw new DispatchError("front_unavailable", { delivered: false, reason: "front_unavailable", frontId: front.sessionId });
  }
  const text = reportText({ workerId, name, needsYou: opts.needsYou, summary: opts.summary });
  const token = deps.newToken();
  let deferred = false;
  if (deps.watchEnabled) {
    try {
      deferred = await deps.registerReport({ workerId, frontId: front.sessionId, report: { token, at: deps.now(), text } });
    } catch {}
  }
  if (deferred) return { exitCode: 0, out: { action: "reported", frontId: front.sessionId, name, deferred: true, token } };
  const r = await deps.deliver(front.sessionId, text, { token });
  const out = { action: "reported", frontId: front.sessionId, name, delivered: r.delivered, confirmed: r.confirmed, attempts: r.attempts, token: r.token };
  if (r.reason) out.reason = r.reason;
  // The front is the target: no loss notice is possible (documented limit).
  if (r.delivered === "queued") out.confirmerPid = deps.spawnConfirmer(r.state, { notifyFront: false });
  return { exitCode: r.delivered === false ? 1 : 0, out };
}
