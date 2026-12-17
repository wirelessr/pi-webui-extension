/**
 * front.json: the persisted front session id (the proxy and report resolve
 * the front by it, never by name). Written atomically (temp + rename). A
 * missing file is "no front"; a present but unparsable one is
 * `front_json_corrupt` and is never treated as absent (that would create a
 * second front, Deviation 11).
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class StateError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export const frontPath = (home) => join(home, "front.json");

/**
 * @param {string} home — PI_DISPATCHER_HOME
 * @returns {{sessionId: string, [k: string]: any}|null}
 * @throws {StateError} front_json_corrupt
 */
export function readFront(home, { readFile = readFileSync } = {}) {
  let raw;
  try {
    raw = readFile(frontPath(home), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new StateError("front_json_corrupt");
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new StateError("front_json_corrupt");
  }
  if (!data || typeof data.sessionId !== "string" || !data.sessionId) throw new StateError("front_json_corrupt");
  return data;
}

/** @param {string} home @param {{sessionId: string}} front */
export function writeFront(home, front) {
  mkdirSync(home, { recursive: true });
  const file = frontPath(home);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(front, null, 2)}\n`);
  renameSync(tmp, file);
}
