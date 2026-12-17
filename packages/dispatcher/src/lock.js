/**
 * dispatch.lock without flock (Deviations 2 and 10).
 *
 * The lock is a file created with `open(path, "wx")` holding
 * `{pid, startedAt, nonce}`. A waiter treats it as stale when the owner pid is
 * dead or the file's mtime is older than `staleAfterMs`. Stealing runs only
 * under a steal arbiter (`mkdir <path>.steal`): inside it the waiter re-reads
 * the lock and unlinks it only if it still is the same stale file (content,
 * mtime and inode: an empty file is the same content whoever created it), then
 * competes for the new lock with `wx` like everyone else. Ownership is only
 * ever gained by a successful `wx`, so two stealers never both own it.
 *
 * The arbiter is held for a few fs calls; one left by a stealer killed inside
 * it is removed once older than `arbiterStaleMs` (by age: a documented
 * residual risk, two such removals racing could let two stealers in).
 *
 * The owner enforces `holdDeadlineMs` cooperatively: `fn` gets a context whose
 * `check()` throws `lock_hold_timeout` and whose `remaining()` bounds every
 * wait inside the lock (each HTTP call has its own timeout), so the owner
 * releases before `staleAfterMs` and a live owner is never stolen from.
 */

import { randomUUID } from "node:crypto";
import * as fsp from "node:fs/promises";

export const LOCK_HOLD_DEADLINE_MS = 120000;
export const LOCK_STALE_MS = LOCK_HOLD_DEADLINE_MS + 30000;
export const LOCK_WAIT_MS = LOCK_STALE_MS + 5000;
export const ARBITER_STALE_MS = 30000;
export const LOCK_POLL_MS = 200;

export class LockError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function readLock(fs, path) {
  let raw;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {}
  let st;
  try {
    st = await fs.stat(path);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  return { raw, data, mtimeMs: st.mtimeMs, ino: st.ino ?? null };
}

/**
 * Whether two reads saw the same lock file. Content alone is not enough: a
 * file a stealer just created is empty until its write, like a file left by
 * an owner killed between `open` and write.
 */
const sameLock = (a, b) => a.raw === b.raw && a.mtimeMs === b.mtimeMs && a.ino === b.ino;

/** Stale = owner pid dead, or older than staleAfterMs. An unparsable file (a writer between open and write) is judged by age only. */
export function isStale(lock, { now, staleAfterMs, pidAlive }) {
  if (now - lock.mtimeMs >= staleAfterMs) return true;
  const pid = lock.data?.pid;
  return Number.isInteger(pid) && pid > 0 && !pidAlive(pid);
}

async function tryCreate(fs, path, content) {
  let fh;
  try {
    fh = await fs.open(path, "wx");
  } catch (err) {
    if (err?.code === "EEXIST") return false;
    throw err;
  }
  try {
    await fh.writeFile(content);
  } finally {
    await fh.close();
  }
  return true;
}

/** Under the arbiter: unlink the lock only if it still is the `observed` file (content, mtime, inode). */
async function stealUnderArbiter(fs, path, observed, { now, arbiterStaleMs }) {
  const arbiter = `${path}.steal`;
  try {
    await fs.mkdir(arbiter);
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    try {
      const st = await fs.stat(arbiter);
      if (now() - st.mtimeMs >= arbiterStaleMs) await fs.rmdir(arbiter);
    } catch {}
    return false;
  }
  try {
    const current = await readLock(fs, path);
    if (current && sameLock(current, observed)) await fs.unlink(path);
    return true;
  } finally {
    await fs.rmdir(arbiter).catch(() => {});
  }
}

/**
 * Run `fn` while holding the lock at `path`.
 * @param {string} path
 * @param {object} opts
 * @param {number} [opts.maxWaitMs]
 * @param {number} [opts.staleAfterMs]
 * @param {number} [opts.holdDeadlineMs]
 * @param {number} [opts.arbiterStaleMs]
 * @param {number} [opts.pollMs]
 * @param {() => number} [opts.now]
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @param {object} [opts.fs] — fs/promises subset: open, readFile, stat, unlink, mkdir, rmdir
 * @param {number} [opts.pid]
 * @param {(pid: number) => boolean} [opts.pidAlive]
 * @param {(ctx: {remaining: () => number, check: () => void, deadlineAt: number}) => Promise<any>} fn
 */
export async function withLock(path, opts, fn) {
  const {
    maxWaitMs = LOCK_WAIT_MS,
    staleAfterMs = LOCK_STALE_MS,
    holdDeadlineMs = LOCK_HOLD_DEADLINE_MS,
    arbiterStaleMs = ARBITER_STALE_MS,
    pollMs = LOCK_POLL_MS,
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    fs = fsp,
    pid = process.pid,
    pidAlive = defaultPidAlive,
    nonce = randomUUID(),
  } = opts;
  const content = JSON.stringify({ pid, startedAt: now(), nonce });
  const waitUntil = now() + maxWaitMs;
  for (;;) {
    if (await tryCreate(fs, path, content)) break;
    const lock = await readLock(fs, path);
    if (lock && isStale(lock, { now: now(), staleAfterMs, pidAlive })) {
      await stealUnderArbiter(fs, path, lock, { now, arbiterStaleMs });
      if (await tryCreate(fs, path, content)) break;
    }
    if (lock && now() >= waitUntil) throw new LockError("lock_timeout");
    if (lock) await sleep(pollMs);
  }

  const deadlineAt = now() + holdDeadlineMs;
  const ctx = {
    deadlineAt,
    remaining: () => Math.max(0, deadlineAt - now()),
    check: () => {
      if (now() >= deadlineAt) throw new LockError("lock_hold_timeout");
    },
  };
  try {
    return await fn(ctx);
  } finally {
    const current = await readLock(fs, path).catch(() => null);
    if (current?.raw === content) await fs.unlink(path).catch(() => {});
  }
}
