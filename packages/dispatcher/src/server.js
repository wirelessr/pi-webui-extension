/**
 * pi-dispatcher server: the single dispatcher window on PI_DISPATCHER_PORT
 * (default 8729, loopback), a reverse proxy to the front session's bridge UI
 * (see proxy.js). The proxy never creates a session. The daemon (startDaemon,
 * what bin/serve.js runs) also starts the front supervisor (supervisor.js),
 * which keeps the front alive by running the CLI's `init-front` as a child
 * (PI_DISPATCHER_SUPERVISE=0 turns it off). Import-safe: it only listens
 * through startServer() / startDaemon(); bin/serve.js is the entry point.
 */

import { execFile as nodeExecFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { sessionFileExists } from "@wirelessr/pi-webui-components/session-spawn.js";
import { DISPATCH_BIN, loadConfig } from "./config.js";
import { createHubClient } from "./hub-client.js";
import { procArgs, procStart } from "./probes.js";
import { createProxy } from "./proxy.js";
import { filteredReaddir, findSessionFileById } from "./scan.js";
import { readFront } from "./state.js";
import { createSupervisor, initFrontRunner } from "./supervisor.js";

/**
 * @param {object} [o]
 * @param {ReturnType<typeof loadConfig>} [o.config]
 * @returns {Promise<import("node:http").Server>} listening
 */
export function startServer({ config = loadConfig() } = {}) {
  const client = createHubClient({ baseUrl: config.hubUrl, timeoutMs: 3000 });
  const handle = createProxy({
    hubUrl: config.hubUrl,
    readFront: () => readFront(config.dispatcherHome),
    listSessions: () => client.listSessions(),
  });
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "proxy_failed" }));
    });
  });
  // SSE streams stay open for a whole turn: no request or idle timeout.
  server.requestTimeout = 0;
  server.timeout = 0;
  return new Promise((resolve) => server.listen(config.port, config.host, () => resolve(server)));
}

/**
 * The server, then (unless config.supervise is false) the front supervisor.
 * @param {object} [o]
 * @param {ReturnType<typeof loadConfig>} [o.config]
 * @param {Record<string, string|undefined>} [o.env] — the init-front child's environment (the CLI's)
 * @param {object} [o.io] — test overrides: execFile, now, sleep(ms, signal), log(line)
 * @returns {Promise<{server: import("node:http").Server, supervisor: ReturnType<typeof createSupervisor>|null}>}
 */
export async function startDaemon({ config = loadConfig(), env = process.env, io = {} } = {}) {
  const server = await startServer({ config });
  if (!config.supervise) return { server, supervisor: null };
  const client = createHubClient({ baseUrl: config.hubUrl, timeoutMs: 3000 });
  const readdirSync = filteredReaddir(config.sessionsDir, config.sessionsOnlyPrefix);
  const supervisor = createSupervisor(
    {
      listSessions: () => client.listSessions(),
      readFront: () => readFront(config.dispatcherHome),
      hasSessionFile: (id) =>
        sessionFileExists(id, { sessionsRoot: config.sessionsDir, readdirSync }) || !!findSessionFileById(id, config.sessionsDir, { readdirSync }),
      runInitFront: initFrontRunner({
        execFile: io.execFile ?? nodeExecFile,
        mkdir: mkdirSync,
        nodePath: process.execPath,
        dispatchBin: DISPATCH_BIN,
        dispatcherHome: config.dispatcherHome,
        frontCwd: config.frontCwd,
        env,
      }),
      procStart: (pid) => procStart(pid),
      procArgs: (pid) => procArgs(pid),
      now: io.now ?? Date.now,
      sleep: io.sleep ?? ((ms, signal) => delay(ms, undefined, { signal })),
      log: io.log ?? ((line) => console.log(`[dispatcher] supervisor: ${line}`)),
    },
    {
      pollMs: config.supervisePollMs,
      missTicks: config.superviseMissTicks,
      bootstrapMax: config.superviseBootstrapMax,
      createMax: config.superviseCreateMax,
      logTicks: config.superviseLogTicks,
    },
  );
  supervisor.start();
  return { server, supervisor };
}
