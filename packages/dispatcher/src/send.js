/**
 * The dispatch algorithms over injected deps: `send`, plus `init-front` and
 * `ls`, which share its session resolution (match, reopen a dead session by
 * label or id, create, wait until visible). All IO comes in through `deps`;
 * bin/dispatch.js wires the real hub client, probes, lock and filesystem.
 *
 * `dispatch.lock` covers match, create/reopen and the wait until the new name
 * is visible; delivery runs after release (Deviation 10). Every wait inside
 * the lock is bounded by the lock's remaining hold time.
 */

import { addLabelsToName, buildName, labelsInName, matchSessions, removeLabelsFromName } from "./labels.js";

export const FRONT_NAME = "dispatcher";
export const OPEN_WAIT_MS = 60000;
export const NAME_WAIT_MS = 15000;
export const TRANSITION_WAIT_MS = 30000;
export const LIST_POLL_MS = 250;

export class DispatchError extends Error {
  constructor(code, extra = {}) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}

const view = (s) => ({ sessionId: s.sessionId, name: s.sessionName ?? null, busy: s.busy ?? null, cwd: s.cwd ?? null });

/** front.json, or null when it is missing or corrupt. */
function frontOrNull(deps) {
  try {
    return deps.readFront();
  } catch {
    return null;
  }
}

/** front.json for routing purposes: a corrupt file only loses the exclusion by id (the name rule still applies). */
const frontIdOrNull = (deps) => frontOrNull(deps)?.sessionId ?? null;

/** Poll the hub list until `pick(list)` returns a session, at most `boundMs` and never past the lock deadline. */
async function waitForSession(deps, ctx, boundMs, pick) {
  const until = deps.now() + Math.min(boundMs, ctx.remaining());
  for (;;) {
    let list = [];
    try {
      list = await deps.client.listSessions();
    } catch {}
    const hit = pick(list);
    if (hit) return hit;
    if (deps.now() >= until) return null;
    await deps.sleep(deps.pollMs ?? LIST_POLL_MS);
  }
}

async function renameAndWait(deps, ctx, sessionId, name) {
  await deps.client.renameSession(sessionId, name);
  // Bounded: if the name is not visible in time, give up and release (design).
  await waitForSession(deps, ctx, NAME_WAIT_MS, (list) => list.find((s) => s.sessionId === sessionId && s.sessionName === name));
  return name;
}

/** Add `labels` missing from a session's name (`--session ID --labels X`, Deviation 11). */
async function addLabels(deps, ctx, session, labels) {
  const current = session.sessionName ?? "";
  if (!labels?.length) return current || null;
  const next = addLabelsToName(current, labels);
  if (next === current) return current;
  return renameAndWait(deps, ctx, session.sessionId, next);
}

/** Cwd for a created worker: --cwd, else REPOS_ROOT/<repo> for an existing repo of a `repo#N` label, else WORK_CWD. */
export function workerCwd({ cwd, labels, reposRoot, workCwd, dirExists }) {
  if (cwd) return cwd;
  for (const l of labels) {
    const m = l.match(/^(.+)#\d+$/);
    if (m && dirExists(`${reposRoot}/${m[1]}`)) return `${reposRoot}/${m[1]}`;
  }
  return workCwd;
}

async function createSession(deps, ctx, { cwd, name, env }) {
  ctx.check();
  const { pid } = await deps.client.newSession(cwd, env);
  // Correlate by the returned pid: it equals the discovery `pid` (Phase 0 P2).
  const s = await waitForSession(deps, ctx, OPEN_WAIT_MS, (list) => list.find((x) => x.pid === pid));
  if (!s) throw new DispatchError("session_start_timeout", { pid });
  ctx.check();
  await renameAndWait(deps, ctx, s.sessionId, name);
  return { ...s, sessionName: name };
}

/**
 * A session that is not live: reopen it when the liveness rule confirms it is
 * dead (after claiming its stale discovery file), else wait for it to come
 * back (`transitioning`). Never creates.
 * @returns {Promise<{action: "sent"|"reopened", session: object}>}
 */
async function reopenOrWait(deps, ctx, { sessionId, fileBase, hasFile, env }) {
  ctx.check();
  const waitBack = async () => {
    const s = await waitForSession(deps, ctx, TRANSITION_WAIT_MS, (list) => list.find((x) => x.sessionId === sessionId));
    if (!s) throw new DispatchError("session_transitioning", { sessionId });
    return { action: "sent", session: s };
  };
  const d = await deps.isDead(sessionId, { fileBase, hasFile });
  if (!d.dead) return waitBack();
  if (!hasFile) throw new DispatchError("session_not_found", { sessionId });
  if (d.discovery?.state === "ok" && deps.claim(sessionId, d.discovery.raw) !== "claimed") return waitBack();
  ctx.check();
  await deps.client.openSession(sessionId, env);
  const s = await waitForSession(deps, ctx, OPEN_WAIT_MS, (list) => list.find((x) => x.sessionId === sessionId));
  if (!s) throw new DispatchError("session_transitioning", { sessionId });
  return { action: "reopened", session: s };
}

/**
 * Whether a session file exists for the id (filename check, then first-line id),
 * with its basename: what the liveness rule needs to count a reload wrapper.
 * @param {object} deps — sessionFileExists(id), findSessionFileById(id)
 * @returns {{hasFile: boolean, fileBase: string|undefined}}
 */
export function sessionFile(deps, id) {
  if (deps.sessionFileExists(id)) return { hasFile: true, fileBase: undefined };
  const hit = deps.findSessionFileById(id);
  return { hasFile: !!hit, fileBase: hit?.fileBase };
}

async function resolveExplicit(deps, ctx, { id, list }) {
  const live = list.find((s) => s.sessionId === id);
  if (live) return { action: "sent", session: live };
  const { hasFile, fileBase } = sessionFile(deps, id);
  if (!hasFile && deps.readDiscovery(id).state === "absent") throw new DispatchError("session_not_found", { sessionId: id });
  // A dead front reopened by id (send --session <frontId>) keeps its own env.
  return reopenOrWait(deps, ctx, { sessionId: id, fileBase, hasFile, env: id === frontIdOrNull(deps) ? deps.frontEnv?.() : undefined });
}

/**
 * The worker preamble (design "Worker preamble", impl-plan-watch.md item 11).
 * With a watcher, reporting is optional: the worker's last reply reaches the
 * front anyway. Without one (`--no-watch`, PI_DISPATCHER_WATCH=0) the report
 * is the only way back, and the preamble says so.
 */
export function workerPreamble({ reportCmd, watched = true }) {
  const cmds = [`  ${reportCmd} --summary "<what you did and the result, with links>"`, `  ${reportCmd} --needs-you "<your question for the user>"`];
  const labelHint = "Add --label <ID> (for example --label service#123 or --label ENG-123456) for every ticket or PR you created, so follow-ups reach you.";
  if (watched) {
    return [
      "---",
      "[dispatcher] This task was dispatched to you by the dispatcher front. Reporting is OPTIONAL: you may run `report` to add a summary or ask a question; if you do not, your last reply is delivered automatically when you finish. To report, run this exact command in your bash tool (it identifies you by $PI_SESSION_ID, which pi sets there; do not set a bash timeout on it):",
      ...cmds,
      `${labelHint} The answer to a --needs-you question arrives as a new message.`,
    ].join("\n");
  }
  return [
    "---",
    "[dispatcher] This task was dispatched to you by the dispatcher front. When you finish it, or when you are blocked and need the user, report back by running this exact command in your bash tool (it identifies you by $PI_SESSION_ID, which pi sets there; do not set a bash timeout on it):",
    ...cmds,
    `${labelHint} Report once when done; the answer to a --needs-you question arrives as a new message.`,
  ].join("\n");
}

/**
 * send.
 * @param {object} opts — {labels: string[], explicitLabels: boolean, session?, cwd?, title?, message, preamble: boolean, watch?: boolean}
 * @param {object} deps — client, lock(fn), isDead(id, {fileBase, hasFile}), claim(id, raw), readDiscovery(id),
 *   sessionFileExists(id), findSessionFileById(id), findDeadByLabel(labels, excludeIds), readFront(),
 *   dirExists(path), reposRoot, workCwd, reportCmd, now, sleep, pollMs, deliver(sessionId, text, {token}), spawnConfirmer(state, opts),
 *   watchEnabled (PI_DISPATCHER_WATCH), ensureWatcher({workerId, frontId, entry}), settleWatch({workerId, token, delivered, index, prepare}),
 *   newToken(), pid, procStart(pid), env (PI_SESSION_ID: the session whose bash tool runs this)
 */
export async function runSend(opts, deps) {
  const labels = opts.labels ?? [];
  const frontId = frontIdOrNull(deps);
  const resolved = await deps.lock(async (ctx) => {
    const list = await deps.client.listSessions();
    const workers = list.filter((s) => s.sessionId !== frontId && s.sessionName !== FRONT_NAME);
    if (opts.session) {
      const r = await resolveExplicit(deps, ctx, { id: opts.session, list });
      // Live and reopened alike: add the labels the name lacks, never replace it.
      const name = await addLabels(deps, ctx, r.session, opts.explicitLabels ? labels : []);
      return { ...r, name };
    }
    if (labels.length) {
      const live = matchSessions(workers, labels);
      if (live.length > 1) return { action: "candidates", sessions: live.map(view) };
      if (live.length === 1) return { action: "sent", session: live[0], name: live[0].sessionName ?? null };
      const excludeIds = new Set(list.map((s) => s.sessionId));
      if (frontId) excludeIds.add(frontId);
      const dead = deps.findDeadByLabel(labels, excludeIds);
      if (dead.length > 1) {
        return { action: "candidates", sessions: dead.map((h) => ({ sessionId: h.sessionId, name: h.name, busy: null, cwd: h.cwd, dead: true })) };
      }
      if (dead.length === 1) {
        const r = await reopenOrWait(deps, ctx, { sessionId: dead[0].sessionId, fileBase: dead[0].fileBase, hasFile: true });
        return { ...r, name: r.session.sessionName ?? dead[0].name };
      }
    }
    const cwd = workerCwd({ cwd: opts.cwd, labels, reposRoot: deps.reposRoot, workCwd: deps.workCwd, dirExists: deps.dirExists });
    const s = await createSession(deps, ctx, { cwd, name: buildName(labels, opts.title) });
    return { action: "created", session: s, name: s.sessionName };
  });
  if (resolved.action === "candidates") return { exitCode: 1, out: resolved };

  const sessionId = resolved.session.sessionId;
  // A watcher notifies the front of send time; none without a front, for the front itself, or for a send
  // run in another session's bash tool (pi sets PI_SESSION_ID there): that front never gave the token.
  const caller = deps.env?.PI_SESSION_ID;
  const watched = opts.watch !== false && !!deps.watchEnabled && !!frontId && sessionId !== frontId && (!caller || caller === frontId);
  const token = deps.newToken();
  // The token joins the watcher (started now) before delivery, so the preamble
  // tells the worker the truth: reporting is optional only when it is watched.
  let watcher = { state: "off" };
  if (watched) {
    const entry = { token, at: deps.now(), sender: { pid: deps.pid, lstart: deps.procStart(deps.pid) } };
    try {
      watcher = await deps.ensureWatcher({ workerId: sessionId, frontId, entry });
    } catch {
      watcher = { state: "failed" };
    }
  }
  const inWatch = watcher.state === "started" || watcher.state === "joined";
  const text = opts.preamble === false ? opts.message : `${opts.message}\n\n${workerPreamble({ reportCmd: deps.reportCmd, watched: inWatch })}`;
  // A created worker gets its first message right away: a never-prompted
  // session has no jsonl yet, and a reload before it would give it a new id.
  const r = await deps.deliver(sessionId, text, { token });
  const out = { action: resolved.action, sessionId, name: resolved.name ?? null, delivered: r.delivered, confirmed: r.confirmed, attempts: r.attempts, token: r.token };
  if (r.reason) out.reason = r.reason;
  // One confirmer at most (a spawn without a pid is retried once); its lost
  // notice goes to the front of send time, never to a later front.json.
  let confirmer = null;
  const startConfirmer = () => {
    if (confirmer) return confirmer.pid;
    let pid;
    for (let i = 0; i < 2 && !Number.isInteger(pid); i++) {
      try {
        pid = deps.spawnConfirmer(r.state, { notifyFront: true, frontId });
      } catch {}
    }
    confirmer = { pid };
    return pid;
  };
  let settled = false; // true: a watcher holds the token; false: none does; undefined: unknown (the settle failed)
  if (inWatch) {
    // A queued token's confirmer is spawned inside the watch lock and recorded on the token.
    const prepare =
      r.delivered === "queued"
        ? () => {
            const pid = startConfirmer();
            return Number.isInteger(pid) ? { confirmer: { pid, lstart: deps.procStart(pid) } } : {};
          }
        : undefined;
    const settle = async () => {
      try {
        return await deps.settleWatch({ workerId: sessionId, token, delivered: r.delivered, index: r.index, prepare });
      } catch {
        return undefined;
      }
    };
    settled = await settle();
    // It threw after its prepare started the confirmer (the write failed): one more try records it.
    if (settled === undefined && confirmer) settled = await settle();
  }
  out.watcher = watcher;
  // A confirmer outside the watch file only when no watcher holds the token. After a failed settle the
  // token keeps its sender mark: once this send is gone the watcher alone judges it (it lands, or is
  // never reached), so no unrecorded confirmer races it with a resend or a second notice.
  if (r.delivered === "queued" && settled === false) startConfirmer();
  if (Number.isInteger(confirmer?.pid)) out.confirmerPid = confirmer.pid;
  return { exitCode: r.delivered === false ? 1 : 0, out };
}

/**
 * label: rename a LIVE worker's labels without delivering a message. The name is read and replaced
 * under dispatch.lock, but a worker's own `report --label` and the watcher's PR-label rename run
 * outside it, so a rename between the read and the write is lost (last writer wins). An `--add` label another live worker (not the
 * front) already carries is refused with `label_taken` unless `force`.
 * @param {object} opts — {session: string, add: string[], remove: string[], force?: boolean}
 * @param {object} deps — as runSend (client, lock, readFront, now, sleep, pollMs)
 */
export async function runLabel({ session, add, remove, force = false }, deps) {
  const frontId = frontIdOrNull(deps);
  return deps.lock(async (ctx) => {
    const list = await deps.client.listSessions();
    const target = list.find((s) => s.sessionId === session);
    if (!target) return { exitCode: 1, out: { error: "session_not_live", sessionId: session } };
    if (session === frontId || target.sessionName === FRONT_NAME) return { exitCode: 1, out: { error: "session_is_front", sessionId: session } };
    const current = (target.sessionName ?? "").trim();
    const removed = removeLabelsFromName(current, remove);
    const stuck = remove.filter((l) => labelsInName(removed).has(l));
    if (stuck.length) return { exitCode: 1, out: { error: "label_not_removable", sessionId: session, labels: stuck, name: current } };
    if (!force) {
      const others = list.filter((s) => s.sessionId !== session && s.sessionId !== frontId && s.sessionName !== FRONT_NAME);
      const taken = add.filter((l) => !labelsInName(removed).has(l)).flatMap((label) => {
        const holders = matchSessions(others, [label]);
        return holders.length ? [{ label, sessions: holders.map(view) }] : [];
      });
      if (taken.length) return { exitCode: 1, out: { error: "label_taken", sessionId: session, taken } };
    }
    const next = addLabelsToName(removed, add);
    if (next === current) return { exitCode: 0, out: { action: "label", sessionId: session, name: current, changed: false } };
    await renameAndWait(deps, ctx, session, next);
    return { exitCode: 0, out: { action: "label", sessionId: session, name: next, changed: true } };
  });
}

/** The bootstrap message (Deviation 4). */
export function bootstrapMessage({ skillPath, dispatchBin, envPrefix = "" }) {
  return [
    `You are the dispatcher front. Read \`${skillPath}\` in full and follow it as your standing role.`,
    `The dispatcher CLI (DISPATCH_BIN) for this checkout is: ${envPrefix}node ${dispatchBin}`,
    "Use exactly that command wherever the skill says `node <DISPATCH_BIN>`. Reply with one short line saying you are ready; do not run any command yet.",
  ].join("\n");
}

/**
 * init-front. front.json is written under the lock as soon as the front exists,
 * with `bootstrapped:false` until its bootstrap message is confirmed, so a
 * concurrent or later init-front keeps that front (and retries the bootstrap)
 * instead of creating a second one. A front.json without the field (older
 * shape) counts as bootstrapped. A never-prompted front reloaded before its
 * bootstrap gets a new id (Phase 0 P4): its old id is dead with no session
 * file, so it is replaced through the create path.
 *
 * A kept or reopened front's front.json is not rewritten: the copy read at
 * lock start may be stale by then (another init-front's `bootstrapped:true`,
 * written outside the lock), and nothing in it changed.
 * `keptBootstrap:false` (--no-kept-bootstrap, the supervisor's runs) sends no
 * bootstrap to a kept front even when it says `bootstrapped:false`.
 * @param {object} opts — {cwd?, bootstrap: boolean, keptBootstrap?: boolean}
 * @param {object} deps — as runSend, plus writeFront(front), bootstrapText
 */
export async function runInitFront(opts, deps) {
  // The front's own environment (deps.frontEnv, the dispatcher layer's per-front
  // setting): it is passed on create AND on reopen by id, never to a worker.
  const env = deps.frontEnv?.();
  const resolved = await deps.lock(async (ctx) => {
    const front = deps.readFront(); // front_json_corrupt propagates: never create a second front
    const list = await deps.client.listSessions();
    if (front) {
      const id = front.sessionId;
      const bootstrapped = front.bootstrapped !== false;
      const kept = () => ({ action: "kept", sessionId: id, bootstrapped });
      if (list.some((s) => s.sessionId === id)) return kept();
      const { hasFile, fileBase } = sessionFile(deps, id);
      const d = await deps.isDead(id, { fileBase, hasFile });
      if (!d.dead) return kept();
      if (hasFile) {
        // Someone else claimed or rewrote the stale file: it is coming back.
        if (d.discovery?.state === "ok" && deps.claim(id, d.discovery.raw) !== "claimed") return kept();
        ctx.check();
        await deps.client.openSession(id, env);
        const s = await waitForSession(deps, ctx, OPEN_WAIT_MS, (l) => l.find((x) => x.sessionId === id));
        if (!s) throw new DispatchError("session_transitioning", { sessionId: id });
        return { action: "reopened", sessionId: id, bootstrapped };
      }
    }
    const s = await createSession(deps, ctx, { cwd: opts.cwd, name: FRONT_NAME, env });
    deps.writeFront({ sessionId: s.sessionId, bootstrapped: !opts.bootstrap });
    return { action: "created", sessionId: s.sessionId, bootstrapped: !opts.bootstrap };
  });

  const out = { action: resolved.action, sessionId: resolved.sessionId };
  if (!opts.bootstrap || (resolved.action === "kept" && (resolved.bootstrapped || opts.keptBootstrap === false))) return { exitCode: 0, out };
  const r = await deps.deliver(resolved.sessionId, deps.bootstrapText);
  Object.assign(out, { delivered: r.delivered, confirmed: r.confirmed, attempts: r.attempts, token: r.token });
  if (r.reason) out.reason = r.reason;
  // A queued bootstrap's confirmer marks this front bootstrapped when it sees the token (markBootstrapped).
  if (r.delivered === "queued") out.confirmerPid = deps.spawnConfirmer(r.state, { notifyFront: false, bootstrapFront: resolved.sessionId });
  if (r.delivered === false) return { exitCode: 1, out };
  // Outside the lock (Deviation 10): mark only the front this call bootstrapped,
  // never one another init-front put in its place meanwhile.
  const current = frontOrNull(deps);
  if (r.delivered === "confirmed" && !resolved.bootstrapped && current?.sessionId === resolved.sessionId) deps.writeFront({ ...current, bootstrapped: true });
  return { exitCode: 0, out };
}

/**
 * After a queued bootstrap was confirmed (by its confirmer): under the lock,
 * `bootstrapped:true` into front.json if it still names `frontId` and says
 * `bootstrapped:false`; any other front.json is left alone.
 * @param {object} deps — lock(fn), readFront(), writeFront(front)
 * @returns {Promise<boolean>} whether it wrote
 */
export function markBootstrapped(deps, frontId) {
  return deps.lock(async () => {
    const current = deps.readFront();
    if (current?.sessionId !== frontId || current.bootstrapped !== false) return false;
    deps.writeFront({ ...current, bootstrapped: true });
    return true;
  });
}

/**
 * ls.
 * @param {object} opts — {labels: string[]} (empty: every live session)
 */
export async function runLs(opts, deps) {
  const frontId = frontIdOrNull(deps);
  const list = await deps.client.listSessions();
  const row = (s) => ({ ...view(s), lastActiveAt: s.lastActiveAt ?? null, isFront: s.sessionId === frontId });
  const labels = opts.labels ?? [];
  if (!labels.length) return { exitCode: 0, out: { sessions: list.map(row) } };
  const live = matchSessions(list, labels);
  const out = { sessions: live.map(row) };
  if (!live.length) {
    // Like send: the front is never offered as a dead worker to reopen.
    const excludeIds = new Set(list.map((s) => s.sessionId));
    if (frontId) excludeIds.add(frontId);
    out.dead = deps.findDeadByLabel(labels, excludeIds).map((h) => ({ sessionId: h.sessionId, name: h.name, cwd: h.cwd, file: h.file, mtime: h.mtime }));
  }
  return { exitCode: 0, out };
}
