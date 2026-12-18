/**
 * Environment variables (all optional) and their defaults, shared by the CLI
 * and the 8729 server (including its front supervisor).
 */

import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DELIVER_DEADLINE_MS } from "./deliver.js";
import { SUPERVISE_BOOTSTRAP_MAX, SUPERVISE_CREATE_MAX, SUPERVISE_MISS_TICKS, SUPERVISE_POLL_MS } from "./supervisor.js";
import {
  WATCH_ERROR_SETTLE_MS,
  WATCH_HISTORY_MAX,
  WATCH_MAX_MS,
  WATCH_POLL_MS,
  WATCH_REPLY_MAX_CHARS,
  WATCH_SCG_START_MS,
  WATCH_SCG_WAIT_MS,
  WATCH_SETTLE_MS,
  WATCH_START_GRACE_MS,
} from "./watch.js";

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DISPATCH_BIN = join(PKG_DIR, "bin", "dispatch.js");
export const SKILL_PATH = join(PKG_DIR, "skill", "SKILL.md");

export const DEFAULT_HUB_URL = "http://127.0.0.1:8730";

/** @param {Record<string, string|undefined>} env */
export function loadConfig(env = process.env) {
  const home = env.HOME || homedir();
  const defaultDispatcherHome = join(home, ".pi", "agent", "dispatcher");
  const positive = (v, dflt) => (/^[1-9]\d*$/.test(v ?? "") ? Number(v) : dflt);
  // A non-negative integer; 0 is a real value here (watchScgStartMs 0 = no start window).
  const nonNegative = (v, dflt) => (/^(0|[1-9]\d*)$/.test(v ?? "") ? Number(v) : dflt);
  // A positive integer inside [min, max]; anything else (unset, NaN, 0, negative, out of range) is the default.
  const bounded = (v, dflt, min, max) => {
    const n = positive(v, dflt);
    return n >= min && n <= max ? n : dflt;
  };
  return {
    hubUrl: env.PI_HUB_URL || DEFAULT_HUB_URL,
    dispatcherHome: env.PI_DISPATCHER_HOME || defaultDispatcherHome,
    defaultDispatcherHome,
    port: positive(env.PI_DISPATCHER_PORT, 8729),
    // Loopback by default (unlike the hub): this proxies a session that runs commands.
    host: env.PI_DISPATCHER_HOST || "127.0.0.1",
    sessionsDir: env.PI_DISPATCHER_SESSIONS_DIR || join(home, ".pi", "agent", "sessions"),
    sessionsOnlyPrefix: env.PI_DISPATCHER_SESSIONS_ONLY_PREFIX || "",
    workCwd: env.PI_DISPATCHER_WORK_CWD || join(home, "Workdir", "Codebase", "service"),
    reposRoot: env.PI_DISPATCHER_REPOS_ROOT || join(home, "Workdir", "Codebase"),
    bridgeDir: env.PI_BRIDGE_DIR || join(home, ".pi", "agent", "extensions", "pi-webui-extension", "data"),
    confirmerMaxMs: positive(env.PI_DISPATCHER_CONFIRMER_MAX_MS, 1800000),
    // The worker watcher (impl-plan-watch.md); PI_DISPATCHER_WATCH=0 turns it off.
    watch: env.PI_DISPATCHER_WATCH !== "0",
    watchPollMs: positive(env.PI_DISPATCHER_WATCH_POLL_MS, WATCH_POLL_MS),
    watchSettleMs: positive(env.PI_DISPATCHER_WATCH_SETTLE_MS, WATCH_SETTLE_MS),
    watchErrorSettleMs: positive(env.PI_DISPATCHER_WATCH_ERROR_SETTLE_MS, WATCH_ERROR_SETTLE_MS),
    watchMaxMs: positive(env.PI_DISPATCHER_WATCH_MAX_MS, WATCH_MAX_MS),
    watchStartGraceMs: positive(env.PI_DISPATCHER_WATCH_START_GRACE_MS, WATCH_START_GRACE_MS),
    watchHistoryMax: positive(env.PI_DISPATCHER_WATCH_HISTORY_MAX, WATCH_HISTORY_MAX),
    watchReplyMaxChars: positive(env.PI_DISPATCHER_WATCH_REPLY_MAX_CHARS, WATCH_REPLY_MAX_CHARS),
    // The worker's self-consistency-guard check the watcher waits out before the idle notice.
    watchScgStartMs: nonNegative(env.PI_DISPATCHER_WATCH_SCG_START_MS, WATCH_SCG_START_MS),
    watchScgWaitMs: positive(env.PI_DISPATCHER_WATCH_SCG_WAIT_MS, WATCH_SCG_WAIT_MS),
    // Bounds the watcher's own notice deliveries too; send's inline deadline is unchanged.
    watchFrontGoneMs: positive(env.PI_DISPATCHER_WATCH_FRONT_GONE_MS, DELIVER_DEADLINE_MS),
    // The server's front supervisor (impl-plan-supervisor.md); PI_DISPATCHER_SUPERVISE=0 turns it off.
    supervise: env.PI_DISPATCHER_SUPERVISE !== "0",
    supervisePollMs: bounded(env.PI_DISPATCHER_SUPERVISE_POLL_MS, SUPERVISE_POLL_MS, 1000, 3600000),
    superviseMissTicks: bounded(env.PI_DISPATCHER_SUPERVISE_MISS_TICKS, SUPERVISE_MISS_TICKS, 1, 100),
    superviseBootstrapMax: bounded(env.PI_DISPATCHER_SUPERVISE_BOOTSTRAP_MAX, SUPERVISE_BOOTSTRAP_MAX, 1, 100),
    superviseCreateMax: bounded(env.PI_DISPATCHER_SUPERVISE_CREATE_MAX, SUPERVISE_CREATE_MAX, 1, 100),
    // One log line per tick (the e2e counts them); off by default.
    superviseLogTicks: env.PI_DISPATCHER_SUPERVISE_LOG_TICKS === "1",
    // --cwd of the supervisor's init-front, absolute (against the daemon's cwd); unset: the hub's default cwd.
    frontCwd: env.PI_DISPATCHER_FRONT_CWD ? resolve(env.PI_DISPATCHER_FRONT_CWD) : null,
  };
}
