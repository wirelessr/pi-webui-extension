import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createProbes, pidAlive, procArgs, procStart, readPs } from "../src/probes.js";

const dir = mkdtempSync(join(tmpdir(), "disp-probes-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("discovery states, .recovering, hub list (a failing hub says nothing)", async () => {
  writeFileSync(join(dir, "ok.json"), JSON.stringify({ piPid: 1 }));
  writeFileSync(join(dir, "bad.json"), "{");
  writeFileSync(join(dir, "rec.json.recovering"), "{}");
  let fail = false;
  const client = { listSessions: async () => (fail ? Promise.reject(new Error("down")) : [{ sessionId: "live" }]) };
  const p = createProbes({ client, bridgeDir: dir, sleep: async () => {}, ps: () => [] });
  assert.deepEqual(p.readDiscovery("ok"), { state: "ok", raw: '{"piPid":1}', data: { piPid: 1 } });
  assert.deepEqual(p.readDiscovery("bad"), { state: "unparsable", raw: "{" });
  assert.deepEqual(p.readDiscovery("none"), { state: "absent" });
  assert.equal(p.recoveringExists("rec"), true);
  assert.equal(p.recoveringExists("ok"), false);
  assert.equal(await p.listedInHub("live"), true);
  assert.equal(await p.listedInHub("other"), false);
  fail = true;
  assert.equal(await p.listedInHub("live"), false);
});

test("process probe: injected rows, and a ps failure never declares death", () => {
  const rows = [
    { pid: 10, ppid: 1, pgid: 10, comm: "zsh", args: "zsh -c tail -f /dev/null | pi --mode rpc --session 'sid'" },
    { pid: 11, ppid: 10, pgid: 10, comm: "pi", args: "pi" },
  ];
  const p = createProbes({ client: {}, bridgeDir: dir, sleep: async () => {}, selfPid: 99, ps: () => rows });
  assert.equal(p.processWithId("sid"), true);
  assert.equal(p.processWithId("other"), false);
  const broken = createProbes({
    client: {},
    bridgeDir: dir,
    sleep: async () => {},
    ps: () => {
      throw new Error("ps missing");
    },
  });
  assert.equal(broken.processWithId("sid"), true);
});

test("readPs joins two real-shaped reads; pidAlive (alive, dead, EPERM)", () => {
  const seen = [];
  const exec = (cmd, args) => {
    seen.push([cmd, ...args].join(" "));
    return args[1].includes("comm") ? "  10 1 10 zsh\n" : "  10 zsh -c x\n";
  };
  assert.deepEqual(readPs({ exec }), [{ pid: 10, ppid: 1, pgid: 10, comm: "zsh", args: "zsh -c x" }]);
  assert.deepEqual(seen, ["ps -axo pid=,ppid=,pgid=,comm=", "ps -axo pid=,args="]);
  assert.ok(readPs().some((r) => r.pid === process.pid));
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(1), true); // EPERM: exists, not ours
  assert.equal(pidAlive(2 ** 22 + 12345), false);
});

test("default ps reader is used when none is injected", () => {
  const p = createProbes({ client: {}, bridgeDir: dir, sleep: async () => {} });
  assert.equal(p.processWithId("no-such-session-id-xyz"), false);
});

test("procStart / procArgs: `ps -o lstart=|args= -p <pid>`, null when not running or not a pid", () => {
  const seen = [];
  const exec = (cmd, args) => {
    seen.push([cmd, ...args].join(" "));
    return "  Thu Dec 17 10:00:00 2026  \n";
  };
  assert.equal(procStart(42, { exec }), "Thu Dec 17 10:00:00 2026");
  assert.equal(procArgs(42, { exec }), "Thu Dec 17 10:00:00 2026");
  assert.deepEqual(seen, ["ps -o lstart= -p 42", "ps -o args= -p 42"]);
  const fail = () => {
    throw new Error("exit 1");
  };
  assert.equal(procStart(42, { exec: fail }), null);
  assert.equal(procStart(0), null);
  assert.equal(procStart(undefined), null);
  assert.equal(procArgs(42, { exec: () => "" }), null);
  // the real ps: this process has a start time and its argv
  assert.match(procStart(process.pid), /\d{2}:\d{2}:\d{2}/);
  assert.match(procArgs(process.pid), /node/);
  assert.equal(procStart(2 ** 22 + 12345), null);
});
