/**
 * Shared session spawn / resolve primitives — the single source of truth used
 * by BOTH the in-process extension and the standalone hub. These were once
 * copy-pasted into each package, which let the same bug live in two places
 * (a filename-vs-id mismatch in findSessionCwd). Keep them here only.
 *
 * Node-safe: this module touches the filesystem and is imported in Node by the
 * extension and hub. It is never loaded by browser code.
 */

import { accessSync, constants as fsConstants, existsSync as fsExistsSync, readdirSync as fsReaddirSync, readFileSync as fsReadFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

// Single-quote a value for sh: nothing inside '...' is expanded ($, `, \ are
// literal), and an embedded ' is closed, escaped and reopened. Display names
// (cron job names come from a hand-edited file), session ids (request bodies,
// discovery files), session paths and log paths (BRIDGE_DIR from the
// environment) must all reach the shell this way, never as double-quoted source.
export function shQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function isExecutableFile(path) {
  try {
    accessSync(path, fsConstants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * argv to run a session command string (the build*Command strings below)
 * through the user's shell: `zsh -c` when zsh is on PATH, else `sh -c`. A
 * non-interactive `zsh -c` reads ~/.zshenv, so every spawned session (and
 * everything it later spawns) gets the user's current environment instead of
 * the spawning process's snapshot (the hub's pm2 env).
 *
 * zsh needs `setopt no_multios clobber` first. With MULTIOS (zsh's default)
 * the commands' `2>&1 1>/dev/null | sed` sends pi's stdout to /dev/null AND the
 * pipe, so the whole RPC event stream (conversation, tool output) would land in
 * the log. With NOCLOBBER, `>> log` fails while the log does not exist yet, so
 * sed never starts and pi's stderr goes to a broken pipe. It is a prefix of the
 * -c string, so it runs after ~/.zshenv and wins over whatever that file sets.
 *
 * ~/.zshenv must hold env exports only: no alias, function, cd or setopt. An
 * alias or function changes what the builder commands run, and a cd changes
 * the cwd, which is load-bearing for resume. Its exports also override the env
 * the spawner passes, so PI_BRIDGE_DIR must not be set there, and an exported
 * PI_HTTP_PORT would make every spawned/opened/forked session claim the same
 * port (reload is unaffected: it sets `PI_HTTP_PORT=${port} pi` inline).
 * @param {string} cmd
 * @param {object} [deps] — injectable for testing
 * @param {string} [deps.pathEnv] — PATH to search (default process.env.PATH)
 * @param {(path: string) => boolean} [deps.isExecutable]
 * @returns {string[]} argv, executable first
 */
export function sessionShellArgv(cmd, deps = {}) {
  const { pathEnv = process.env.PATH ?? "", isExecutable = isExecutableFile } = deps;
  const hasZsh = pathEnv.split(delimiter).some((dir) => dir && isExecutable(join(dir, "zsh")));
  return hasZsh ? ["zsh", "-c", `setopt no_multios clobber; ${cmd}`] : ["sh", "-c", cmd];
}

const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;
/** Keys a per-session env must not set: the bridge wiring, and the marker itself. */
export const RESERVED_SESSION_ENV = new Set(["PI_BRIDGE_DIR", "PI_HTTP_PORT", "PI_HTTP_HOST", "PI_SESSION_SPAWN_ENV"]);
/** Names the keys a session's spawn env set (space separated), so its own children can drop them. */
export const SPAWN_ENV_MARKER = "PI_SESSION_SPAWN_ENV";

/**
 * Check an optional per-session env map (a plain object of string values, no
 * reserved keys). Returns the map (a copy) or null when it is malformed.
 * @param {unknown} raw
 * @returns {Record<string,string>|null}
 */
export function validateSessionEnv(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ENV_KEY.test(k) || RESERVED_SESSION_ENV.has(k) || typeof v !== "string") return null;
    out[k] = v;
  }
  return out;
}

/**
 * A child process env with the per-session keys of its parent removed: a session
 * spawned with a per-session env (`env K=V pi ...`, marked by SPAWN_ENV_MARKER)
 * must not hand those keys on to the sessions it spawns or recovers itself. The
 * keys are deleted, not restored to a value the parent had before: the spawner's
 * own env is the from-scratch environment for the child.
 * @param {Record<string,string|undefined>} sourceEnv
 */
export function stripSessionEnv(sourceEnv) {
  const out = { ...sourceEnv };
  const names = String(out[SPAWN_ENV_MARKER] ?? "")
    .split(" ")
    .filter(Boolean);
  for (const k of names) delete out[k];
  delete out[SPAWN_ENV_MARKER];
  return out;
}

/**
 * `env K=V ... K1 K2 ` prefix for the pi process of a session command, or ""
 * when `env` is empty. Values are shQuoted; keys must be plain, non-reserved
 * environment names; the marker names them so the session's own spawns drop
 * them. The prefix sits after the pipe, so it applies to pi only (not tail/sed),
 * and being a command it wins over whatever ~/.zshenv exports.
 * @param {Record<string,string>} [env]
 */
export function spawnEnvPrefix(env) {
  const entries = Object.entries(env ?? {});
  if (!entries.length) return "";
  const bad = validateSessionEnv(Object.fromEntries(entries));
  if (!bad) throw new Error(`invalid session env: ${entries.map(([k]) => k).join(", ")}`);
  const marker = `${SPAWN_ENV_MARKER}=${shQuote(entries.map(([k]) => k).join(" "))}`;
  return `env ${entries.map(([k, v]) => `${k}=${shQuote(v)}`).join(" ")} ${marker} `;
}

/**
 * Build the shell command string for spawning a brand-new pi session. POSIX
 * syntax; it runs through sessionShellArgv, so zsh executes it too (with
 * no_multios and clobber).
 * @param {object} opts
 * @param {string} opts.logFile — shared stderr log file path
 * @param {number} [opts.port] — port for the default log prefix (`[<port>]`)
 * @param {string} [opts.prefix] — explicit log-line prefix, overrides port
 * @param {Record<string,string>} [opts.env] — extra environment for this pi process only
 * @returns {string} shell command string
 */
export function buildSpawnCommand({ logFile, port, prefix, env }) {
  const p = prefix || (port != null ? `[${port}]` : "[new]");
  return `tail -f /dev/null | ${spawnEnvPrefix(env)}pi --mode rpc 2>&1 1>/dev/null | sed -u "s/^/${p} /" >> ${shQuote(logFile)}`;
}

/**
 * Build the shell command string for opening (resuming) an existing session
 * by ID. POSIX syntax; it runs through sessionShellArgv, so zsh executes it
 * too (with no_multios and clobber). The caller must spawn it from the session's original cwd (see
 * findSessionCwd) — pi refuses to resume from the wrong project directory.
 * @param {object} opts
 * @param {string} opts.sessionId — session UUID or path
 * @param {string} [opts.name] — optional display name
 * @param {string} opts.logFile — stderr log file path
 * @param {string} [opts.prefix] — log-line prefix (default `[new]`)
 * @param {Record<string,string>} [opts.env] — extra environment for this pi process only
 * @returns {string} shell command string
 */
export function buildOpenSessionCommand({ sessionId, name, logFile, prefix = "[new]", env }) {
  const nameArg = name ? ` --name ${shQuote(name)}` : "";
  return `tail -f /dev/null | ${spawnEnvPrefix(env)}pi --mode rpc${nameArg} --session ${shQuote(sessionId)} 2>&1 1>/dev/null | sed -u "s/^/${prefix} /" >> ${shQuote(logFile)}`;
}

/**
 * Build the shell command string for cloning a session. POSIX syntax; it runs
 * through sessionShellArgv, so zsh executes it too (with no_multios and
 * clobber). pi's `--fork` copies the session's history into a brand-new
 * session with its own id. Like resume, the
 * caller must spawn it from the source session's original cwd (fork reads the
 * project-bound session file; pi rejects the wrong project directory).
 * @param {object} opts
 * @param {string} opts.sessionId — source session UUID or path to fork
 * @param {string} [opts.name] — optional display name for the clone
 * @param {string} opts.logFile — stderr log file path
 * @param {string} [opts.prefix] — log-line prefix (default `[new]`)
 * @param {Record<string,string>} [opts.env] — extra environment for this pi process only
 * @returns {string} shell command string
 */
export function buildForkSessionCommand({ sessionId, name, logFile, prefix = "[new]", env }) {
  const nameArg = name ? ` --name ${shQuote(name)}` : "";
  return `tail -f /dev/null | ${spawnEnvPrefix(env)}pi --mode rpc${nameArg} --fork ${shQuote(sessionId)} 2>&1 1>/dev/null | sed -u "s/^/${prefix} /" >> ${shQuote(logFile)}`;
}

// zsh (not sh) so every run reads ~/.zshenv and gets credentials fresh from the
// user's env file instead of the hub's pm2 env snapshot. Everything variable is
// a positional parameter, never shell source. The wrapper removes the session's
// discovery file itself after pi exits (while the wrapper is still alive, so the
// extension's recoverStaleSessions never sees it as stale), then writes the
// exit code atomically.
const CRON_RUN_SCRIPT =
  '"$6" -p --session-id "$1" --name "$2" --model "$3" -- "$4" > "$5/out.log" 2>&1; rc=$?; rm -f "$PI_BRIDGE_DIR/$1.json"; echo $rc > "$5/exit.tmp" && mv "$5/exit.tmp" "$5/exit"';

/**
 * Build the argv for one cron run: `pi -p` under a zsh wrapper. Spawn it with
 * PI_BRIDGE_DIR in the env and the job's cwd. The prompt goes after `--` so a
 * leading `-` is a message; a leading `@` is still a file argument to pi, so
 * callers must reject such prompts.
 * @param {object} opts
 * @param {string} opts.sessionId — fresh session id (an existing id would be reopened)
 * @param {string} opts.name — session display name
 * @param {string} opts.model — pi `--model` pattern
 * @param {string} opts.prompt
 * @param {string} opts.runDir — receives out.log and exit
 * @param {string} [opts.piBin] — pi executable (default `pi`)
 * @returns {string[]} argv, executable first
 */
export function buildCronRunArgv({ sessionId, name, model, prompt, runDir, piBin = "pi" }) {
  return ["zsh", "-c", CRON_RUN_SCRIPT, "sh", sessionId, name, model, prompt, runDir, piBin];
}

/**
 * Whether a session file `*_<sessionId>.jsonl` exists under the sessions root.
 * Filename-only (readdir, no file reads): valid for sessions created with a
 * fresh `--session-id`, whose filename id is the canonical id. Unlike
 * findSessionCwd its miss path does not read every session file.
 * @param {string} sessionId
 * @param {object} [deps] — injectable fs + root for testing
 * @returns {boolean}
 */
export function sessionFileExists(sessionId, deps = {}) {
  return listSessionFileIds(deps).has(sessionId);
}

/**
 * Ids of every session file (`<timestamp>_<id>.jsonl`, id = text after the last
 * `_`) under the sessions root, from one readdir pass. Use it to answer many
 * sessionFileExists questions in a single request.
 * @param {object} [deps] — injectable fs + root for testing
 * @returns {Set<string>}
 */
export function listSessionFileIds(deps = {}) {
  const { sessionsRoot = join(homedir(), ".pi", "agent", "sessions"), readdirSync = fsReaddirSync } = deps;
  const ids = new Set();
  let dirs;
  try {
    dirs = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return ids;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    let files;
    try {
      files = readdirSync(join(sessionsRoot, dir.name));
    } catch {
      continue;
    }
    for (const f of files) {
      const sep = f.lastIndexOf("_");
      if (sep >= 0 && f.endsWith(".jsonl")) ids.add(f.slice(sep + 1, -".jsonl".length));
    }
  }
  return ids;
}

/**
 * Resolve an existing session's original working directory from its pi session
 * log. Essential for resume: pi refuses to resume a session launched from the
 * wrong directory ("Session found in different project"), so a bad cwd makes
 * open silently fail.
 *
 * pi's canonical session id is the first-line `"id"` field, which can DIFFER
 * from the uuid embedded in the filename for resumed/forked sessions. So the
 * cheap filename match is only a fast path; the authoritative match is on the
 * first-line id.
 *
 * @param {string} sessionId — the canonical session id (what pi/discovery use)
 * @param {object} [deps] — injectable fs + root for testing
 * @returns {string|undefined} the session's cwd, or undefined if not found
 */
export function findSessionCwd(sessionId, deps = {}) {
  const {
    sessionsRoot = join(homedir(), ".pi", "agent", "sessions"),
    existsSync = fsExistsSync,
    readdirSync = fsReaddirSync,
    readFileSync = fsReadFileSync,
  } = deps;

  if (!existsSync(sessionsRoot)) return undefined;

  const metaOf = (fp) => {
    try {
      return JSON.parse(readFileSync(fp, "utf-8").split("\n", 1)[0]);
    } catch {
      return null;
    }
  };

  const scan = [];
  try {
    for (const dir of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const dirPath = join(sessionsRoot, dir.name);
      let files;
      try {
        files = readdirSync(dirPath);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith(".jsonl")) continue;
        const fp = join(dirPath, f);
        // Fast path: the filename embeds the id (fresh sessions).
        if (f.includes(sessionId)) {
          const meta = metaOf(fp);
          if (meta?.cwd) return meta.cwd;
        } else {
          scan.push(fp);
        }
      }
    }
    // Authoritative pass: match the first-line session id (catches
    // resumed/forked sessions whose filename uuid differs from their id).
    for (const fp of scan) {
      const meta = metaOf(fp);
      if (meta?.id === sessionId && meta.cwd) return meta.cwd;
    }
  } catch {}
  return undefined;
}
