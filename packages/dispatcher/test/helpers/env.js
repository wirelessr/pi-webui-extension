/**
 * An isolated CLI environment for in-process `main()` runs: a fake hub, temp
 * state / bridge / sessions / repos dirs, a fake clock, an injected process
 * table and a recording `spawn`. Nothing reads the user's real session files,
 * discovery dir or hub.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../bin/dispatch.js";
import { fakeClock, startFakeHub } from "./fake-hub.js";

export const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

export async function setupEnv() {
  const hub = await startFakeHub();
  const base = mkdtempSync(join(tmpdir(), "disp-env-"));
  const d = {
    home: join(base, "disp"),
    bridge: join(base, "bridge"),
    sessions: join(base, "sessions"),
    repos: join(base, "repos"),
    work: join(base, "work"),
  };
  for (const p of [d.bridge, d.sessions, d.repos, d.work]) mkdirSync(p, { recursive: true });
  const env = {
    HOME: base,
    PI_HUB_URL: hub.url,
    PI_DISPATCHER_HOME: d.home,
    PI_BRIDGE_DIR: d.bridge,
    PI_DISPATCHER_SESSIONS_DIR: d.sessions,
    PI_DISPATCHER_WORK_CWD: d.work,
    PI_DISPATCHER_REPOS_ROOT: d.repos,
  };
  const clock = fakeClock(Date.now());
  const spawned = [];
  let tokens = 0;
  const e = {
    hub,
    base,
    ...d,
    env,
    clock,
    spawned,
    psRows: [],
    io: null,
    async run(...argv) {
      let out = "";
      const code = await main(argv, { ...e.io, stdout: (s) => (out += s) });
      return { code, out: out ? JSON.parse(out) : null };
    },
    /** A session file `<project>/<ts>_<fileUuid>.jsonl` whose first line names `id`. */
    writeSession(id, names, { cwd = d.work, project = "--work--", fileUuid = id, extra = "" } = {}) {
      mkdirSync(join(d.sessions, project), { recursive: true });
      const file = join(d.sessions, project, `2026-12-16T00-00-00-000Z_${fileUuid}.jsonl`);
      const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: "t", cwd })];
      for (const name of [].concat(names)) lines.push(JSON.stringify({ type: "session_info", id: "x", name }), JSON.stringify({ type: "message", message: { role: "user", content: "m" } }));
      writeFileSync(file, `${lines.join("\n")}\n${extra}`);
      return file;
    },
    writeDiscovery(id, fields = {}) {
      const raw = JSON.stringify({ sessionId: id, port: 1, pid: deadPid(), piPid: deadPid(), startedAt: 1, ...fields });
      writeFileSync(join(d.bridge, `${id}.json`), raw);
      return raw;
    },
    writeFront(sessionId) {
      mkdirSync(d.home, { recursive: true });
      writeFileSync(join(d.home, "front.json"), JSON.stringify({ sessionId }));
    },
    async close() {
      await hub.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
  e.io = {
    env,
    now: clock.now,
    sleep: clock.sleep,
    ps: () => e.psRows,
    spawn: (cmd, args, opts) => {
      const child = { pid: 4242 + spawned.length, unref: () => (child.unrefd = true), cmd, args, opts };
      spawned.push(child);
      return child;
    },
    newToken: () => `tok-${++tokens}`,
  };
  return e;
}

/**
 * The hub's reload wrapper for the session file `<ts>_<fileUuid>.jsonl` in one
 * of its phases (Phase 0 P4 `p4-ps-C-reload-gap.txt`, `p4-reload-members.out`):
 * `sleep` (zsh + sleep 1), `node` (tail, node, sed) or `pi` (tail, pi, sed).
 */
export function reloadWrapperRows(fileUuid, phase, pgid = 7100) {
  const path = `/Users/u/.pi/agent/sessions/--work--/2026-12-16T00-00-00-000Z_${fileUuid}.jsonl`;
  const zsh = {
    pid: pgid,
    ppid: 1,
    pgid,
    comm: "zsh",
    args: `zsh -c setopt no_multios clobber; sleep 1 && tail -f /dev/null | PI_HTTP_PORT=18801 pi --mode rpc --name 'dispatcher' --session '${path}' 2>&1 1>/dev/null | sed -u "s/^/[18801] /" >> '/tmp/bridge.log'`,
  };
  const member = (n, comm, args) => ({ pid: pgid + n, ppid: pgid, pgid, comm, args });
  if (phase === "sleep") return [zsh, member(1, "sleep", "sleep 1")];
  const pi = phase === "node" ? member(2, "node", "node /usr/local/bin/pi --mode rpc") : member(2, "pi", "pi");
  return [zsh, member(1, "tail", "tail -f /dev/null"), pi, member(3, "sed", "sed -u s/^/[18801] /")];
}

/** A live session wrapper for `id` in the injected process table (zsh + pi). */
export function wrapperRows(id, pgid = 7000) {
  return [
    { pid: pgid, ppid: 1, pgid, comm: "zsh", args: `zsh -c setopt no_multios clobber; tail -f /dev/null | pi --mode rpc --session '${id}' 2>&1 1>/dev/null | sed` },
    { pid: pgid + 1, ppid: pgid, pgid, comm: "pi", args: "pi" },
  ];
}
