import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { frontPath, readFront, StateError, writeFront } from "../src/state.js";

const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const home = () => {
  const d = mkdtempSync(join(tmpdir(), "disp-state-"));
  dirs.push(d);
  return join(d, "nested", "home");
};
const corrupt = (fn) => assert.throws(fn, (err) => err instanceof StateError && err.code === "front_json_corrupt");

describe("front.json", () => {
  test("missing is absent; write is atomic and creates the dir; read back", () => {
    const h = home();
    assert.equal(readFront(h), null);
    writeFront(h, { sessionId: "f1", createdAt: 5 });
    assert.deepEqual(readFront(h), { sessionId: "f1", createdAt: 5 });
    assert.deepEqual(readdirSync(h), ["front.json"]);
    assert.match(readFileSync(frontPath(h), "utf8"), /\n$/);
  });
  test("present but unparsable, without a sessionId, or unreadable is corrupt, never absent (Deviation 11)", () => {
    const h = home();
    mkdirSync(h, { recursive: true });
    writeFileSync(frontPath(h), "{not json");
    corrupt(() => readFront(h));
    writeFileSync(frontPath(h), JSON.stringify({ other: 1 }));
    corrupt(() => readFront(h));
    writeFileSync(frontPath(h), "null");
    corrupt(() => readFront(h));
    corrupt(() =>
      readFront(h, {
        readFile: () => {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        },
      }),
    );
  });
});
