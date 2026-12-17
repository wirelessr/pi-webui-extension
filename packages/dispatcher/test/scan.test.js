import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readdirSync as readdirSync0, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { filteredReaddir, findDeadByLabel, findSessionFileById, listSessionFiles, readSessionMeta } from "../src/scan.js";

const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function root() {
  const d = mkdtempSync(join(tmpdir(), "disp-scan-"));
  dirs.push(d);
  return d;
}
const line = (o) => `${JSON.stringify(o)}\n`;
const header = (id, cwd = "/work/proj") => line({ type: "session", version: 3, id, timestamp: "2026-12-01T00:00:00.000Z", cwd });
const info = (name) => line({ type: "session_info", id: "ab12", parentId: null, timestamp: "t", name });
const msg = (text) => line({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });

function write(dir, project, file, body, mtimeSec) {
  mkdirSync(join(dir, project), { recursive: true });
  const p = join(dir, project, file);
  writeFileSync(p, body);
  if (mtimeSec) utimesSync(p, mtimeSec, mtimeSec);
  return p;
}

describe("readSessionMeta", () => {
  // A mid-file rename (head+tail scans miss it, Phase 0 P6), a rename near the tail, an explicit clear.
  const bodies = {
    head: header("id-head") + msg("x".repeat(300)) + info("ENG-1 first") + msg("y".repeat(500)),
    mid: header("id-mid") + info("old name") + msg("a".repeat(400)) + info("ENG-2 service#4 renamed") + msg("b".repeat(400)),
    tail: header("id-tail") + info("old") + msg("c".repeat(700)) + info("ENG-3 tail"),
    cleared: header("id-clear") + info("ENG-4 named") + info("   "),
    // The marker text inside a JSON string is escaped, so it never matches.
    escaped: header("id-esc") + msg('{"type":"session_info","name":"fake"}') + msg("z"),
    noEofNewline: header("id-eof") + msg("q".repeat(50)) + info("ENG-5 last").trimEnd(),
  };
  const want = { head: "ENG-1 first", mid: "ENG-2 service#4 renamed", tail: "ENG-3 tail", cleared: null, escaped: null, noEofNewline: "ENG-5 last" };
  const dir = root();
  const files = Object.fromEntries(Object.entries(bodies).map(([k, b]) => [k, write(dir, "p", `2026_${k}.jsonl`, b)]));

  test("latest name, id and cwd at the default chunk size", () => {
    for (const k of Object.keys(bodies)) {
      const m = readSessionMeta(files[k]);
      assert.equal(m.name, want[k], k);
      assert.equal(m.id, `id-${k === "noEofNewline" ? "eof" : k === "cleared" ? "clear" : k === "escaped" ? "esc" : k}`);
      assert.equal(m.cwd, "/work/proj");
    }
  });

  test("every chunk boundary gives the same answer (marker and lines cut anywhere)", () => {
    for (const k of Object.keys(bodies)) {
      for (let chunk = 1; chunk <= 90; chunk++) {
        assert.equal(readSessionMeta(files[k], { chunkBytes: chunk })?.name, want[k], `${k} chunk=${chunk}`);
      }
    }
  });

  test("headOnly stops after the header", () => {
    assert.deepEqual(readSessionMeta(files.mid, { headOnly: true, chunkBytes: 16 }), { id: "id-mid", cwd: "/work/proj", name: null });
  });

  test("not a session file, unreadable, header too long, empty, header without cwd", () => {
    const d = root();
    assert.equal(readSessionMeta(write(d, "p", "a.jsonl", msg("no header"))), null);
    assert.equal(readSessionMeta(write(d, "p", "b.jsonl", "not json\n")), null);
    assert.equal(readSessionMeta(join(d, "missing.jsonl")), null);
    assert.equal(readSessionMeta(write(d, "p", "c.jsonl", `{"type":"session","id":"${"x".repeat(70000)}`), { chunkBytes: 4096 }), null);
    assert.equal(readSessionMeta(write(d, "p", "d.jsonl", "")), null);
    assert.equal(readSessionMeta(write(d, "p", "e.jsonl", `{"type":"session","id":"s"}`)), null);
    assert.deepEqual(readSessionMeta(write(d, "p", "f.jsonl", line({ type: "session", id: "s" }))), { id: "s", cwd: null, name: null });
    assert.equal(readSessionMeta(d), null); // a directory: read fails
  });

  test("a marker not at a line start is ignored", () => {
    const d = root();
    const f = write(d, "p", "g.jsonl", `${header("g")}xx{"type":"session_info","name":"bad"}\n${info("ENG-9 good")}`);
    assert.equal(readSessionMeta(f, { chunkBytes: 7 }).name, "ENG-9 good");
    assert.equal(readSessionMeta(f).name, "ENG-9 good");
  });
});

describe("findDeadByLabel", () => {
  const dir = root();
  const t = 1_700_000_000;
  write(dir, "--private-tmp-pi-shadow.A-work--", "2026-01_aaa.jsonl", header("s-old") + info("ENG-1 old"), t);
  write(dir, "--private-tmp-pi-shadow.A-work--", "2026-02_bbb.jsonl", header("s-new") + info("x") + msg("m") + info("ENG-1 service#9 new"), t + 100);
  // A resumed session: the first-line id is canonical, not the filename uuid.
  write(dir, "--Users-u-live--", "2026-03_ccc.jsonl", header("s-canon") + info("ENG-1 live user session"), t + 50);
  write(dir, "--private-tmp-pi-shadow.A-work--", "2026-04_ddd.jsonl", header("s-none"), t + 10);
  // Same session in two files (re-created by a reload): keep the newest file.
  write(dir, "--private-tmp-pi-shadow.A-work--", "2026-05_eee.jsonl", header("s-dup") + info("ENG-7 dup a"), t + 1);
  write(dir, "--private-tmp-pi-shadow.A-work--", "2026-06_fff.jsonl", header("s-dup") + info("ENG-7 dup b"), t + 2);
  writeFileSync(join(dir, "stray-file.jsonl"), header("stray") + info("ENG-1 stray"));
  write(dir, "--private-tmp-pi-shadow.A-work--", "notes.txt", "ENG-1");

  test("all labels required, newest first, canonical id, excludes live ids", () => {
    const hits = findDeadByLabel(["ENG-1"], dir);
    assert.deepEqual(
      hits.map((h) => h.sessionId),
      ["s-new", "s-canon", "s-old"],
    );
    assert.equal(hits[0].fileBase, "2026-02_bbb.jsonl");
    assert.equal(hits[0].cwd, "/work/proj");
    assert.deepEqual(
      findDeadByLabel(["ENG-1", "service#9"], dir).map((h) => h.sessionId),
      ["s-new"],
    );
    assert.deepEqual(
      findDeadByLabel(["service#9"], dir, { excludeIds: new Set(["s-new"]) }).map((h) => h.sessionId),
      [],
    );
    assert.deepEqual(
      findDeadByLabel(["ENG-7"], dir).map((h) => h.name),
      ["ENG-7 dup b"],
    );
    assert.deepEqual(findDeadByLabel([], dir), []);
  });

  test("SESSIONS_ONLY_PREFIX: other project dirs are never opened", () => {
    const opened = [];
    const readdirSync = filteredReaddir(dir, "--private-tmp-pi-shadow.A", (p, o) => {
      opened.push(p);
      return readdirSync0(p, o);
    });
    const hits = findDeadByLabel(["ENG-1"], dir, { readdirSync });
    assert.deepEqual(
      hits.map((h) => h.sessionId),
      ["s-new", "s-old"],
    );
    assert.ok(!opened.some((p) => p.includes("--Users-u-live--")));
    assert.equal(filteredReaddir(dir, ""), readdirSync0);
    assert.deepEqual(filteredReaddir(dir, "--Users")(dir), ["--Users-u-live--"]);
  });

  test("missing root and unreadable project dir", () => {
    assert.deepEqual(listSessionFiles(join(dir, "nope")), []);
    const d = root();
    mkdirSync(join(d, "locked"));
    write(d, "ok", "x_s.jsonl", header("s") + info("ENG-1 a"));
    chmodSync(join(d, "locked"), 0o000);
    try {
      assert.deepEqual(
        findDeadByLabel(["ENG-1"], d).map((h) => h.sessionId),
        ["s"],
      );
    } finally {
      chmodSync(join(d, "locked"), 0o755);
    }
  });

  test("a file removed between reading and stat keeps mtime 0", () => {
    const d = root();
    write(d, "p", "x_gone.jsonl", header("gone") + info("ENG-8 a"));
    const statSync = () => {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    };
    assert.equal(findDeadByLabel(["ENG-8"], d, { statSync })[0].mtime, 0);
  });
});

describe("findSessionFileById", () => {
  const dir = root();
  write(dir, "p1", "2026_aaa.jsonl", header("aaa", "/c1"));
  write(dir, "p2", "2026_fileuuid.jsonl", header("canon-id", "/c2"));
  write(dir, "p2", "2026_bad.jsonl", "junk\n");
  test("filename fast path, first-line id, miss", () => {
    assert.deepEqual(findSessionFileById("aaa", dir), { file: join(dir, "p1", "2026_aaa.jsonl"), fileBase: "2026_aaa.jsonl", cwd: "/c1" });
    assert.deepEqual(findSessionFileById("canon-id", dir), { file: join(dir, "p2", "2026_fileuuid.jsonl"), fileBase: "2026_fileuuid.jsonl", cwd: "/c2" });
    assert.equal(findSessionFileById("nope", dir), null);
    assert.equal(readdirSync(dir).length, 2);
  });
});
