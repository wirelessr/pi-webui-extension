/**
 * Real probes for liveness.js: discovery files in PI_BRIDGE_DIR, the hub's
 * session list, `kill(pid, 0)` and one `ps` read. Not gated (IO); the
 * decisions over their results are in liveness.js.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hasLiveWrapper, parsePs } from "./liveness.js";

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Process table rows (two `ps` reads joined by pid). */
export function readPs({ exec = execFileSync } = {}) {
  const run = (fmt) => exec("ps", ["-axo", fmt], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return parsePs(run("pid=,ppid=,pgid=,comm="), run("pid=,args="));
}

function psField(pid, fmt, exec) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    return String(exec("ps", ["-o", fmt, "-p", String(pid)], { encoding: "utf8" })).trim() || null;
  } catch {
    return null;
  }
}

/** Start time as `ps -o lstart=` prints it (with the pid, it identifies a process across pid reuse), or null when not running. */
export const procStart = (pid, { exec = execFileSync } = {}) => psField(pid, "lstart=", exec);

/** argv as `ps -o args=` prints it, or null when not running. */
export const procArgs = (pid, { exec = execFileSync } = {}) => psField(pid, "args=", exec);

/**
 * @param {object} o
 * @param {{listSessions: () => Promise<Array<{sessionId: string}>>}} o.client
 * @param {string} o.bridgeDir
 * @param {(ms: number) => Promise<void>} o.sleep
 * @param {number} [o.selfPid]
 * @param {() => Array} [o.ps] — process rows (default: readPs)
 */
export function createProbes({ client, bridgeDir, sleep, selfPid = process.pid, ps = () => readPs() }) {
  return {
    sleep,
    pidAlive,
    async listedInHub(id) {
      // A hub that cannot answer says nothing about the session: not alive by this clause.
      try {
        return (await client.listSessions()).some((s) => s.sessionId === id);
      } catch {
        return false;
      }
    },
    readDiscovery(id) {
      let raw;
      try {
        raw = readFileSync(join(bridgeDir, `${id}.json`), "utf8");
      } catch {
        return { state: "absent" };
      }
      try {
        return { state: "ok", raw, data: JSON.parse(raw) };
      } catch {
        return { state: "unparsable", raw };
      }
    },
    recoveringExists: (id) => existsSync(join(bridgeDir, `${id}.json.recovering`)),
    processWithId(id, fileBase, hasFile) {
      try {
        return hasLiveWrapper(ps(), { id, fileBase, hasFile, selfPid });
      } catch {
        // Cannot read the process table: assume a wrapper may exist (never declare dead on no evidence).
        return true;
      }
    },
  };
}
