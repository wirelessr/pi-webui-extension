import assert from "node:assert/strict";
import * as realFs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { ancestorPids, claimStaleDiscovery, GAP_MS, hasLiveWrapper, isDead, observe, parsePs } from "../src/liveness.js";

// Process-table shapes copied from the Phase 0 P4 `ps -axo pid,ppid,pgid,comm,args`
// snapshots (poc/evidence/p4-ps-*.txt, p4-reload-members.out), paths shortened.
const ID = "01a27fc9-ecba-715f-8b7c-8d16b8547255";
const FILE_BASE = `2026-12-16T16-57-49-499Z_${ID}.jsonl`;
const OTHER_UUID = "01a27fcb-92fd-763e-8cd6-4513f7804eb0"; // S3': reload argv names a file uuid that is not the id
const LOG = "'/tmp/pi-shadow.X/hub-spawn.log'";
const openWrapper = `zsh -c setopt no_multios clobber; tail -f /dev/null | pi --mode rpc --session '${ID}' 2>&1 1>/dev/null | sed -u "s/^/[hub-open] /" >> ${LOG}`;
// The hub's clone (buildForkSessionCommand): a new session forked from ID; it says nothing about ID.
const forkWrapper = `zsh -c setopt no_multios clobber; tail -f /dev/null | pi --mode rpc --name 'clone of ${ID}' --fork '${ID}' 2>&1 1>/dev/null | sed -u "s/^/[new] /" >> ${LOG}`;
const newWrapper = `zsh -c setopt no_multios clobber; tail -f /dev/null | pi --mode rpc 2>&1 1>/dev/null | sed -u "s/^/[hub-new] /" >> ${LOG}`;
const reloadWrapper = (base) =>
  `zsh -c setopt no_multios clobber; sleep 1 && tail -f /dev/null | PI_HTTP_PORT=18801 pi --mode rpc --name 'poc-S2 ENG-900002' --session '/Users/u/.pi/agent/sessions/--private-tmp-pi-shadow.X-work--/${base}' 2>&1 1>/dev/null | sed -u "s/^/[18801] /" >> '/tmp/pi-shadow.X/bridge.log'`;

const row = (pid, ppid, pgid, comm, args) => ({ pid, ppid, pgid, comm, args });
const SELF = 90000;
const harness = [row(81285, 1, 81285, "/bin/bash", "/bin/bash -c node p4.mjs"), row(SELF, 81285, 81285, "node", "node bin/dispatch.js send")];

const SHAPES = {
  // A: new-session, normal run: the wrapper argv carries no id.
  A_new_session: [
    row(77344, 73995, 77344, "zsh", newWrapper),
    row(77345, 77344, 77344, "tail", "tail -f /dev/null"),
    row(77346, 77344, 77344, "pi", "pi"),
    row(77347, 77344, 77344, "sed", "sed -u s/^/[hub-new] /"),
  ],
  // B: after kill-session only an orphaned defunct pi remains; then open-session by id.
  B_after_kill: [row(77346, 1, 77344, "(node)", "(node)")],
  B_open_by_id: [
    row(77417, 73995, 77417, "zsh", openWrapper),
    row(77418, 77417, 77417, "tail", "tail -f /dev/null"),
    row(77419, 77417, 77417, "pi", "pi"),
    row(77420, 77417, 77417, "sed", "sed -u s/^/[hub-open] /"),
  ],
  // C: reload gap, `sleep 1 &&` phase (zsh + sleep), then the node phase before pi's title rewrite.
  C_gap_sleep: [row(81302, 1, 81302, "zsh", reloadWrapper(FILE_BASE)), row(81318, 81302, 81302, "sleep", "sleep 1")],
  C_gap_node: [
    row(81302, 1, 81302, "zsh", reloadWrapper(FILE_BASE)),
    row(81413, 81302, 81302, "tail", "tail -f /dev/null"),
    row(81423, 81302, 81302, "node", "node /usr/local/bin/pi --mode rpc"),
    row(81428, 81302, 81302, "sed", "sed -u s/^/[18801] /"),
  ],
  // E: whole group SIGKILLed: nothing.
  E_group_killed: [],
  // G: only piPid SIGKILLed: wrapper and tail survive indefinitely (wrapper without pi).
  G_wrapper_without_pi: [row(80248, 73995, 80248, "zsh", openWrapper), row(80264, 80248, 80248, "tail", "tail -f /dev/null")],
  // A live clone of ID (`--fork`), plus a fork of the file path: neither keeps ID alive.
  F_fork_by_id: [row(82001, 73995, 82001, "zsh", forkWrapper), row(82002, 82001, 82001, "tail", "tail -f /dev/null"), row(82003, 82001, 82001, "pi", "pi")],
  F_fork_by_file: [
    row(82101, 73995, 82101, "zsh", forkWrapper.replace(`--fork '${ID}'`, `--fork '/Users/u/.pi/agent/sessions/--w--/${FILE_BASE}'`)),
    row(82103, 82101, 82101, "pi", "pi"),
  ],
  // The id only inside another argument (a log path naming it): not an open of ID.
  F_id_in_log_path: [row(82201, 73995, 82201, "zsh", `${newWrapper} '/tmp/${ID}.log'`), row(82203, 82201, 82201, "pi", "pi")],
  // S3': reload of a never-prompted session: argv names the file uuid, not the id.
  S3_mismatch: [row(79892, 1, 79892, "zsh", reloadWrapper(`2026-12-16T16-59-37-598Z_${OTHER_UUID}.jsonl`)), row(79907, 79892, 79892, "tail", "tail -f /dev/null"), row(79908, 79892, 79892, "pi", "pi")],
  // The same reload of the never-prompted OTHER_UUID in its two earlier phases (shapes of C).
  S3_gap_sleep: [row(79892, 1, 79892, "zsh", reloadWrapper(`2026-12-16T16-59-37-598Z_${OTHER_UUID}.jsonl`)), row(79893, 79892, 79892, "sleep", "sleep 1")],
  S3_gap_node: [
    row(79892, 1, 79892, "zsh", reloadWrapper(`2026-12-16T16-59-37-598Z_${OTHER_UUID}.jsonl`)),
    row(79907, 79892, 79892, "tail", "tail -f /dev/null"),
    row(79900, 79892, 79892, "node", "node /usr/local/bin/pi --mode rpc"),
    row(79901, 79892, 79892, "sed", "sed -u s/^/[18801] /"),
  ],
};

describe("hasLiveWrapper over the P4 process shapes (design F1)", () => {
  const cases = [
    ["normal new-session: no id in argv", "A_new_session", {}, false],
    ["after kill-session: orphan (node) only", "B_after_kill", {}, false],
    ["open-session by id: wrapper + pi", "B_open_by_id", {}, true],
    ["open-session by id counts without a session file (bare-id form)", "B_open_by_id", { hasFile: false }, true],
    ["reload gap, sleep phase: alive (not mistaken for death)", "C_gap_sleep", { hasFile: true }, true],
    ["reload gap, node phase", "C_gap_node", { hasFile: true }, true],
    ["reload gap matched by the file basename alone", "C_gap_sleep", { id: "some-other-id", fileBase: FILE_BASE, hasFile: true }, true],
    ["reload wrapper naming the id's file, but the id has no session file: not an open of it", "C_gap_sleep", { hasFile: false }, false],
    ["reload wrapper, hasFile not given: the path form does not count", "C_gap_node", {}, false],
    ["never-prompted reload (S3'), sleep phase: the old id is not kept alive", "S3_gap_sleep", { id: OTHER_UUID, hasFile: false }, false],
    ["never-prompted reload (S3'), node phase", "S3_gap_node", { id: OTHER_UUID, hasFile: false }, false],
    ["never-prompted reload (S3'), pi phase", "S3_mismatch", { id: OTHER_UUID, hasFile: false }, false],
    ["the same wrapper once the old id's file exists: alive", "S3_gap_sleep", { id: OTHER_UUID, hasFile: true }, true],
    ["whole group SIGKILLed", "E_group_killed", {}, false],
    ["wrapper without pi (piPid SIGKILLed): dead", "G_wrapper_without_pi", {}, false],
    ["a live clone (--fork '<id>') does not keep the original alive", "F_fork_by_id", {}, false],
    ["a fork of the session file does not either", "F_fork_by_file", { fileBase: FILE_BASE }, false],
    ["the id inside another argument is not an open of it", "F_id_in_log_path", {}, false],
    ["id/filename mismatch: not by id", "S3_mismatch", { id: "01a27fcc-5570-0000-0000-000000000000" }, false],
    ["id/filename mismatch: by the file basename", "S3_mismatch", { id: "01a27fcc-5570-0000-0000-000000000000", fileBase: `_${OTHER_UUID}.jsonl`, hasFile: true }, true],
  ];
  for (const [name, shape, over, want] of cases) {
    test(name, () => {
      const rows = [...harness, ...SHAPES[shape]];
      assert.equal(hasLiveWrapper(rows, { id: ID, selfPid: SELF, ...over }), want);
    });
  }

  test("excluded rows: the CLI's ancestors, dispatch.js rows, a harness holding the id (P4 finding 5)", () => {
    const pi = row(1002, 1001, 1001, "pi", "pi");
    // The CLI runs under a zsh that looks like a wrapper for the id: its ancestor, so excluded.
    const ancestorWrapper = [row(1001, 1, 1001, "zsh", openWrapper), pi, row(SELF, 1002, 1001, "node", `node /x/bin/dispatch.js send --session ${ID}`)];
    assert.equal(hasLiveWrapper(ancestorWrapper, { id: ID, selfPid: SELF }), false);
    const dispatchRow = [row(2001, 1, 2001, "zsh", `zsh -c node /x/bin/dispatch.js _confirm t pi --mode rpc ${ID}`), row(2002, 2001, 2001, "node", "node")];
    assert.equal(hasLiveWrapper(dispatchRow, { id: ID, selfPid: SELF }), false);
    const harnessWithId = [row(3001, 1, 3001, "node", `node p4.mjs ${ID} pi --mode rpc`), row(3002, 3001, 3001, "sleep", "sleep 5")];
    assert.equal(hasLiveWrapper(harnessWithId, { id: ID, selfPid: SELF }), false);
    const shWrapper = [row(4001, 1, 4001, "/bin/sh", openWrapper.replace(/^zsh/, "sh")), row(4002, 4001, 4001, "/usr/local/bin/pi", "pi")];
    assert.equal(hasLiveWrapper(shWrapper, { id: ID, selfPid: SELF }), true);
  });

  test("ancestorPids walks ppid up to init and stops on a cycle", () => {
    const rows = [row(10, 1, 10, "a", "a"), row(11, 10, 10, "b", "b"), row(12, 11, 10, "c", "c"), row(20, 21, 20, "x", "x"), row(21, 20, 20, "y", "y")];
    assert.deepEqual([...ancestorPids(rows, 12)].sort(), [10, 11, 12]);
    assert.deepEqual([...ancestorPids(rows, 20)].sort(), [20, 21]);
    assert.deepEqual([...ancestorPids(rows, 99)], [99]);
  });
});

describe("parsePs", () => {
  test("joins the comm and args reads by pid; comm may hold spaces", () => {
    const comm = `  77417 73995 77417 zsh\n  77419 77417 77417 pi\n  500   1   500 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n  600 1 600 gone\ngarbage\n`;
    const args = `77417 ${openWrapper}\n  77419 pi\n  500 /Applications/Google Chrome.app/x --flag\n  700 new process\nbad line\n`;
    assert.deepEqual(parsePs(comm, args), [
      { pid: 77417, ppid: 73995, pgid: 77417, comm: "zsh", args: openWrapper },
      { pid: 77419, ppid: 77417, pgid: 77417, comm: "pi", args: "pi" },
      { pid: 500, ppid: 1, pgid: 500, comm: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", args: "/Applications/Google Chrome.app/x --flag" },
    ]);
  });
});

function probes(over = {}) {
  const log = [];
  return {
    log,
    listedInHub: async (id) => {
      log.push("listed");
      return over.listed?.(id) ?? false;
    },
    readDiscovery: (id) => {
      log.push("disc");
      return over.discovery?.(id) ?? { state: "absent" };
    },
    pidAlive: (pid) => over.pidAlive?.(pid) ?? false,
    recoveringExists: (id) => over.recovering?.(id) ?? false,
    processWithId: (id, base, hasFile) => {
      log.push(`ps:${base ?? ""}`);
      return over.process?.(id, base, hasFile) ?? false;
    },
    sleep: async (ms) => log.push(`sleep:${ms}`),
  };
}

describe("observe / isDead (Deviation 8)", () => {
  const ok = (data) => ({ state: "ok", raw: JSON.stringify(data), data });
  test("listed in the hub short-circuits", async () => {
    const p = probes({ listed: () => true });
    assert.deepEqual(await isDead("x", p), { dead: false, reason: "listed", discovery: null });
    assert.deepEqual(p.log, ["listed"]);
  });
  test("unparsable discovery counts as alive", async () => {
    assert.equal((await observe("x", probes({ discovery: () => ({ state: "unparsable", raw: "{" }) }))).reason, "discovery_unparsable");
  });
  test("discovery piPid alive (pid used when piPid is missing)", async () => {
    assert.equal((await observe("x", probes({ discovery: () => ok({ piPid: 7 }), pidAlive: (p) => p === 7 }))).reason, "discovery_pid_alive");
    assert.equal((await observe("x", probes({ discovery: () => ok({ pid: 8 }), pidAlive: (p) => p === 8 }))).reason, "discovery_pid_alive");
    // A crashed session keeps its discovery file: a dead piPid is no evidence of life.
    assert.equal((await observe("x", probes({ discovery: () => ok({ piPid: 7 }) }))).alive, false);
    assert.equal((await observe("x", probes({ discovery: () => ok({}) }))).alive, false);
  });
  test(".recovering claim counts as alive", async () => {
    assert.equal((await observe("x", probes({ recovering: () => true }))).reason, "recovering");
  });
  test("process probe gets the discovery file's basename when no basename is given", async () => {
    const p = probes({ discovery: () => ok({ piPid: 7, sessionFile: "/s/p/2026_x.jsonl" }) });
    await observe("x", p);
    assert.ok(p.log.includes("ps:2026_x.jsonl"));
    const q = probes({ discovery: () => ok({ piPid: 7, sessionFile: "/s/p/2026_x.jsonl" }) });
    await observe("x", q, "given.jsonl");
    assert.ok(q.log.includes("ps:given.jsonl"));
    assert.equal((await observe("x", probes({ process: () => true }))).reason, "process");
  });
  test("the caller's hasFile reaches the process probe in both observations", async () => {
    const seen = [];
    const p = probes({ process: (_id, _base, hasFile) => seen.push(hasFile) && hasFile });
    assert.equal((await isDead("x", p, { hasFile: true })).reason, "process");
    assert.equal((await isDead("x", p, { hasFile: false })).dead, true);
    assert.deepEqual(seen, [true, false, false]);
  });
  test("dead only after two observations GAP_MS apart", async () => {
    const p = probes({ discovery: () => ok({ piPid: 7 }) });
    const r = await isDead("x", p);
    assert.equal(r.dead, true);
    assert.equal(r.discovery.state, "ok");
    assert.deepEqual(
      p.log.filter((l) => l.startsWith("sleep")),
      [`sleep:${GAP_MS}`],
    );
  });
  test("reload gap: absent at the first observation, back at the second -> not dead", async () => {
    let n = 0;
    const p = probes({ listed: () => n++ > 0 });
    const r = await isDead("x", p, { gapMs: 10 });
    assert.deepEqual(r, { dead: false, reason: "listed", discovery: null });
    assert.ok(p.log.includes("sleep:10"));
  });
});

describe("claimStaleDiscovery (Phase 0 F2b)", () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const setup = (content) => {
    const dir = mkdtempSync(join(tmpdir(), "disp-claim-"));
    dirs.push(dir);
    if (content !== undefined) writeFileSync(join(dir, "s1.json"), content);
    return dir;
  };
  const raw = JSON.stringify({ sessionId: "s1", pid: 10, piPid: 11 });
  const dead = () => false;

  test("claimed: same dead content is removed and never ends in .json while claimed", () => {
    const dir = setup(raw);
    const seen = [];
    const fs = {
      ...realFs,
      renameSync: (a, b) => {
        seen.push(b);
        renameSync(a, b);
      },
    };
    assert.equal(claimStaleDiscovery("s1", { bridgeDir: dir, observedRaw: raw, pidAlive: dead, fs }), "claimed");
    assert.deepEqual(readdirSync(dir), []);
    assert.ok(seen[0].endsWith(".json.dispatcher-claim"));
  });
  test("lost: someone else renamed it first (ENOENT)", () => {
    const dir = setup();
    assert.equal(claimStaleDiscovery("s1", { bridgeDir: dir, observedRaw: raw, pidAlive: dead, fs: realFs }), "lost");
  });
  test("changed content is renamed back", () => {
    const dir = setup(JSON.stringify({ sessionId: "s1", pid: 20, piPid: 21 }));
    assert.equal(claimStaleDiscovery("s1", { bridgeDir: dir, observedRaw: raw, pidAlive: dead, fs: realFs }), "changed");
    assert.deepEqual(readdirSync(dir), ["s1.json"]);
  });
  test("same content but the pid came alive (pid reuse) is renamed back", () => {
    const dir = setup(raw);
    assert.equal(claimStaleDiscovery("s1", { bridgeDir: dir, observedRaw: raw, pidAlive: () => true, fs: realFs }), "changed");
    assert.equal(readFileSync(join(dir, "s1.json"), "utf8"), raw);
  });
  test("unparsable content is renamed back", () => {
    const dir = setup("{");
    assert.equal(claimStaleDiscovery("s1", { bridgeDir: dir, observedRaw: "{", pidAlive: dead, fs: realFs }), "changed");
    assert.deepEqual(readdirSync(dir), ["s1.json"]);
  });
  test("read failure after the rename counts as lost", () => {
    const dir = setup(raw);
    const fs = { ...realFs, readFileSync: () => { throw new Error("EIO"); }, unlinkSync };
    assert.equal(claimStaleDiscovery("s1", { bridgeDir: dir, observedRaw: raw, pidAlive: dead, fs }), "lost");
  });
});
