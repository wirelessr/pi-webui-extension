#!/usr/bin/env node
/**
 * dispatch.js: the dispatcher CLI (JSON on stdout).
 *
 *   init-front [--cwd DIR] [--no-bootstrap] [--no-kept-bootstrap]
 *        (--no-kept-bootstrap: a kept front gets no bootstrap even when front.json says bootstrapped:false;
 *        created and reopened fronts still get it; the daemon's supervisor passes it except on a bootstrap retry)
 *   send [--labels A,B] [--session ID] [--cwd DIR] [--title T] [--no-preamble] [--no-watch] (--message-file F | --message TEXT)
 *        (--title is required when there is no label and no --session; --labels "" is none, no extraction;
 *        --no-watch starts no watcher, as PI_DISPATCHER_WATCH=0 does, and a send whose PI_SESSION_ID is not the front's;
 *        --no-preamble says nothing about watching)
 *   ls [--label A,B]
 *   label --session ID [--add A,B] [--remove C] [--force]   (rename a live worker's labels; delivers no message)
 *   reply --session ID --since TOKEN [--index N] [--turns N] [--after N]   (the full reply an idle notice cut; prints the text, fenced)
 *   report [--needs-you "<q>"] [--label A,B] [--summary TEXT | --summary-file F]
 *   _confirm <token> <handoff-file>     (internal: the detached confirmer)
 *   _watch <workerId>                   (internal: the detached worker watcher, watch/<workerId>.json)
 *
 * Exit codes: 0 the action happened (kept, sent, created, reopened, delivery
 * confirmed or queued); 1 a refusal or failure that is a normal outcome, with
 * explanatory JSON (candidates, session_transitioning, session_not_found,
 * lock_timeout, lock_hold_timeout, front_unavailable, front_json_corrupt,
 * delivered:false, hub_unavailable, session_start_timeout; label: session_not_live, session_is_front,
 * label_taken, label_not_removable); 2 usage error.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sessionFileExists, shQuote } from "@wirelessr/pi-webui-components/session-spawn.js";
import { DEFAULT_HUB_URL, DISPATCH_BIN, loadConfig, SKILL_PATH } from "../src/config.js";
import { BUSY_DEADLINE_MS, DELIVER_DEADLINE_MS, deliver, lostNotice, runConfirmer } from "../src/deliver.js";
import { createHubClient, HubError } from "../src/hub-client.js";
import { extractLabels, parseLabelList } from "../src/labels.js";
import { claimStaleDiscovery, GAP_MS, isDead } from "../src/liveness.js";
import { LockError, withLock } from "../src/lock.js";
import { createProbes, pidAlive, procArgs, procStart } from "../src/probes.js";
import { runReply } from "../src/reply-cmd.js";
import { runReport } from "../src/report.js";
import { filteredReaddir, findDeadByLabel, findSessionFileById } from "../src/scan.js";
import { bootstrapMessage, DispatchError, markBootstrapped, runInitFront, runLabel, runLs, runSend, sessionFile } from "../src/send.js";
import { readFront, StateError, writeFront } from "../src/state.js";
import { SINCE_RE } from "../src/transcript.js";
import { runWatcher } from "../src/watch.js";
import {
  claimWatch,
  confirmerOutcome,
  createWatchStore,
  joinReport,
  joinWatch,
  recordConfirmerOutcome,
  settleWatch,
  WATCH_LOCK,
  watchDir,
  watcherOwns,
  watchFilePath,
  watchLockPath,
} from "../src/watch-file.js";

const OPTIONS = {
  "init-front": { cwd: { type: "string" }, "no-bootstrap": { type: "boolean" }, "no-kept-bootstrap": { type: "boolean" } },
  send: {
    labels: { type: "string" },
    session: { type: "string" },
    cwd: { type: "string" },
    title: { type: "string" },
    "no-preamble": { type: "boolean" },
    "no-watch": { type: "boolean" },
    "message-file": { type: "string" },
    message: { type: "string" },
  },
  ls: { label: { type: "string" } },
  label: { session: { type: "string" }, add: { type: "string" }, remove: { type: "string" }, force: { type: "boolean" } },
  reply: { session: { type: "string" }, since: { type: "string" }, index: { type: "string" }, turns: { type: "string" }, after: { type: "string" } },
  report: { "needs-you": { type: "string" }, label: { type: "string" }, summary: { type: "string" }, "summary-file": { type: "string" } },
};

class UsageError extends Error {}

// The characters of pi session ids (uuids, and the test ids).
const SESSION_ID_RE = /^[0-9A-Za-z_-]+$/;
// A delivery token as randomUUID() makes it (the confirmer's handoff file is named by it).
const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function labelsArg(arg) {
  const { labels, invalid } = parseLabelList(arg);
  if (invalid.length) throw new UsageError(`not a label (Jira key or repo#N): ${invalid.join(", ")}`);
  return labels;
}

/** `PI_HUB_URL=... PI_DISPATCHER_HOME=... ` when they differ from the defaults. */
export function envPrefix(config) {
  let p = "";
  if (config.hubUrl !== DEFAULT_HUB_URL) p += `PI_HUB_URL=${shQuote(config.hubUrl)} `;
  if (config.dispatcherHome !== config.defaultDispatcherHome) p += `PI_DISPATCHER_HOME=${shQuote(config.dispatcherHome)} `;
  return p;
}

/**
 * Wire the real deps. Everything time- or process-related can be overridden
 * for tests (`io`).
 */
export function buildDeps(env, io = {}) {
  const config = loadConfig(env);
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const gapMs = io.gapMs ?? GAP_MS;
  const client = createHubClient({ baseUrl: config.hubUrl, fetch: io.fetch });
  const probes = createProbes({ client, bridgeDir: config.bridgeDir, sleep, ps: io.ps });
  const readdirSync = filteredReaddir(config.sessionsDir, config.sessionsOnlyPrefix);
  const prefix = envPrefix(config);
  const spawn = io.spawn ?? nodeSpawn;
  const watchStore = createWatchStore(config.dispatcherHome);
  // The front-only environment: the self-consistency-guard is turned off for the
  // front by pointing its SCG_HOME at a dispatcher-owned dir whose scg-mode is
  // "off" (a missing scg-mode file reads as "on", so the file is written). Workers
  // are spawned without it. Knowledge of SCG stays here, not in the hub. Every
  // init-front (a kept front included) rewrites the file, so a manual edit to
  // "shadow" for diagnosis does not survive the supervisor's next init-front.
  const frontEnv = () => {
    const dir = join(config.dispatcherHome, "front-scg");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "scg-mode"), "off\n");
    return { SCG_HOME: dir };
  };
  const deps = {
    config,
    env,
    client,
    probes,
    now,
    sleep,
    pollMs: io.pollMs,
    deliverPollMs: io.deliverPollMs,
    reposRoot: config.reposRoot,
    workCwd: config.workCwd,
    reportCmd: `${prefix}node ${shQuote(DISPATCH_BIN)} report`,
    replyCmd: `${prefix}node ${shQuote(DISPATCH_BIN)} reply`,
    bootstrapText: bootstrapMessage({ skillPath: SKILL_PATH, dispatchBin: shQuote(DISPATCH_BIN), envPrefix: prefix }),
    readFront: () => readFront(config.dispatcherHome),
    writeFront: (front) => writeFront(config.dispatcherHome, front),
    readDiscovery: (id) => probes.readDiscovery(id),
    isDead: (id, { fileBase, hasFile } = {}) => isDead(id, probes, { gapMs, fileBase, hasFile }),
    claim: (id, observedRaw) => claimStaleDiscovery(id, { bridgeDir: config.bridgeDir, observedRaw, pidAlive, fs }),
    sessionFileExists: (id) => sessionFileExists(id, { sessionsRoot: config.sessionsDir, readdirSync }),
    findSessionFileById: (id) => findSessionFileById(id, config.sessionsDir, { readdirSync }),
    findDeadByLabel: (labels, excludeIds) => findDeadByLabel(labels, config.sessionsDir, { excludeIds, readdirSync }),
    dirExists: (p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    },
    lock: (fn) => {
      fs.mkdirSync(config.dispatcherHome, { recursive: true });
      return withLock(join(config.dispatcherHome, "dispatch.lock"), { now, sleep, ...io.lockOpts }, fn);
    },
    pid: io.pid ?? process.pid,
    newToken: io.newToken ?? randomUUID,
    pidAlive: io.pidAlive ?? pidAlive,
    procStart: io.procStart ?? procStart,
    procArgs: io.procArgs ?? procArgs,
    frontEnv,
    watchEnabled: config.watch,
    deliver: (sessionId, text, extra = {}) =>
      deliver({ client, sessionId, text, now, sleep, pollMs: io.deliverPollMs, ...extra, token: extra.token ?? deps.newToken() }),
    /** Hand a queued delivery to a detached confirmer (own process group: the bash tool's tree kill does not reach it). */
    spawnConfirmer: (state, { notifyFront, frontId = null, bootstrapFront }) => {
      const dir = join(config.dispatcherHome, "confirm");
      fs.mkdirSync(dir, { recursive: true });
      const file = join(dir, `${state.token}.json`);
      fs.writeFileSync(file, JSON.stringify({ state, notifyFront, frontId, ...(bootstrapFront ? { bootstrapFront } : {}) }));
      let pid;
      try {
        const child = spawn(process.execPath, [DISPATCH_BIN, "_confirm", state.token, file], { detached: true, stdio: "ignore", env });
        child.on?.("error", () => {});
        child.unref();
        pid = child.pid;
      } finally {
        // No pid: no confirmer will ever read (and remove) this handoff.
        if (!Number.isInteger(pid)) fs.rmSync(file, { force: true });
      }
      return pid;
    },
    /** The detached watcher (own process group, like the confirmer). A spawn error surfaces as no pid. */
    spawnWatcher: (workerId) => {
      const child = spawn(process.execPath, [DISPATCH_BIN, "_watch", workerId], { detached: true, stdio: "ignore", env });
      child.on?.("error", () => {});
      child.unref?.();
      return child.pid;
    },
  };
  /** Watch-file deps (watch-file.js): the store, its per-worker lock and the staleness probes. */
  deps.wf = {
    store: watchStore,
    lock: (workerId, fn) => {
      fs.mkdirSync(watchDir(config.dispatcherHome), { recursive: true });
      return withLock(watchLockPath(config.dispatcherHome, workerId), { now, sleep, ...WATCH_LOCK, ...io.watchLockOpts }, fn);
    },
    now,
    pidAlive: deps.pidAlive,
    procStart: deps.procStart,
    startGraceMs: config.watchStartGraceMs,
    maxMs: config.watchMaxMs,
    spawnWatcher: deps.spawnWatcher,
  };
  deps.ensureWatcher = (args) => joinWatch(deps.wf, args);
  deps.registerReport = io.registerReport ?? ((args) => joinReport(deps.wf, args));
  deps.settleWatch = (args) => settleWatch(deps.wf, args);
  return deps;
}

/**
 * The detached confirmer: read and remove its handoff file, watch, notify the
 * front on a loss; for a queued init-front bootstrap (`bootstrapFront`), mark
 * that front bootstrapped once the token is confirmed.
 */
export async function runConfirm(token, file, deps) {
  // Only ever read or delete the handoff file spawnConfirmer wrote for this token.
  if (!TOKEN_RE.test(token)) return { exitCode: 2, out: { error: "usage", message: `not a token: ${token}` } };
  if (resolve(file) !== resolve(join(deps.config.dispatcherHome, "confirm", `${token}.json`))) {
    return { exitCode: 2, out: { error: "usage", message: `not the handoff file of token ${token}: ${file}` } };
  }
  let handoff;
  try {
    handoff = JSON.parse(fs.readFileSync(file, "utf8"));
  } finally {
    fs.rmSync(file, { force: true });
  }
  const { state, notifyFront, frontId, bootstrapFront } = handoff;
  if (state?.token !== token) return { exitCode: 2, out: { error: "usage", message: "handoff token mismatch" } };
  const id = state.sessionId;
  const result = await runConfirmer(state, {
    client: deps.client,
    now: deps.now,
    sleep: deps.sleep,
    pollMs: deps.deliverPollMs,
    maxMs: deps.config.confirmerMaxMs,
    // Absent from the hub list is transitioning (a reload gap); only the liveness rule's verdict ends the watch.
    isGone: async () => !(await deps.probes.listedInHub(id)) && (await deps.isDead(id, sessionFile(deps, id))).dead,
    // The lost notice goes to the front recorded at send time, never to a later front.json.
    notify:
      notifyFront && frontId && frontId !== id
        ? async (r) => {
            // A live watcher holding this token for this front owns a still-busy worker until its own cap (impl-plan-watch.md 9b).
            if (r.reason === "cap" && watcherOwns(deps.wf, id, token, frontId)) return null;
            return deps.deliver(frontId, lostNotice(state, r.reason), { maxAttempts: 2 });
          }
        : undefined,
  });
  try {
    await recordConfirmerOutcome(deps.wf, id, token, confirmerOutcome(result));
  } catch {}
  // A queued init-front bootstrap (handoff.bootstrapFront): confirmed means that front is bootstrapped.
  if (result.delivered === "confirmed" && typeof bootstrapFront === "string") {
    try {
      result.bootstrapMarked = await markBootstrapped(deps, bootstrapFront);
    } catch {}
  }
  return { exitCode: 0, out: result };
}

/**
 * The detached watcher. Touches only `watch/<workerId>.json` (path derived
 * from the validated id): it must exist and name this pid or none (then it is
 * claimed), else exit 2 with nothing changed. The file is deleted only by the
 * watcher's own exit decision under the lock, never on read.
 */
export async function runWatch(workerId, deps) {
  if (!SESSION_ID_RE.test(workerId)) return { exitCode: 2, out: { error: "usage", message: `not a session id: ${workerId}` } };
  // The only file it touches; derived from the validated id, so it is always join(home, "watch", `${id}.json`).
  const file = watchFilePath(deps.config.dispatcherHome, workerId);
  const claim = await claimWatch(deps.wf, workerId, deps.pid, deps.procStart(deps.pid));
  if (claim !== "claimed") return { exitCode: 2, out: { error: "usage", message: `watch file ${claim}: ${file}` } };
  const c = deps.config;
  const out = await runWatcher({
    workerId,
    pid: deps.pid,
    client: deps.client,
    now: deps.now,
    sleep: deps.sleep,
    wf: deps.wf,
    pidAlive: deps.pidAlive,
    procStart: deps.procStart,
    procArgs: deps.procArgs,
    isDead: async (id) => (await deps.isDead(id, sessionFile(deps, id))).dead,
    newToken: deps.newToken,
    replyCmd: deps.replyCmd,
    cfg: {
      pollMs: c.watchPollMs,
      settleMs: c.watchSettleMs,
      errorSettleMs: c.watchErrorSettleMs,
      historyMax: c.watchHistoryMax,
      replyMaxChars: c.watchReplyMaxChars,
      scgStartMs: c.watchScgStartMs,
      scgWaitMs: c.watchScgWaitMs,
      frontGoneMs: c.watchFrontGoneMs,
    },
    // Busy front: the inline busy cap, then the usual confirmer hand-off (target = the front: no loss notice).
    notify: async (frontId, text, token) => {
      const r = await deliver({
        client: deps.client,
        sessionId: frontId,
        text,
        token,
        now: deps.now,
        sleep: deps.sleep,
        pollMs: deps.deliverPollMs,
        busyCapMs: BUSY_DEADLINE_MS,
        deadlineMs: Math.min(DELIVER_DEADLINE_MS, c.watchFrontGoneMs),
      });
      if (r.delivered === "queued") deps.spawnConfirmer(r.state, { notifyFront: false, frontId });
      return r;
    },
  });
  return { exitCode: 0, out };
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${err.message}`);
  }
}

async function dispatch(cmd, rest, deps) {
  if (cmd === "_confirm") {
    if (rest.length !== 2) throw new UsageError("_confirm <token> <handoff-file>");
    return runConfirm(rest[0], rest[1], deps);
  }
  if (cmd === "_watch") {
    if (rest.length !== 1) throw new UsageError("_watch <workerId>");
    return runWatch(rest[0], deps);
  }
  const options = OPTIONS[cmd];
  if (!options) throw new UsageError(`unknown command ${cmd ?? "(none)"}; use init-front, send, ls, label, reply or report`);
  let values;
  try {
    ({ values } = parseArgs({ args: rest, options, allowPositionals: false, strict: true }));
  } catch (err) {
    throw new UsageError(err.message);
  }
  if (cmd === "init-front") return runInitFront({ cwd: values.cwd, bootstrap: !values["no-bootstrap"], keptBootstrap: !values["no-kept-bootstrap"] }, deps);
  if (cmd === "ls") return runLs({ labels: values.label === undefined ? [] : labelsArg(values.label) }, deps);
  if (cmd === "label") {
    if (!values.session || !SESSION_ID_RE.test(values.session)) throw new UsageError("label needs --session <session id>");
    const add = values.add === undefined ? [] : labelsArg(values.add);
    const remove = values.remove === undefined ? [] : labelsArg(values.remove);
    if (!add.length && !remove.length) throw new UsageError("label needs --add or --remove with at least one label");
    const both = add.filter((l) => remove.includes(l));
    if (both.length) throw new UsageError(`in both --add and --remove: ${both.join(", ")}`);
    return runLabel({ session: values.session, add, remove, force: !!values.force }, deps);
  }
  if (cmd === "reply") {
    if (!values.session || !SESSION_ID_RE.test(values.session)) throw new UsageError("reply needs --session <session id>");
    if (!values.since || !SINCE_RE.test(values.since)) throw new UsageError("reply needs --since <dispatch token>");
    if (values.turns !== undefined && !/^[1-9]\d*$/.test(values.turns)) throw new UsageError(`not a positive integer: --turns ${values.turns}`);
    if (values.after !== undefined && !/^\d+$/.test(values.after)) throw new UsageError(`not a non-negative integer: --after ${values.after}`);
    if (values.index !== undefined && !/^\d+$/.test(values.index)) throw new UsageError(`not a non-negative integer: --index ${values.index}`);
    return runReply({ session: values.session, since: values.since, index: values.index === undefined ? undefined : Number(values.index), turns: values.turns === undefined ? Infinity : Number(values.turns), after: values.after === undefined ? undefined : Number(values.after) }, { client: deps.client, historyMax: deps.config.watchHistoryMax, newToken: deps.newToken });
  }
  if (cmd === "send") {
    if ((values.message === undefined) === (values["message-file"] === undefined)) throw new UsageError("send needs exactly one of --message or --message-file");
    // The id becomes part of discovery and session file paths.
    if (values.session !== undefined && !SESSION_ID_RE.test(values.session)) throw new UsageError(`not a session id: ${values.session}`);
    const message = values.message ?? readText(values["message-file"]);
    if (!message.trim()) throw new UsageError("empty message");
    const explicitLabels = values.labels !== undefined;
    const labels = explicitLabels ? labelsArg(values.labels) : extractLabels(message);
    // Unlabeled workers are told apart only by their title; follow-ups to them need --session.
    if (!labels.length && values.session === undefined && !values.title?.trim()) throw new UsageError("send without a label or --session needs --title");
    return runSend(
      { labels, explicitLabels, session: values.session, cwd: values.cwd, title: values.title, message, preamble: !values["no-preamble"], watch: !values["no-watch"] },
      { ...deps, deliver: (id, text, extra) => deps.deliver(id, text, { busyCapMs: BUSY_DEADLINE_MS, ...extra }) },
    );
  }
  if (values.summary !== undefined && values["summary-file"] !== undefined) throw new UsageError("use --summary or --summary-file, not both");
  const summary = values.summary ?? (values["summary-file"] === undefined ? undefined : readText(values["summary-file"]));
  if (!summary && !values["needs-you"]) throw new UsageError("report needs --summary, --summary-file or --needs-you");
  return runReport({ needsYou: values["needs-you"], labels: values.label === undefined ? [] : labelsArg(values.label), summary }, deps);
}

/**
 * @param {string[]} argv — arguments after the script
 * @param {object} [io] — env, stdout(write), and test overrides (now, sleep, fetch, ps, spawn, gapMs, pollMs, lockOpts, newToken,
 *   pid, pidAlive, procStart, procArgs, watchLockOpts)
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const write = io.stdout ?? ((s) => process.stdout.write(s));
  const print = (obj) => write(`${JSON.stringify(obj)}\n`);
  const [cmd, ...rest] = argv;
  try {
    const deps = buildDeps(env, io);
    const { exitCode, out } = await dispatch(cmd, rest, deps);
    if (cmd !== "_confirm" && cmd !== "_watch") {
      if (typeof out.raw === "string") write(`${out.raw}\n`);
      else print(out);
    }
    return exitCode;
  } catch (err) {
    if (err instanceof UsageError || (err instanceof DispatchError && err.code === "usage")) {
      print({ error: "usage", message: err.extra?.message ?? err.message });
      return 2;
    }
    if (err instanceof DispatchError) print({ error: err.code, ...err.extra });
    else if (err instanceof LockError || err instanceof StateError) print({ error: err.code });
    else if (err instanceof HubError) print({ error: "hub_unavailable", message: err.message });
    else print({ error: "internal", message: String(err?.message ?? err) });
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
