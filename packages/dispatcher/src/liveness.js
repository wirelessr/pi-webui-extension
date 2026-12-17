/**
 * Session liveness (Deviation 8, probe shape from the Phase 0 P4 measurements).
 *
 * One observation says ALIVE when any of these holds:
 *   1. the id is in the hub's /api/sessions;
 *   2. `<id>.json` exists in PI_BRIDGE_DIR and does not parse, or its
 *      `piPid ?? pid` is alive;
 *   3. `<id>.json.recovering` exists (recoverStaleSessions is respawning it);
 *   4. a session-wrapper process (`zsh`/`sh -c ... pi --mode rpc --session '...'`
 *      opening the id, or the session file when that file exists) whose process
 *      group still has a `pi`, `node` or `sleep` member (the reload's `sleep 1 &&`
 *      phase). A reload of a never-prompted session names a file that does not
 *      exist: pi starts a NEW id there (Phase 0 P4, S3'), so that wrapper says
 *      nothing about the old id.
 * Dead = not alive in two observations at least GAP_MS apart (measured reload
 * gap: 1.49 s max). All IO is injected; the real probes are in probes.js.
 */

import { basename } from "node:path";

export const GAP_MS = 5000;
export const CLAIM_SUFFIX = ".dispatcher-claim";

const WRAPPER_COMMS = new Set(["zsh", "sh"]);
const MEMBER_COMMS = new Set(["pi", "node", "sleep"]);

const commName = (comm) => basename(String(comm ?? "").trim());

/**
 * Join `ps -axo pid=,ppid=,pgid=,comm=` and `ps -axo pid=,args=` output into
 * rows. Two reads because comm may contain spaces (a full path on macOS) and
 * must be the last column to parse unambiguously. A pid missing from either
 * read (it started or exited in between) is dropped.
 * @param {string} commOut
 * @param {string} argsOut
 * @returns {Array<{pid:number, ppid:number, pgid:number, comm:string, args:string}>}
 */
export function parsePs(commOut, argsOut) {
  const args = new Map();
  for (const line of String(argsOut).split("\n")) {
    const m = line.match(/^\s*(\d+)\s(.*)$/);
    if (m) args.set(Number(m[1]), m[2].trim());
  }
  const rows = [];
  for (const line of String(commOut).split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!args.has(pid)) continue;
    rows.push({ pid, ppid: Number(m[2]), pgid: Number(m[3]), comm: m[4].trim(), args: args.get(pid) });
  }
  return rows;
}

/** `selfPid` and every ancestor of it present in `rows`. */
export function ancestorPids(rows, selfPid) {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const out = new Set([selfPid]);
  let cur = byPid.get(selfPid);
  while (cur && cur.ppid > 1 && !out.has(cur.ppid)) {
    out.add(cur.ppid);
    cur = byPid.get(cur.ppid);
  }
  return out;
}

/**
 * The `--session '<value>'` arguments in a wrapper's argv (shQuote'd: `'\''`
 * stands for a quote inside the value).
 */
function sessionArgs(args) {
  return [...args.matchAll(/--session '((?:[^']|'\\'')*)'/g)].map((m) => m[1].replaceAll("'\\''", "'"));
}

/**
 * Whether a `--session` value opens this session: the id itself (open-session),
 * or, only when the id has a session file, a path ending in the file basename
 * or `_<id>.jsonl` (reload). Never a bare substring: a clone's `--fork '<id>'`
 * or a `--name` holding the id is another session.
 */
const opensSession = (value, { id, fileBase, hasFile }) =>
  value === id || (hasFile === true && (value.endsWith(`_${id}.jsonl`) || (!!fileBase && value.endsWith(fileBase))));

/**
 * Clause 4: a live session wrapper for `id` (or the session file `fileBase`).
 * @param {Array<{pid:number, ppid:number, pgid:number, comm:string, args:string}>} rows
 * @param {object} opts
 * @param {string} opts.id
 * @param {string} [opts.fileBase] — `<ts>_<uuid>.jsonl`, covers an id/filename mismatch
 * @param {boolean} [opts.hasFile] — the id has a session file; without it the path form never counts
 * @param {number} opts.selfPid — the CLI's pid; it and its ancestors never count
 */
export function hasLiveWrapper(rows, { id, fileBase, hasFile, selfPid }) {
  const excluded = ancestorPids(rows, selfPid);
  const wrappers = rows.filter(
    (r) =>
      !excluded.has(r.pid) &&
      !r.args.includes("bin/dispatch.js") &&
      WRAPPER_COMMS.has(commName(r.comm)) &&
      r.args.includes(" pi --mode rpc") &&
      sessionArgs(r.args).some((v) => opensSession(v, { id, fileBase, hasFile })),
  );
  return wrappers.some((w) => rows.some((r) => r.pgid === w.pgid && r.pid !== w.pid && MEMBER_COMMS.has(commName(r.comm))));
}

/**
 * One observation.
 * @param {string} id
 * @param {object} probes
 * @param {(id: string) => Promise<boolean>} probes.listedInHub
 * @param {(id: string) => {state: "absent"|"unparsable"|"ok", raw?: string, data?: object}} probes.readDiscovery
 * @param {(pid: number) => boolean} probes.pidAlive
 * @param {(id: string) => boolean} probes.recoveringExists
 * @param {(id: string, fileBase?: string, hasFile?: boolean) => boolean} probes.processWithId
 * @param {string} [fileBase]
 * @param {boolean} [hasFile] — the id has a session file (caller's lookup, sessions-root filtered)
 * @returns {Promise<{alive: boolean, reason: string|null, discovery: object}>}
 */
export async function observe(id, probes, fileBase, hasFile) {
  if (await probes.listedInHub(id)) return { alive: true, reason: "listed", discovery: null };
  const discovery = probes.readDiscovery(id);
  if (discovery.state === "unparsable") return { alive: true, reason: "discovery_unparsable", discovery };
  if (discovery.state === "ok") {
    const livenessPid = discovery.data?.piPid ?? discovery.data?.pid;
    if (livenessPid && probes.pidAlive(livenessPid)) return { alive: true, reason: "discovery_pid_alive", discovery };
  }
  if (probes.recoveringExists(id)) return { alive: true, reason: "recovering", discovery };
  const base = fileBase || (discovery.state === "ok" && discovery.data?.sessionFile ? basename(discovery.data.sessionFile) : undefined);
  if (probes.processWithId(id, base, hasFile)) return { alive: true, reason: "process", discovery };
  return { alive: false, reason: null, discovery };
}

/**
 * Two observations `gapMs` apart; any alive short-circuits.
 * @returns {Promise<{dead: boolean, reason: string|null, discovery: object|null}>}
 *   discovery = the second observation's discovery read (what a claim must match)
 */
export async function isDead(id, probes, { gapMs = GAP_MS, fileBase, hasFile } = {}) {
  const first = await observe(id, probes, fileBase, hasFile);
  if (first.alive) return { dead: false, reason: first.reason, discovery: first.discovery };
  await probes.sleep(gapMs);
  const second = await observe(id, probes, fileBase, hasFile);
  return { dead: !second.alive, reason: second.reason, discovery: second.discovery };
}

/**
 * Claim a dead session's stale discovery file before `open-session`, the way
 * recoverStaleSessions does (Phase 0 F2b): rename `<id>.json` to a name that
 * does not end in `.json`, re-read it, unlink it only when it is the observed
 * content and its pid is still dead, else rename it back. Without the claim a
 * pi starting meanwhile respawns the same id (two writers, P4 F1).
 * @param {string} id
 * @param {object} deps
 * @param {string} deps.bridgeDir
 * @param {string} deps.observedRaw — discovery content seen by isDead
 * @param {(pid: number) => boolean} deps.pidAlive
 * @param {{renameSync: Function, readFileSync: Function, unlinkSync: Function}} deps.fs
 * @returns {"claimed"|"lost"|"changed"} lost = someone else renamed it first
 */
export function claimStaleDiscovery(id, { bridgeDir, observedRaw, pidAlive, fs }) {
  const file = `${bridgeDir}/${id}.json`;
  const claim = `${file}${CLAIM_SUFFIX}`;
  try {
    fs.renameSync(file, claim);
  } catch {
    return "lost";
  }
  let raw = null;
  try {
    raw = fs.readFileSync(claim, "utf8");
  } catch {
    return "lost";
  }
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {}
  const pid = data?.piPid ?? data?.pid;
  if (raw === observedRaw && pid && !pidAlive(pid)) {
    fs.unlinkSync(claim);
    return "claimed";
  }
  fs.renameSync(claim, file);
  return "changed";
}
