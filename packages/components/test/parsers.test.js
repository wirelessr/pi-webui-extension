import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  bannerKey,
  bannerKeysOf,
  collapseCheckingBanners,
  deferBanners,
  extractSubagentViews,
  historyRevDecision,
  INTERRUPTED_PROBE_LIMIT,
  isBannerEntry,
  isCheckingBanner,
  isSkillRead,
  isTranscriptInterrupted,
  isWaitBanner,
  parseSkillBlock,
  parseSkillFrontmatter,
  parseSubagentMessages,
  slimSubagentDetails,
  subagentStatus,
} from "../src/parsers.js";

describe("isTranscriptInterrupted", () => {
  const cases = [
    { name: "empty → false", history: [], expected: false },
    { name: "non-array → false", history: null, expected: false },
    { name: "ends with assistant text → false (normal completion)", history: [{ role: "user", text: "hi" }, { role: "assistant", text: "done" }], expected: false },
    { name: "ends with assistant thinking only → true", history: [{ role: "assistant", text: "", thinking: "hmm" }], expected: true },
    { name: "ends with assistant tool call, no text → true", history: [{ role: "assistant", toolCalls: [{ name: "bash" }] }], expected: true },
    { name: "ends with a tool result → true", history: [{ role: "assistant", toolCalls: [{ name: "bash" }] }, { role: "toolResult", text: "out" }], expected: true },
    { name: "ends with user message → false", history: [{ role: "assistant", text: "ok" }, { role: "user", text: "next" }], expected: false },
    { name: "ends with system message → false", history: [{ role: "system", text: "--- Compacted" }], expected: false },
    { name: "last entry null → false", history: [{ role: "assistant", text: "x" }, null], expected: false },
    { name: "assistant text of only whitespace → true", history: [{ role: "assistant", text: "   " }], expected: true },
    { name: "aborted turn followed by a guard banner → still true", history: [{ role: "assistant", toolCalls: [{ name: "bash" }] }, { role: "system", banner: true, level: "grey", text: "not evaluated: aborted" }], expected: true },
    { name: "finished turn followed by a guard banner → false", history: [{ role: "assistant", text: "done" }, { role: "system", banner: true, level: "yellow", text: "verified" }], expected: false },
    { name: "only a banner → false", history: [{ role: "system", banner: true, text: "x" }], expected: false },
  ];
  for (const c of cases) {
    test(c.name, () => {
      assert.equal(isTranscriptInterrupted(c.history), c.expected);
    });
  }
});

// ── isBannerEntry / deferBanners ─────────────────────

describe("isBannerEntry", () => {
  const cases = [
    [{ role: "system", banner: true }, true],
    [{ role: "system", text: "--- Compacted" }, false],
    [{ role: "assistant", banner: true }, false],
    [null, false],
  ];
  for (const [entry, expected] of cases) {
    test(JSON.stringify(entry), () => assert.equal(isBannerEntry(entry), expected));
  }
});

describe("deferBanners", () => {
  const u = (id) => ({ id, role: "user", text: id });
  const a = (id) => ({ id, role: "assistant", text: id });
  const r = (id) => ({ id, role: "toolResult", toolCallId: id, text: id });
  const b = (id) => ({ id, role: "system", banner: true, level: "red", text: id });
  const sys = (id) => ({ id, role: "system", text: id });
  const ids = (h) => deferBanners(h).map((e) => e.id);
  const cases = [
    { name: "banner after a finished turn stays put", history: [u("u1"), a("a1"), r("r1"), a("a2"), b("B"), u("u2")], expected: ["u1", "a1", "r1", "a2", "B", "u2"] },
    { name: "banner between a tool call and its result moves to the turn end (before the next user)", history: [u("u1"), a("a1"), u("u2"), a("call"), b("B"), r("res"), a("final"), u("u3")], expected: ["u1", "a1", "u2", "call", "res", "final", "B", "u3"] },
    { name: "banner inside the last open turn moves to the end", history: [u("u1"), a("call"), b("B1"), r("res"), b("B2"), a("final")], expected: ["u1", "call", "res", "final", "B1", "B2"] },
    { name: "banner before any assistant entry is not deferred", history: [u("u1"), b("B"), a("a1")], expected: ["u1", "B", "a1"] },
    { name: "a compaction entry closes the turn and releases held banners first", history: [a("call"), b("B"), r("res"), sys("C"), a("x")], expected: ["call", "res", "B", "C", "x"] },
    { name: "no banners: identity", history: [u("u1"), a("a1"), r("r1")], expected: ["u1", "a1", "r1"] },
    { name: "non-array → []", history: null, expected: [] },
  ];
  for (const c of cases) {
    test(c.name, () => assert.deepEqual(ids(c.history), c.expected));
  }

  test("keeps every entry exactly once", () => {
    const h = [u("u1"), a("call"), b("B"), r("res1"), r("res2"), a("final"), b("B2"), u("u2")];
    const out = deferBanners(h);
    assert.equal(out.length, h.length);
    assert.deepEqual([...out].sort((x, y) => x.id.localeCompare(y.id)), [...h].sort((x, y) => x.id.localeCompare(y.id)));
  });
});

// ── checking-banner collapse ─────────────────────────

describe("isCheckingBanner / isWaitBanner", () => {
  const ban = (level, text) => ({ role: "system", banner: true, level, text });
  const cases = [
    { name: "grey checking", entry: ban("grey", "checking"), checking: true, wait: false },
    { name: "grey checking with detail", entry: ban("grey", "checking 2 claim(s)"), checking: true, wait: false },
    { name: "grey checkingX is not a word match", entry: ban("grey", "checkingX"), checking: false, wait: false },
    { name: "non-grey checking", entry: ban("red", "checking"), checking: false, wait: false },
    { name: "grey not evaluated", entry: ban("grey", "not evaluated: error"), checking: false, wait: false },
    { name: "wait promise", entry: ban("red", "promised to wait, no wake-me: nudge sent"), checking: false, wait: true },
    { name: "wait text mid-line", entry: ban("red", "x promised to wait, no wake-me: y"), checking: false, wait: false },
    { name: "not a banner", entry: { role: "system", level: "grey", text: "checking" }, checking: false, wait: false },
    { name: "missing text", entry: { role: "system", banner: true, level: "grey" }, checking: false, wait: false },
    { name: "null", entry: null, checking: false, wait: false },
  ];
  for (const c of cases) {
    test(c.name, () => {
      assert.equal(isCheckingBanner(c.entry), c.checking);
      assert.equal(isWaitBanner(c.entry), c.wait);
    });
  }
});

describe("bannerKey", () => {
  const cases = [
    { name: "snapshotId preferred over leafFor", entry: { snapshotId: "s", leafFor: "l" }, expected: "s" },
    { name: "leafFor when snapshotId null", entry: { snapshotId: null, leafFor: "l" }, expected: "l" },
    { name: "leafFor when snapshotId missing", entry: { leafFor: "l" }, expected: "l" },
    { name: "both null", entry: { snapshotId: null, leafFor: null }, expected: null },
    { name: "both missing", entry: {}, expected: null },
    { name: "null entry", entry: null, expected: null },
    { name: "undefined entry", entry: undefined, expected: null },
  ];
  for (const c of cases) {
    test(c.name, () => assert.equal(bannerKey(c.entry), c.expected));
  }
});

const scg = (id, level, text, leafFor, snapshotId) => ({ id, role: "system", banner: true, level, text, leafFor, snapshotId });
const checking = (id, key) => scg(id, "grey", "checking", key);
const final = (id, key) => scg(id, "yellow", "verified, no unsupported or contradicted sentence found", key);
const wait = (id, key) => scg(id, "red", "promised to wait, no wake-me: nudge sent", key);
const u = (id) => ({ id, role: "user", text: id });
const a = (id) => ({ id, role: "assistant", text: id });

describe("bannerKeysOf", () => {
  const cases = [
    { name: "decision banners only", entries: [checking("c", "K1"), wait("w", "K2"), final("f", "K3"), scg("n", "grey", "not evaluated: error", "K4")], expected: ["K3", "K4"] },
    { name: "null key skipped", entries: [final("f", null)], expected: [] },
    { name: "non-banner skipped", entries: [{ ...u("u"), leafFor: "K" }], expected: [] },
    { name: "snapshotId used as the key", entries: [scg("f", "red", "x", "L", "S")], expected: ["S"] },
    { name: "non-array", entries: null, expected: [] },
  ];
  for (const c of cases) {
    test(c.name, () => assert.deepEqual([...bannerKeysOf(c.entries)].sort(), c.expected));
  }
});

describe("collapseCheckingBanners", () => {
  const ids = (h, keys) => collapseCheckingBanners(h, keys).map((e) => e.id);
  const cases = [
    { name: "checking + final same leafFor -> final only", history: [u("u1"), a("a1"), checking("c", "L1"), final("f", "L1")], expected: ["u1", "a1", "f"] },
    { name: "checking alone is kept", history: [u("u1"), a("a1"), checking("c", "L1")], expected: ["u1", "a1", "c"] },
    { name: "checking + wait same key -> both kept", history: [checking("c", "L1"), wait("w", "L1")], expected: ["c", "w"] },
    { name: "checking + wait + final -> wait + final", history: [checking("c", "L1"), wait("w", "L1"), final("f", "L1")], expected: ["w", "f"] },
    { name: "decision + wait -> both kept", history: [final("f", "L1"), wait("w", "L1")], expected: ["f", "w"] },
    { name: "grey not-evaluated supersedes checking", history: [checking("c", "L1"), scg("n", "grey", "not evaluated: error", "L1")], expected: ["n"] },
    { name: "checking + checking same key -> both kept", history: [checking("c1", "L1"), checking("c2", "L1")], expected: ["c1", "c2"] },
    { name: "final before checking does not supersede it", history: [final("f", "L1"), checking("c", "L1")], expected: ["f", "c"] },
    { name: "different keys untouched", history: [checking("c", "L1"), final("f", "L2")], expected: ["c", "f"] },
    { name: "null key untouched", history: [checking("c", null), final("f", null)], expected: ["c", "f"] },
    { name: "non-banner with a matching leafFor untouched", history: [{ ...a("x"), level: "grey", text: "checking", leafFor: "L1" }, final("f", "L1")], expected: ["x", "f"] },
    {
      name: "same leafFor, different snapshotId -> both kept",
      history: [scg("c", "grey", "checking", "L1", "S1"), scg("f", "yellow", "verified", "L1", "S2")],
      expected: ["c", "f"],
    },
    { name: "same snapshotId -> collapsed", history: [scg("c", "grey", "checking", "L1", "S1"), scg("f", "yellow", "verified", "L2", "S1")], expected: ["f"] },
    { name: "relative order preserved", history: [u("u1"), checking("c1", "L1"), a("a1"), checking("c2", "L2"), u("u2"), final("f1", "L1"), a("a2")], expected: ["u1", "a1", "c2", "u2", "f1", "a2"] },
    { name: "non-array -> []", history: null, expected: [] },
  ];
  for (const c of cases) {
    test(c.name, () => assert.deepEqual(ids(c.history), c.expected));
  }

  test("supersededKeys drops a checking banner with no decision in this history", () => {
    assert.deepEqual(ids([u("u1"), checking("c", "L6"), checking("c2", "L7")], new Set(["L6"])), ["u1", "c2"]);
  });

  test("supersededKeys does not drop decision or wait banners", () => {
    assert.deepEqual(ids([final("f", "L6"), wait("w", "L6")], new Set(["L6"])), ["f", "w"]);
  });

  test("idempotent", () => {
    const h = [u("u1"), checking("c", "L1"), wait("w", "L1"), final("f", "L1"), checking("c2", "L2"), a("a1")];
    const once = collapseCheckingBanners(h);
    assert.deepEqual(collapseCheckingBanners(once), once);
  });

  test("does not mutate its input", () => {
    const h = [checking("c", "L1"), final("f", "L1")];
    collapseCheckingBanners(h);
    assert.deepEqual(h.map((e) => e.id), ["c", "f"]);
  });
});

// ── historyRevDecision (banner live reload) ──────────

describe("historyRevDecision", () => {
  const cases = [
    { name: "first poll records the rev, no reload", args: [null, 3, false], expected: { reload: false, nextRev: 3 } },
    { name: "unchanged rev", args: [3, 3, false], expected: { reload: false, nextRev: 3 } },
    { name: "changed while idle: reload and advance", args: [3, 4, false], expected: { reload: true, nextRev: 4 } },
    { name: "changed while busy: keep the old rev so a later idle poll still reloads", args: [3, 4, true], expected: { reload: false, nextRev: 3 } },
    { name: "no rev from the server", args: [3, undefined, false], expected: { reload: false, nextRev: 3 } },
  ];
  for (const c of cases) test(c.name, () => assert.deepEqual(historyRevDecision(...c.args), c.expected));

  test("a change seen during a busy poll is reloaded on the next idle poll (regression: it used to be consumed)", () => {
    let last = null;
    const polls = [[1, false], [2, true], [2, true], [2, false]];
    const reloads = [];
    for (const [rev, busy] of polls) {
      const d = historyRevDecision(last, rev, busy);
      reloads.push(d.reload);
      last = d.nextRev;
    }
    assert.deepEqual(reloads, [false, false, false, true]);
  });
});

describe("interrupted probe window", () => {
  test("a 1-entry window that ends in a banner cannot see the aborted turn (why the window is larger)", () => {
    const aborted = [{ role: "assistant", toolCalls: [{ name: "bash" }] }, { role: "toolResult", text: "Command aborted" }, { role: "system", banner: true, text: "not evaluated: aborted" }];
    assert.equal(isTranscriptInterrupted(aborted.slice(-1)), false);
    assert.equal(isTranscriptInterrupted(aborted.slice(-INTERRUPTED_PROBE_LIMIT)), true);
    assert.ok(INTERRUPTED_PROBE_LIMIT >= 3);
  });
});

// ── parseSkillBlock ──────────────────────────────────

describe("parseSkillBlock", () => {
  const cases = [
    {
      name: "skill block with args",
      text: '<skill name="gh" location="/path/to/skill.md">\nSkill content here\n</skill>\n\nlist open PRs',
      expected: { name: "gh", location: "/path/to/skill.md", content: "Skill content here", userMessage: "list open PRs" },
    },
    {
      name: "skill block without args",
      text: '<skill name="jira" location="/path/to/jira.md">\nJira skill content\n</skill>',
      expected: { name: "jira", location: "/path/to/jira.md", content: "Jira skill content", userMessage: undefined },
    },
    {
      name: "non-skill text returns null",
      text: "just a regular message",
      expected: null,
    },
    {
      name: "empty string returns null",
      text: "",
      expected: null,
    },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const result = parseSkillBlock(c.text);
      if (c.expected === null) {
        assert.equal(result, null);
      } else {
        assert.equal(result.name, c.expected.name);
        assert.equal(result.location, c.expected.location);
        assert.equal(result.content, c.expected.content);
        assert.equal(result.userMessage, c.expected.userMessage);
      }
    });
  }
});

// ── isSkillRead ──────────────────────────────────────

describe("isSkillRead", () => {
  const cases = [
    { name: "read SKILL.md via path", toolName: "read", args: { path: "/skills/gh/SKILL.md" }, expected: "/skills/gh/SKILL.md" },
    { name: "read SKILL.md via file_path", toolName: "read", args: { file_path: "/skills/gh/SKILL.md" }, expected: "/skills/gh/SKILL.md" },
    { name: "read non-skill file", toolName: "read", args: { path: "/skills/gh/README.md" }, expected: null },
    { name: "bash tool", toolName: "bash", args: { command: "cat SKILL.md" }, expected: null },
    { name: "no args", toolName: "read", args: null, expected: null },
    { name: "empty path", toolName: "read", args: { path: "" }, expected: null },
  ];
  for (const c of cases) {
    test(c.name, () => {
      assert.equal(isSkillRead(c.toolName, c.args), c.expected);
    });
  }
});

// ── parseSkillFrontmatter ────────────────────────────

describe("parseSkillFrontmatter", () => {
  const cases = [
    {
      name: "standard frontmatter",
      text: "---\nname: pr-respond\ndescription: Use when handling\n---\n# PR Respond\n\nSkill content",
      expected: { name: "pr-respond", content: "# PR Respond\n\nSkill content" },
    },
    {
      name: "minimal frontmatter",
      text: "---\nname: gh\n---\nGH content",
      expected: { name: "gh", content: "GH content" },
    },
    {
      name: "no frontmatter",
      text: "Just some markdown content",
      expected: null,
    },
    {
      name: "frontmatter without name",
      text: "---\ndescription: something\n---\ncontent",
      expected: null,
    },
    {
      name: "empty string",
      text: "",
      expected: null,
    },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const result = parseSkillFrontmatter(c.text);
      if (c.expected === null) {
        assert.equal(result, null);
      } else {
        assert.equal(result.name, c.expected.name);
        assert.equal(result.content, c.expected.content);
      }
    });
  }
});

// ── subagentStatus ───────────────────────────────────

describe("subagentStatus", () => {
  const cases = [
    { name: "running (exitCode -1)", result: { exitCode: -1 }, expected: "running" },
    { name: "done (exitCode 0)", result: { exitCode: 0 }, expected: "done" },
    { name: "error (non-zero exit)", result: { exitCode: 1 }, expected: "error" },
    { name: "error (stopReason error)", result: { exitCode: 0, stopReason: "error" }, expected: "error" },
    { name: "error (stopReason aborted)", result: { exitCode: 0, stopReason: "aborted" }, expected: "error" },
    { name: "done (stopReason stop)", result: { exitCode: 0, stopReason: "stop" }, expected: "done" },
  ];
  for (const c of cases) {
    test(c.name, () => {
      assert.equal(subagentStatus(c.result), c.expected);
    });
  }
});

// ── extractSubagentViews ─────────────────────────────

describe("extractSubagentViews", () => {
  test("single mode", () => {
    const details = {
      mode: "single",
      results: [{
        agent: "vision", task: "look at screenshot", exitCode: 0,
        model: "qwen", usage: { input: 100, turns: 3 }, messages: [{ role: "user", content: "hi" }],
      }],
    };
    const views = extractSubagentViews("tc-1", details);
    assert.equal(views.length, 1);
    assert.equal(views[0].id, "tc-1-0");
    assert.equal(views[0].agent, "vision");
    assert.equal(views[0].status, "done");
    assert.equal(views[0].messages.length, 1);
  });

  test("parallel mode", () => {
    const details = {
      mode: "parallel",
      results: [
        { agent: "runner", task: "task A", exitCode: 0, usage: {}, messages: [] },
        { agent: "runner", task: "task B", exitCode: -1, usage: {}, messages: [] },
      ],
    };
    const views = extractSubagentViews("tc-2", details);
    assert.equal(views.length, 2);
    assert.equal(views[0].id, "tc-2-0");
    assert.equal(views[1].id, "tc-2-1");
    assert.equal(views[0].status, "done");
    assert.equal(views[1].status, "running");
  });

  test("null details returns empty", () => {
    assert.deepEqual(extractSubagentViews("tc-3", null), []);
  });

  test("missing results returns empty", () => {
    assert.deepEqual(extractSubagentViews("tc-4", { mode: "single" }), []);
  });

  test("result with missing fields gets defaults", () => {
    const views = extractSubagentViews("tc-5", { results: [{}] });
    assert.equal(views[0].agent, "unknown");
    assert.equal(views[0].task, "");
    assert.equal(views[0].status, "done");
    assert.equal(views[0].model, "");
    assert.deepEqual(views[0].messages, []);
  });

  test("each view carries its toolCallId and index (the transcript fetch key)", () => {
    const views = extractSubagentViews("tc-6", { results: [{ messages: [] }, { messages: [] }] });
    assert.deepEqual(views.map((v) => [v.toolCallId, v.index]), [["tc-6", 0], ["tc-6", 1]]);
  });

  test("a result without `messages` (slimmed) is lazy; one with messages is not", () => {
    const views = extractSubagentViews("tc-7", {
      results: [{ agent: "a", exitCode: 0 }, { agent: "b", exitCode: 0, messages: [{ role: "user", content: "hi" }] }],
    });
    assert.equal(views[0].lazy, true);
    assert.deepEqual(views[0].messages, []);
    assert.equal(views[1].lazy, false);
    assert.equal(views[1].messages.length, 1);
  });
});

// ── slimSubagentDetails ──────────────────────────────

describe("slimSubagentDetails", () => {
  const details = () => ({
    mode: "parallel",
    agentScope: "user",
    results: [
      { agent: "runner", task: "A", exitCode: 0, stopReason: "stop", model: "m", usage: { input: 1, turns: 2 }, messages: [{ role: "user", content: "x" }] },
      { agent: "vision", task: "B", exitCode: -1, usage: { input: 3 }, messages: [] },
    ],
  });

  test("drops every results[i].messages and keeps every other field", () => {
    const slim = slimSubagentDetails(details());
    assert.deepEqual(slim, {
      mode: "parallel",
      agentScope: "user",
      results: [
        { agent: "runner", task: "A", exitCode: 0, stopReason: "stop", model: "m", usage: { input: 1, turns: 2 } },
        { agent: "vision", task: "B", exitCode: -1, usage: { input: 3 } },
      ],
    });
    for (const r of slim.results) assert.equal("messages" in r, false);
  });

  test("returns new objects and never mutates its input", () => {
    const input = details();
    const before = structuredClone(input);
    const slim = slimSubagentDetails(input);
    assert.notEqual(slim, input);
    assert.notEqual(slim.results, input.results);
    assert.notEqual(slim.results[0], input.results[0]);
    assert.deepEqual(input, before);
  });

  test("details without a results array and non-object results pass through", () => {
    assert.equal(slimSubagentDetails(null), null);
    const noResults = { mode: "single" };
    assert.equal(slimSubagentDetails(noResults), noResults);
    assert.deepEqual(slimSubagentDetails({ results: ["s", null] }), { results: ["s", null] });
  });
});

// ── parseSubagentMessages ────────────────────────────

describe("parseSubagentMessages", () => {
  test("basic conversation", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Task: do something" }] },
      { role: "assistant", content: [
        { type: "thinking", thinking: "Let me think" },
        { type: "text", text: "Working on it" },
        { type: "toolCall", id: "tc-a", name: "bash", arguments: { command: "ls" } },
      ] },
      { role: "toolResult", toolCallId: "tc-a", toolName: "bash", content: [{ type: "text", text: "file1\nfile2" }] },
      { role: "assistant", content: [{ type: "text", text: "Done" }] },
    ];
    const entries = parseSubagentMessages(messages);
    assert.equal(entries.length, 4);
    assert.equal(entries[0].role, "user");
    assert.equal(entries[0].text, "Task: do something");
    assert.equal(entries[1].role, "assistant");
    assert.equal(entries[1].thinking, "Let me think");
    assert.equal(entries[1].text, "Working on it");
    assert.equal(entries[1].toolCalls.length, 1);
    assert.equal(entries[1].toolCalls[0].name, "bash");
    assert.equal(entries[2].role, "toolResult");
    assert.equal(entries[2].text, "file1\nfile2");
    assert.equal(entries[2].toolCallId, "tc-a");
    assert.equal(entries[3].text, "Done");
  });

  test("empty messages", () => {
    assert.deepEqual(parseSubagentMessages([]), []);
  });

  test("null messages", () => {
    assert.deepEqual(parseSubagentMessages(null), []);
  });

  test("skips entries with no content", () => {
    const messages = [
      { role: "assistant", content: [] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
    ];
    const entries = parseSubagentMessages(messages);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, "hello");
  });

  test("string content", () => {
    const messages = [{ role: "user", content: "plain text" }];
    const entries = parseSubagentMessages(messages);
    assert.equal(entries[0].text, "plain text");
  });
});
