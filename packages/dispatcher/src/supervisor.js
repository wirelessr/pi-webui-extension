/**
 * The front supervisor (impl-plan-supervisor.md): the pm2 daemon keeps the
 * front session alive by running the CLI's own `init-front` as a child when
 * the front is missing. All create/reopen/idempotence/lock logic stays in
 * init-front; this module only decides WHEN to run it, from the hub list and
 * front.json, one tick every `pollMs`. State lives in memory plus front.json.
 *
 * Per tick:
 *   - hub list read fails: nothing (never create while the hub is unreachable),
 *     misses reset, one log line per outage;
 *   - front.json unreadable (front_json_corrupt): nothing, one log line;
 *   - front listed: healthy (misses and the create-failure count reset; the
 *     backoff resets after `missTicks` listed ticks in a row); a front.json
 *     saying `bootstrapped:false` may get a bootstrap retry (below);
 *   - no front.json or front not listed: a miss; after `missTicks` misses in a
 *     row init-front runs (with --no-kept-bootstrap: a kept front never gets a
 *     bootstrap from a miss run), unless one is in flight or the backoff (5 s,
 *     30 s, 5 min, then every 5 min; a not-before time checked at ticks) says
 *     wait. Every miss run advances the backoff: a failed one, a `kept` one (the
 *     liveness rule says it is coming back) and a `created`/`reopened` one too,
 *     so a front that dies right after each revival is not revived every
 *     `missTicks` ticks forever. Runs whose decision-time state was "no
 *     front.json, or its id has no session file" (the create path, which can
 *     leave a pi running) and that left no front are capped at `createMax` in a
 *     row, then one attempt per hour. A negative session-file check is cached
 *     per id for SESSION_FILE_MISS_TTL_MS (it scans every session file).
 *
 * Bootstrap retry: the only run without --no-kept-bootstrap, only for a listed
 * front whose front.json said `bootstrapped:false` for `missTicks` ticks in a
 * row AND whose last init-front result was `delivered:false` (not
 * `unreachable` after a POST: that one may be queued in pi). A run without a
 * result (timeout, killed, daemon restarted) or a `queued` one is never
 * retried (it could stack a second bootstrap). The confirmers of queued
 * bootstraps are recorded per front id, apart from the last result, so no
 * later `kept` result opens the retry; only a revival of that id (a new pi:
 * the queued message died with the old one) clears the record. When its
 * confirmers have ended and the front is still not bootstrapped, that is
 * logged once. Retries have their own counter (at most `bootstrapMax` per
 * front id) and backoff, which listing does not reset.
 */

import { DELIVER_DEADLINE_MS } from "./deliver.js";
import { HUB_TIMEOUT_MS } from "./hub-client.js";
import { LOCK_HOLD_DEADLINE_MS, LOCK_WAIT_MS } from "./lock.js";

export const SUPERVISE_POLL_MS = 20000;
export const SUPERVISE_MISS_TICKS = 2;
export const SUPERVISE_BOOTSTRAP_MAX = 3;
export const SUPERVISE_CREATE_MAX = 3;
export const BACKOFF_MS = [5000, 30000, 300000];
export const CREATE_RETRY_MS = 3600000;
export const SESSION_FILE_MISS_TTL_MS = 300000;
// Only a guard against a hung child: it must never cut the CLI between newSession
// and writeFront or between a delivered bootstrap and its `bootstrapped:true` write.
// The CLI's real worst case is about 497 s: the lock wait (155 s), a hold of 120 s
// plus up to about 15 s of HTTP calls already in flight at its deadline, and a
// delivery of up to about 207 s (a POST loop and an inline wait of 90 s each, each
// overrun by one round of HTTP timeouts). This sum (520 s) is about 23 s above it.
export const INIT_FRONT_TIMEOUT_MS = LOCK_WAIT_MS + LOCK_HOLD_DEADLINE_MS + 2 * DELIVER_DEADLINE_MS + HUB_TIMEOUT_MS + 60000;

const RUN_ACTIONS = new Set(["kept", "created", "reopened"]);

/** The wait after the n-th failure in a row (n >= 1). */
export const backoffMs = (n) => BACKOFF_MS[Math.min(n, BACKOFF_MS.length) - 1];

/** The CLI prints one JSON object line; anything else is no result. */
export function parseCliOut(stdout) {
  const line = String(stdout ?? "")
    .trim()
    .split("\n")
    .at(-1);
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The init-front child: `node <dispatchBin> init-front [--no-kept-bootstrap]
 * [--cwd frontCwd]` in the state dir (created first: a fresh install has none,
 * and a missing cwd makes every spawn fail with ENOENT). `--no-kept-bootstrap`
 * unless `keptBootstrap` (the bootstrap retry). Not detached: a daemon restart
 * leaves it to finish alone (it holds dispatch.lock; treekill:false).
 * @returns {(o?: {keptBootstrap?: boolean}) => Promise<{code: number|null, signal: string|null, out: object|null, error: string|null}>}
 */
export function initFrontRunner({ execFile, mkdir, nodePath, dispatchBin, dispatcherHome, frontCwd, env, timeoutMs = INIT_FRONT_TIMEOUT_MS }) {
  return ({ keptBootstrap = false } = {}) =>
    new Promise((resolve) => {
      const args = [dispatchBin, "init-front", ...(keptBootstrap ? [] : ["--no-kept-bootstrap"]), ...(frontCwd ? ["--cwd", frontCwd] : [])];
      try {
        mkdir(dispatcherHome, { recursive: true });
      } catch (err) {
        resolve({ code: null, signal: null, out: null, error: `mkdir ${dispatcherHome}: ${err.message}` });
        return;
      }
      execFile(nodePath, args, { cwd: dispatcherHome, env, timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) => {
        const out = parseCliOut(stdout);
        const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
        let error = null;
        if (code === null) error = err.killed ? `timeout after ${timeoutMs} ms (${err.signal})` : err.signal ? `killed by ${err.signal}` : String(err.code ?? err.message);
        else if (!out) error = "unparsable stdout";
        resolve({ code, signal: err?.signal ?? null, out, error });
      });
    });
}

/** A recorded confirmer is still that process: same pid, same `ps -o lstart=` start, argv `_confirm <token>`. */
export function confirmerAlive(c, { procStart, procArgs }) {
  if (!c?.lstart || procStart(c.pid) !== c.lstart) return false;
  return String(procArgs(c.pid) ?? "").includes(`_confirm ${c.token}`);
}

function describeRun(r) {
  const o = r.out ?? {};
  const f = [`action=${o.action ?? "-"}`, `exit=${r.code ?? "-"}`];
  for (const [k, v] of [
    ["sessionId", o.sessionId],
    ["delivered", o.delivered],
    ["reason", o.reason],
    ["confirmerPid", o.confirmerPid],
    ["token", o.token],
    ["error", o.error ?? r.error],
  ])
    if (v !== undefined && v !== null) f.push(`${k}=${v}`);
  return f.join(" ");
}

/**
 * @param {object} deps — listSessions(), readFront() (throws on a corrupt file), hasSessionFile(id),
 *   runInitFront({keptBootstrap}) (initFrontRunner), procStart(pid), procArgs(pid), now(), sleep(ms, signal), log(line)
 * @param {object} cfg — pollMs, missTicks, bootstrapMax, createMax, logTicks
 */
export function createSupervisor(deps, cfg) {
  const { pollMs, missTicks, bootstrapMax, createMax, logTicks } = cfg;
  const ac = new AbortController();
  let stopped = false;
  let inFlight = null;
  let ticks = 0;
  let misses = 0;
  let listedStreak = 0;
  let failures = 0;
  let notBefore = 0;
  let createFailures = 0;
  let lastCreateAt = Number.NEGATIVE_INFINITY;
  let lastCapLogAt = Number.NEGATIVE_INFINITY;
  let hubDown = false;
  let unreadable = false;
  let last = null; // the last init-front result that named a front: {frontId, out}
  const queued = new Map(); // front id -> the confirmers of its queued bootstraps [{pid, token, lstart}], kept across later runs
  const noFile = new Map(); // front id -> until when "it has no session file" is trusted
  const freshBs = (frontId) => ({ frontId, streak: 0, retries: 0, failures: 0, notBefore: 0, logged: new Set() });
  let bs = freshBs(null);
  const log = (line) => deps.log(line);
  const at = (t) => new Date(t).toISOString();
  const queuedAlive = (id) => (queued.get(id) ?? []).some((c) => confirmerAlive(c, deps));

  function hasSessionFile(id) {
    const t = deps.now();
    if ((noFile.get(id) ?? Number.NEGATIVE_INFINITY) > t) return false;
    if (deps.hasSessionFile(id)) return true;
    noFile.set(id, t + SESSION_FILE_MISS_TTL_MS);
    return false;
  }

  function launch(ctx, why) {
    log(`${why}: running init-front`);
    // Only the evidence-gated retry may bootstrap a kept front, and never while a queued bootstrap's confirmer lives.
    const keptBootstrap = ctx.kind === "bootstrap" && !queuedAlive(ctx.frontId);
    inFlight = (async () => {
      let r;
      try {
        r = await deps.runInitFront({ keptBootstrap });
      } catch (err) {
        r = { code: null, signal: null, out: null, error: String(err?.message ?? err) };
      }
      finish(ctx, r);
    })().finally(() => {
      inFlight = null;
    });
  }

  function finish(ctx, r) {
    const out = r.out;
    const ok = r.code === 0 && !!out && RUN_ACTIONS.has(out.action);
    const id = typeof out?.sessionId === "string" ? out.sessionId : null;
    // The front exists after this run, even when its bootstrap then failed (exit 1).
    const revived = !!id && (out.action === "created" || out.action === "reopened");
    last = id ? { frontId: id, out } : null;
    if (revived) {
      // A new pi for this id (a reopen needs the old one dead): a queued bootstrap died with the old one.
      queued.delete(id);
      noFile.delete(id);
    }
    if (id && out.delivered === "queued") {
      const pid = out.confirmerPid;
      const c = { pid, token: out.token, lstart: Number.isInteger(pid) ? deps.procStart(pid) : null };
      queued.set(id, [...(queued.get(id) ?? []), c]);
    }
    let next = "";
    if (ctx.kind === "bootstrap") {
      if (out?.delivered === false) {
        bs.failures++;
        bs.notBefore = deps.now() + backoffMs(bs.failures);
        next = `; next bootstrap retry not before ${at(bs.notBefore)}`;
      }
    } else {
      if (ctx.createPath) createFailures = ok || revived ? 0 : createFailures + 1;
      // Every miss run backs off, a revival too: a front dying right after it waits 5 s, 30 s, 5 min, ...
      failures++;
      notBefore = deps.now() + backoffMs(failures);
      if (revived) {
        // A front just created or reopened: a new absence needs missTicks misses again.
        misses = 0;
      } else next = `; next attempt not before ${at(notBefore)}`;
    }
    const verdict = ok ? "init-front done" : revived ? "bootstrap failed" : "init-front failed";
    log(`${verdict}: ${describeRun(r)}${next}`);
  }

  function onMiss(front) {
    listedStreak = 0;
    bs.streak = 0;
    misses++;
    if (misses < missTicks) return;
    const t = deps.now();
    if (t < notBefore) return;
    const id = front?.sessionId ?? null;
    const createPath = !id || !hasSessionFile(id);
    if (createPath && createFailures >= createMax && t - lastCreateAt < CREATE_RETRY_MS) {
      if (t - lastCapLogAt >= CREATE_RETRY_MS) {
        lastCapLogAt = t;
        log(`not running init-front: ${createFailures} failed create runs in a row; next attempt not before ${at(lastCreateAt + CREATE_RETRY_MS)}`);
      }
      return;
    }
    if (createPath) lastCreateAt = t;
    launch({ kind: "miss", createPath }, `front ${id ?? "(no front.json)"} not listed for ${misses} ticks`);
  }

  function logOnce(key, line) {
    if (bs.logged.has(key)) return;
    bs.logged.add(key);
    log(line);
  }

  function onListed(front) {
    misses = 0;
    createFailures = 0;
    listedStreak++;
    if (listedStreak >= missTicks) {
      failures = 0;
      notBefore = 0;
    }
    const id = front.sessionId;
    if (bs.frontId !== id) bs = freshBs(id);
    if (front.bootstrapped !== false) {
      bs.streak = 0;
      return;
    }
    bs.streak++;
    if (bs.streak < missTicks) return;
    // A queued bootstrap of this pi: never retried, whatever a later (kept) run said; logged once its confirmers are gone.
    if (queued.has(id)) {
      if (bs.logged.has("queued") || queuedAlive(id)) return;
      // The confirmer writes bootstrapped:true before it exits: read again after seeing it gone.
      let now;
      try {
        now = deps.readFront();
      } catch {}
      if (now?.sessionId === id && now.bootstrapped === false) {
        logOnce("queued", `front ${id}: the confirmer of its queued bootstrap (token ${queued.get(id).at(-1).token}) has ended and front.json still says bootstrapped:false; not retrying`);
      }
      return;
    }
    const res = last?.frontId === id ? last.out : null;
    if (res?.delivered !== false) {
      logOnce("no-evidence", `front ${id} is not bootstrapped and no lost bootstrap is on record; not retrying`);
      return;
    }
    if (res.reason === "unreachable" && res.attempts >= 1) {
      logOnce("no-evidence", `front ${id} is not bootstrapped; its bootstrap may still be queued in pi (unreachable after a POST); not retrying`);
      return;
    }
    if (bs.retries >= bootstrapMax) {
      logOnce("max", `front ${id} is still not bootstrapped after ${bs.retries} retries; giving up (point it at the skill by hand)`);
      return;
    }
    if (deps.now() < bs.notBefore) return;
    bs.retries++;
    launch({ kind: "bootstrap", frontId: id }, `front ${id} not bootstrapped, its last bootstrap was lost (${res.reason}); retry ${bs.retries}/${bootstrapMax}`);
  }

  async function tick() {
    if (stopped) return;
    const n = ++ticks;
    let state = "";
    try {
      if (inFlight) {
        state = "init-front=running";
        return;
      }
      let list;
      try {
        list = await deps.listSessions();
      } catch (err) {
        if (!hubDown) log(`hub unreachable (${err?.message ?? err}): doing nothing until it answers`);
        hubDown = true;
        misses = 0;
        listedStreak = 0;
        bs.streak = 0;
        state = "hub=down";
        return;
      }
      if (hubDown) log("hub reachable again");
      hubDown = false;
      let front;
      try {
        front = deps.readFront();
      } catch (err) {
        if (!unreadable) log(`front.json unreadable (${err?.code ?? err?.message ?? err}): never creating a second front; fix or remove it`);
        unreadable = true;
        misses = 0;
        listedStreak = 0;
        bs.streak = 0;
        state = "front.json=unreadable";
        return;
      }
      if (unreadable) log("front.json readable again");
      unreadable = false;
      if (stopped) return;
      const listed = !!front && list.some((s) => s.sessionId === front.sessionId);
      state = `front=${front?.sessionId ?? "none"} listed=${listed}`;
      if (listed) onListed(front);
      else onMiss(front);
    } finally {
      if (logTicks) log(`tick ${n} ${state}`.trim());
    }
  }

  async function loop() {
    while (!stopped) {
      try {
        await tick();
      } catch (err) {
        log(`tick failed: ${err?.message ?? err}`);
      }
      if (stopped) break;
      try {
        await deps.sleep(pollMs, ac.signal);
      } catch {}
    }
  }

  let done = null;
  return {
    tick,
    /** Starts the loop (first tick at once); returns the promise of its end. */
    start() {
      done ??= loop();
      return done;
    },
    /** No tick and no init-front after this; a running child finishes alone. */
    stop() {
      stopped = true;
      ac.abort();
    },
    /** The running init-front (its result handled), or null. */
    get inFlight() {
      return inFlight;
    },
  };
}
