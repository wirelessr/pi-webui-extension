/**
 * Dead-session lookup over pi's session files (Phase 0 P6).
 *
 * The latest name of a session is its last `{"type":"session_info",...}` line,
 * which can sit anywhere in the file (a mid-file rename is common), so the
 * whole file is streamed: 1 MiB chunks, `Buffer.indexOf` of the marker, and
 * only marker lines are parsed. The marker cannot occur inside a JSON string
 * (its quotes would be escaped), so a hit at a line start is a real entry.
 * Measured over 900 files / 1.57 GB: 1.1 s cold, 0.5 s warm for a miss.
 * The canonical session id is the first line's `id`, not the filename uuid.
 */

import { closeSync, readdirSync as fsReaddirSync, statSync as fsStatSync, openSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { nameHasAll } from "./labels.js";

export const CHUNK_BYTES = 1 << 20;
const MARK = Buffer.from('{"type":"session_info"');
const NL = 0x0a;
const HEAD_MAX = 1 << 16;

/**
 * readdirSync that only lists project dirs whose name starts with `prefix`
 * when reading `root` itself (PI_DISPATCHER_SESSIONS_ONLY_PREFIX). Inner
 * directories are listed unfiltered. No prefix: the plain readdirSync.
 */
export function filteredReaddir(root, prefix, readdirSync = fsReaddirSync) {
  if (!prefix) return readdirSync;
  return (dir, opts) => {
    const entries = readdirSync(dir, opts);
    if (dir !== root) return entries;
    return entries.filter((e) => (typeof e === "string" ? e : e.name).startsWith(prefix));
  };
}

/** Every `<root>/<project>/*.jsonl` path (two levels). */
export function listSessionFiles(root, { readdirSync = fsReaddirSync } = {}) {
  const out = [];
  let dirs;
  try {
    dirs = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let files;
    try {
      files = readdirSync(join(root, d.name));
    } catch {
      continue;
    }
    for (const f of files) if (f.endsWith(".jsonl")) out.push(join(root, d.name, f));
  }
  return out;
}

function parseLine(buf) {
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

// pi takes the latest session_info, an empty name being an explicit clear.
const infoName = (entry) => (typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : null);

/**
 * Header (`id`, `cwd` of the first-line `session` entry) and latest name of a
 * session file, streaming it in chunks. null when the file is unreadable or
 * does not start with a session header.
 * @param {string} file
 * @param {object} [opts]
 * @param {number} [opts.chunkBytes]
 * @param {boolean} [opts.headOnly] — stop after the header (id lookup)
 * @returns {{id: string, cwd: string|null, name: string|null}|null}
 */
export function readSessionMeta(file, { chunkBytes = CHUNK_BYTES, headOnly = false } = {}) {
  let fd;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  const buf = Buffer.allocUnsafe(chunkBytes);
  let header = null;
  let head = Buffer.alloc(0);
  let name = null;
  let carry = Buffer.alloc(0);
  let atLineStart = true;
  let pos = 0;
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, chunkBytes, pos);
      if (n <= 0) break;
      pos += n;
      const chunk = buf.subarray(0, n);
      let view;
      if (!header) {
        // Buffer until the header line is complete; then scan everything read so far.
        head = Buffer.concat([head, chunk]);
        const nl = head.indexOf(NL);
        if (nl < 0) {
          if (head.length > HEAD_MAX) return null;
          continue;
        }
        const h = parseLine(head.subarray(0, nl));
        if (h?.type !== "session" || typeof h.id !== "string") return null;
        header = h;
        if (headOnly) break;
        view = head;
      } else {
        view = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      }
      carry = Buffer.alloc(0);
      let i = 0;
      for (;;) {
        const at = view.indexOf(MARK, i);
        if (at < 0) break;
        const lineStart = at === 0 ? atLineStart : view[at - 1] === NL;
        if (!lineStart) {
          i = at + 1;
          continue;
        }
        const nl = view.indexOf(NL, at);
        if (nl < 0) {
          carry = Buffer.from(view.subarray(at));
          break;
        }
        const entry = parseLine(view.subarray(at, nl));
        if (entry?.type === "session_info") name = infoName(entry);
        i = nl + 1;
      }
      if (!carry.length) {
        const lastNl = view.lastIndexOf(NL);
        const tail = view.subarray(lastNl + 1);
        const tailAtLineStart = lastNl >= 0 || atLineStart;
        // A line start cut by the chunk boundary that may still become a marker line.
        if (tail.length && tailAtLineStart && tail.length < MARK.length && MARK.subarray(0, tail.length).equals(tail)) carry = Buffer.from(tail);
        atLineStart = carry.length > 0 || view[view.length - 1] === NL;
      } else {
        atLineStart = true;
      }
    }
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
  if (!header) return null;
  // A last marker line without its trailing newline (file cut at EOF).
  const last = carry.length >= MARK.length ? parseLine(carry) : null;
  if (last?.type === "session_info") name = infoName(last);
  return { id: header.id, cwd: typeof header.cwd === "string" ? header.cwd : null, name };
}

/**
 * Dead sessions whose latest name carries every label, newest first by mtime.
 * @param {string[]} labels
 * @param {string} sessionsRoot
 * @param {object} [opts]
 * @param {Set<string>} [opts.excludeIds] — live sessions and the front
 * @param {Function} [opts.readdirSync] — filteredReaddir for the prefix filter
 * @param {number} [opts.chunkBytes]
 * @param {Function} [opts.statSync]
 * @returns {Array<{sessionId: string, cwd: string|null, name: string, file: string, fileBase: string, mtime: number}>}
 */
export function findDeadByLabel(labels, sessionsRoot, { excludeIds = new Set(), readdirSync = fsReaddirSync, chunkBytes, statSync = fsStatSync } = {}) {
  if (!labels.length) return [];
  const hits = [];
  for (const file of listSessionFiles(sessionsRoot, { readdirSync })) {
    const meta = readSessionMeta(file, { chunkBytes });
    if (!meta?.name || excludeIds.has(meta.id) || !nameHasAll(meta.name, labels)) continue;
    let mtime = 0;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {}
    hits.push({ sessionId: meta.id, cwd: meta.cwd, name: meta.name, file, fileBase: basename(file), mtime });
  }
  // One session can have several files (a reload that re-created it); keep its newest.
  hits.sort((a, b) => b.mtime - a.mtime);
  const seen = new Set();
  return hits.filter((h) => !seen.has(h.sessionId) && seen.add(h.sessionId));
}

/**
 * The session file of a canonical id: filename fast path (`*_<id>.jsonl`),
 * else the first-line id of every file (resumed/forked sessions).
 * @returns {{file: string, fileBase: string, cwd: string|null}|null}
 */
export function findSessionFileById(id, sessionsRoot, { readdirSync = fsReaddirSync } = {}) {
  const files = listSessionFiles(sessionsRoot, { readdirSync });
  const fast = files.filter((f) => f.endsWith(`_${id}.jsonl`));
  for (const file of [...fast, ...files.filter((f) => !fast.includes(f))]) {
    const meta = readSessionMeta(file, { headOnly: true });
    if (meta?.id === id) return { file, fileBase: basename(file), cwd: meta.cwd };
  }
  return null;
}
