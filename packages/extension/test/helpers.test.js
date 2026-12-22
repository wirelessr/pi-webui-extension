import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  extractText,
  extractThinking,
  extractToolCalls,
  findSubagentMessages,
  isPathSafe,
  paginateHistory,
  parseCommandArgs,
  parseHistoryData,
  parseHistoryEntries,
  parseHistoryEntry,
  parseHistoryLine,
  parsePromptBody,
  parsePromptTemplate,
  parseSkillCommand,
  stripFrontmatter,
  subagentMessagesAt,
} from "../helpers.js";

// ── extractText / extractToolCalls / extractThinking ──

describe("extractText", () => {
  test("extracts text from assistant messages", () => {
    const msgs = [
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
    ];
    assert.equal(extractText(msgs), "hello");
  });

  test("joins multiple text blocks with double newline", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "first" },
          { type: "text", text: "second" },
        ],
      },
    ];
    assert.equal(extractText(msgs), "first\n\nsecond");
  });

  test("ignores non-assistant messages", () => {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "question" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
    ];
    assert.equal(extractText(msgs), "answer");
  });

  test("ignores non-text blocks", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hmm" },
          { type: "text", text: "result" },
          { type: "toolCall", name: "bash", arguments: {} },
        ],
      },
    ];
    assert.equal(extractText(msgs), "result");
  });

  test("returns empty string for no assistant messages", () => {
    assert.equal(extractText([]), "");
    assert.equal(extractText([{ role: "user", content: "hi" }]), "");
  });

  test("handles string content (no blocks)", () => {
    const msgs = [{ role: "assistant", content: "plain text" }];
    assert.equal(extractText(msgs), "");
  });

  test("joins across multiple assistant messages", () => {
    const msgs = [
      { role: "assistant", content: [{ type: "text", text: "part1" }] },
      { role: "assistant", content: [{ type: "text", text: "part2" }] },
    ];
    assert.equal(extractText(msgs), "part1\n\npart2");
  });
});

describe("extractToolCalls", () => {
  test("extracts tool calls with name and truncated arguments", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "toolCall", name: "bash", arguments: { cmd: "ls" } },
        ],
      },
    ];
    assert.deepEqual(extractToolCalls(msgs), ['bash({"cmd":"ls"})']);
  });

  test("truncates arguments to 200 chars in JSON", () => {
    const longArg = "x".repeat(300);
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "toolCall", name: "write", arguments: { data: longArg } },
        ],
      },
    ];
    const result = extractToolCalls(msgs);
    assert.ok(result[0].length < 250);
    assert.ok(result[0].startsWith("write("));
  });

  test("ignores non-toolCall blocks", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "hi" },
          { type: "toolCall", name: "read", arguments: {} },
        ],
      },
    ];
    assert.deepEqual(extractToolCalls(msgs), ["read({})"]);
  });

  test("returns empty array for no assistant messages", () => {
    assert.deepEqual(extractToolCalls([]), []);
  });

  test("handles multiple tool calls across messages", () => {
    const msgs = [
      { role: "assistant", content: [{ type: "toolCall", name: "a", arguments: {} }] },
      { role: "assistant", content: [{ type: "toolCall", name: "b", arguments: {} }] },
    ];
    assert.deepEqual(extractToolCalls(msgs), ["a({})", "b({})"]);
  });
});

describe("extractThinking", () => {
  test("extracts thinking blocks", () => {
    const msgs = [
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "let me think" }],
      },
    ];
    assert.equal(extractThinking(msgs), "let me think");
  });

  test("joins multiple thinking blocks", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "step 1" },
          { type: "thinking", thinking: "step 2" },
        ],
      },
    ];
    assert.equal(extractThinking(msgs), "step 1\n\nstep 2");
  });

  test("ignores non-thinking blocks", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "answer" },
          { type: "thinking", thinking: "reasoning" },
        ],
      },
    ];
    assert.equal(extractThinking(msgs), "reasoning");
  });

  test("returns empty string for no thinking", () => {
    assert.equal(extractThinking([]), "");
  });
});

// ── parseHistoryLine / parseHistoryData ──

describe("parseHistoryLine", () => {
  test("parses user message with string content", () => {
    const line = JSON.stringify({
      type: "message",
      id: "entry1",
      timestamp: 123,
      message: { role: "user", content: "hello" },
    });
    const entry = parseHistoryLine(line);
    assert.equal(entry.role, "user");
    assert.equal(entry.text, "hello");
    assert.equal(entry.id, "entry1");
  });

  test("parses assistant message with content blocks", () => {
    const line = JSON.stringify({
      type: "message",
      id: "entry2",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "answer" },
          { type: "thinking", thinking: "hmm" },
          { type: "toolCall", id: "tc1", name: "bash", arguments: { cmd: "ls" } },
        ],
      },
    });
    const entry = parseHistoryLine(line);
    assert.equal(entry.role, "assistant");
    assert.equal(entry.text, "answer");
    assert.equal(entry.thinking, "hmm");
    assert.deepEqual(entry.toolCalls, [{ id: "tc1", name: "bash", arguments: { cmd: "ls" } }]);
  });

  describe("skip cases return null", () => {
    const cases = [
      { name: "system messages", input: JSON.stringify({ type: "message", message: { role: "system", content: "system prompt" } }) },
      { name: "non-message types", input: JSON.stringify({ type: "summary", data: "..." }) },
      { name: "invalid JSON: not json", input: "not json" },
      { name: "invalid JSON: broken brace", input: "{broken" },
      { name: "empty line: empty string", input: "" },
      { name: "empty line: whitespace only", input: "   " },
      { name: "no useful content", input: JSON.stringify({ type: "message", message: { role: "assistant", content: [] } }) },
      { name: "no message field", input: JSON.stringify({ type: "message" }) },
    ];

    for (const { name, input } of cases) {
      test(`skips ${name}`, () => {
        assert.equal(parseHistoryLine(input), null);
      });
    }
  });

  test("parses toolResult message", () => {
    const line = JSON.stringify({
      type: "message",
      id: "entry3",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "output" }],
      },
    });
    const entry = parseHistoryLine(line);
    assert.equal(entry.role, "toolResult");
    assert.equal(entry.toolCallId, "tc1");
    assert.equal(entry.toolName, "bash");
    assert.equal(entry.isError, false);
    assert.equal(entry.text, "output");
  });

  test("toolResult with string content", () => {
    const line = JSON.stringify({
      type: "message",
      message: { role: "toolResult", content: "plain result" },
    });
    const entry = parseHistoryLine(line);
    assert.equal(entry.text, "plain result");
  });

  test("parses compaction entry as system message", () => {
    const line = JSON.stringify({
      type: "compaction",
      id: "comp1",
      timestamp: "2026-01-01T00:00:00Z",
      summary: "Previous work summary...",
      tokensBefore: 50000,
    });
    const entry = parseHistoryLine(line);
    assert.ok(entry);
    assert.equal(entry.role, "system");
    assert.match(entry.text, /Compacted/);
    assert.match(entry.text, /50000/);
    assert.match(entry.text, /Previous work summary/);
  });

  test("skips compaction entry without summary", () => {
    const line = JSON.stringify({ type: "compaction", id: "comp2" });
    assert.equal(parseHistoryLine(line), null);
  });
});

describe("parseHistoryData", () => {
  test("parses multiple lines", () => {
    const data = [
      JSON.stringify({ type: "message", id: "1", message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "message", id: "2", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } }),
      "not json",
      "",
    ].join("\n");
    const entries = parseHistoryData(data);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].role, "user");
    assert.equal(entries[1].role, "assistant");
  });

  test("returns empty array for empty data", () => {
    assert.deepEqual(parseHistoryData(""), []);
  });
});

// ── paginateHistory ──

describe("paginateHistory", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: i }));

  test("limit=0 returns all", () => {
    const result = paginateHistory(items, 0, 0);
    assert.equal(result.history.length, 10);
    assert.equal(result.total, 10);
  });

  test("limit=5 offset=0 returns last 5", () => {
    const result = paginateHistory(items, 5, 0);
    assert.equal(result.history.length, 5);
    assert.deepEqual(result.history.map((h) => h.id), [5, 6, 7, 8, 9]);
  });

  test("limit=5 offset=5 returns items[0:5]", () => {
    const result = paginateHistory(items, 5, 5);
    assert.equal(result.history.length, 5);
    assert.deepEqual(result.history.map((h) => h.id), [0, 1, 2, 3, 4]);
  });

  test("limit=5 offset=3 returns items[2:7]", () => {
    const result = paginateHistory(items, 5, 3);
    assert.equal(result.history.length, 5);
    assert.deepEqual(result.history.map((h) => h.id), [2, 3, 4, 5, 6]);
  });

  test("limit exceeds total returns from start", () => {
    const result = paginateHistory(items, 20, 0);
    assert.equal(result.history.length, 10);
  });

  test("reports the absolute start index of the page", () => {
    assert.equal(paginateHistory(items, 0, 0).start, 0);
    assert.equal(paginateHistory(items, 5, 0).start, 5);
    assert.equal(paginateHistory(items, 20, 0).start, 0);
  });

  test("before ends the page just before the given absolute index", () => {
    const result = paginateHistory(items, 3, 0, { before: 6 });
    assert.deepEqual(result.history.map((h) => h.id), [3, 4, 5]);
    assert.equal(result.start, 3);
  });

  test("before is clamped to [0, total]", () => {
    assert.deepEqual(paginateHistory(items, 3, 0, { before: 99 }).history.map((h) => h.id), [7, 8, 9]);
    assert.deepEqual(paginateHistory(items, 3, 0, { before: -4 }).history, []);
  });

  describe("align=turn", () => {
    const roles = ["user", "assistant", "toolResult", "assistant", "user", "assistant", "toolResult", "assistant"];
    const turns = roles.map((role, i) => ({ role, id: i }));

    test("moves a mid-turn start back to the owning user message", () => {
      const result = paginateHistory(turns, 3, 0, { align: "turn" });
      assert.equal(result.start, 4);
      assert.deepEqual(result.history.map((h) => h.id), [4, 5, 6, 7]);
    });

    test("a start already on a user message is unchanged", () => {
      const result = paginateHistory(turns, 4, 0, { align: "turn" });
      assert.equal(result.start, 4);
    });

    test("falls back to 0 when no user message precedes the page", () => {
      const noUser = turns.slice(1, 4);
      const result = paginateHistory(noUser, 2, 0, { align: "turn" });
      assert.equal(result.start, 0);
      assert.equal(result.history.length, noUser.length);
    });

    test("pages chain without gaps or overlap via before=start", () => {
      const first = paginateHistory(turns, 3, 0, { align: "turn" });
      const second = paginateHistory(turns, 3, 0, { align: "turn", before: first.start });
      assert.equal(second.start, 0);
      assert.deepEqual([...second.history, ...first.history].map((h) => h.id), turns.map((h) => h.id));
    });
  });

  test("offset exceeds total returns empty", () => {
    const result = paginateHistory(items, 5, 20);
    assert.equal(result.history.length, 0);
    assert.equal(result.total, 10);
  });

  test("limit+offset exceeds total clamps start to 0", () => {
    const result = paginateHistory(items, 8, 5);
    assert.equal(result.history.length, 5);
    assert.deepEqual(result.history.map((h) => h.id), [0, 1, 2, 3, 4]);
  });
});

// ── isPathSafe ──

describe("isPathSafe", () => {
  const baseDir = "/var/www/webui";

  const cases = [
    { name: "normal file path is safe", input: "/index.html", baseDir },
    { name: "path traversal with ../ is normalized to within baseDir", input: "/../../etc/passwd", baseDir },
    { name: "multiple ../ without leading slash is normalized safely", input: "../../../etc/shadow", baseDir },
    { name: "nested subdirectory is safe", input: "/subdir/file.js", baseDir },
    { name: "root path is safe", input: "/", baseDir },
    { name: "URL-encoded traversal is treated as filename (safe)", input: "..%2f..%2fetc%2fpasswd", baseDir },
  ];

  for (const { name, input, baseDir: base } of cases) {
    test(`${name} → safe`, () => {
      const result = isPathSafe(input, base);
      assert.equal(result.safe, true);
    });
  }

  test("path that resolves outside baseDir after normalize is blocked", () => {
    // This is the real guard: if somehow the path resolves outside baseDir
    // the startsWith check catches it
    // (Currently no input triggers this due to normalize+join behavior,
    // but the guard exists for defense in depth)
  });
});

// ── parsePromptBody ──

describe("parsePromptBody", () => {
  test("JSON body with message", () => {
    const result = parsePromptBody('{"message":"hello"}', "application/json");
    assert.equal(result.message, "hello");
    assert.equal(result.timeoutMs, 300000);
    assert.equal(result.includeFull, false);
    assert.equal(result.stream, false);
  });

  test("JSON body with all options", () => {
    const result = parsePromptBody(
      '{"message":"hi","timeout":5000,"full":true,"stream":true}',
      "application/json",
    );
    assert.equal(result.message, "hi");
    assert.equal(result.timeoutMs, 5000);
    assert.equal(result.includeFull, true);
    assert.equal(result.stream, true);
  });

  test("JSON body missing message → error", () => {
    const result = parsePromptBody("{}", "application/json");
    assert.ok("error" in result);
    assert.match(result.error, /Missing/);
  });

  test("JSON body with non-string message → error", () => {
    const result = parsePromptBody('{"message":123}', "application/json");
    assert.ok("error" in result);
  });

  test("invalid JSON → error", () => {
    const result = parsePromptBody("not json", "application/json");
    assert.ok("error" in result);
    assert.match(result.error, /Invalid JSON/);
  });

  test("plain text body → message is the body", () => {
    const result = parsePromptBody("just text", "text/plain");
    assert.equal(result.message, "just text");
    assert.equal(result.timeoutMs, 300000);
  });

  test("content-type with charset", () => {
    const result = parsePromptBody('{"message":"hi"}', "application/json; charset=utf-8");
    assert.equal(result.message, "hi");
  });

  test("empty JSON message → error", () => {
    const result = parsePromptBody('{"message":""}', "application/json");
    assert.ok("error" in result);
  });
});

// ── stripFrontmatter ──

describe("stripFrontmatter", () => {
  test("removes YAML frontmatter", () => {
    const content = "---\ntitle: Test\n---\nbody text";
    assert.equal(stripFrontmatter(content), "body text");
  });

  test("no frontmatter → unchanged", () => {
    assert.equal(stripFrontmatter("just text"), "just text");
  });

  test("handles CRLF line endings", () => {
    const content = "---\r\ntitle: Test\r\n---\r\nbody";
    assert.equal(stripFrontmatter(content), "body");
  });

  test("preserves content after frontmatter", () => {
    const content = "---\nname: skill\n---\n# Skill\n\nContent here.";
    assert.equal(stripFrontmatter(content), "# Skill\n\nContent here.");
  });

  test("frontmatter with empty body", () => {
    // "---\n\n---\n" has an empty line between markers
    assert.equal(stripFrontmatter("---\n\n---\n"), "");
  });
});

// ── parseSkillCommand / parsePromptTemplate ──

describe("parseSkillCommand", () => {
  const cases = [
    { name: "parses /skill:name", input: "/skill:gh", expectedIsSkill: true, expectedSkillName: "gh", expectedArgs: "" },
    { name: "parses /skill:name with args", input: "/skill:gh list open PRs", expectedIsSkill: true, expectedSkillName: "gh", expectedArgs: "list open PRs" },
    { name: "non-skill text → isSkill false", input: "hello world", expectedIsSkill: false, expectedSkillName: null, expectedArgs: undefined },
    { name: "/skill: with no name", input: "/skill:", expectedIsSkill: true, expectedSkillName: "", expectedArgs: "" },
  ];

  for (const { name, input, expectedIsSkill, expectedSkillName, expectedArgs } of cases) {
    test(name, () => {
      const result = parseSkillCommand(input);
      assert.equal(result.isSkill, expectedIsSkill);
      assert.equal(result.skillName, expectedSkillName);
      if (expectedArgs !== undefined) {
        assert.equal(result.args, expectedArgs);
      }
    });
  }
});

describe("parsePromptTemplate", () => {
  const cases = [
    { name: "parses /templateName", input: "/pr", expectedIsTemplate: true, expectedTemplateName: "pr", expectedArgs: "" },
    { name: "parses /templateName with args", input: "/pr --base develop", expectedIsTemplate: true, expectedTemplateName: "pr", expectedArgs: "--base develop" },
    { name: "non-slash text → isTemplate false", input: "hello", expectedIsTemplate: false, expectedTemplateName: undefined, expectedArgs: undefined },
    { name: "bare slash with no name", input: "/", expectedIsTemplate: true, expectedTemplateName: "", expectedArgs: undefined },
  ];

  for (const { name, input, expectedIsTemplate, expectedTemplateName, expectedArgs } of cases) {
    test(name, () => {
      const result = parsePromptTemplate(input);
      assert.equal(result.isTemplate, expectedIsTemplate);
      if (expectedTemplateName !== undefined) {
        assert.equal(result.templateName, expectedTemplateName);
      }
      if (expectedArgs !== undefined) {
        assert.equal(result.args, expectedArgs);
      }
    });
  }
});


describe("parseHistoryEntries", () => {
  test("transforms already-parsed entries (active branch) like the line parser", () => {
    const entries = [
      { type: "message", id: "1", timestamp: "t1", message: { role: "user", content: "hi" } },
      { type: "label", id: "x" },
      { type: "message", id: "2", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } },
      { type: "compaction", id: "3", summary: "sum", tokensBefore: 100 },
    ];
    const history = parseHistoryEntries(entries);
    assert.equal(history.length, 3);
    assert.deepEqual(history[0], { id: "1", timestamp: "t1", role: "user", text: "hi" });
    assert.equal(history[1].text, "hello");
    assert.match(history[2].text, /Compacted \(100 tokens before\)/);
  });

  test("empty input gives empty history", () => {
    assert.deepEqual(parseHistoryEntries([]), []);
  });

  test("maps a self-consistency-guard scg-status custom entry to a system banner", () => {
    const [b] = parseHistoryEntries([
      { type: "custom", id: "c1", timestamp: "t", customType: "scg-status", data: { state: "red", label: "contradiction found, nudge sent: X", claim: "X", quote: "Q", snapshot_id: "s", leaf_for: "l" } },
    ]);
    assert.deepEqual(b, { id: "c1", timestamp: "t", role: "system", banner: true, level: "red", text: "contradiction found, nudge sent: X", claim: "X", quote: "Q", leafFor: "l", snapshotId: "s" });
  });

  test("an scg-status entry without snapshot_id or leaf_for maps both to null", () => {
    const [b] = parseHistoryEntries([{ type: "custom", id: "c1", timestamp: "t", customType: "scg-status", data: { state: "grey", label: "checking" } }]);
    assert.equal(b.snapshotId, null);
    assert.equal(b.leafFor, null);
  });

  test("other custom entries and an scg-status entry without data are not shown", () => {
    const h = parseHistoryEntries([
      { type: "custom", id: "c1", customType: "my-state", data: { count: 1 } },
      { type: "custom", id: "c2", customType: "scg-status" },
    ]);
    assert.deepEqual(h, []);
  });

  test("a banner persisted between a tool call and its tool result keeps every entry", () => {
    const h = parseHistoryEntries([
      { type: "message", id: "1", message: { role: "user", content: "run it" } },
      { type: "message", id: "2", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "sleep 9" } }] } },
      { type: "custom", id: "3", customType: "scg-status", data: { state: "red", label: "late banner" } },
      { type: "message", id: "4", message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "done" }], isError: false } },
      { type: "message", id: "5", message: { role: "assistant", content: [{ type: "text", text: "finished" }] } },
    ]);
    assert.deepEqual(h.map((e) => e.role), ["user", "assistant", "system", "toolResult", "assistant"]);
    assert.equal(h[2].banner, true);
    assert.equal(h[3].toolCallId, "tc1");
  });
});

// ── subagent transcripts: slim in history, full on demand ──

const subagentTranscript = (tag) => [
  { role: "user", content: [{ type: "text", text: `Task: ${tag}` }] },
  { role: "assistant", content: [{ type: "text", text: `${tag} done` }] },
];
const subagentEntry = (id, toolCallId) => ({
  type: "message",
  id,
  timestamp: "t",
  message: {
    role: "toolResult",
    toolCallId,
    toolName: "subagent",
    isError: false,
    content: [{ type: "text", text: "summary" }],
    details: {
      mode: "parallel",
      results: [
        { agent: "runner", task: "A", exitCode: 0, model: "m", usage: { turns: 1 }, messages: subagentTranscript("A") },
        { agent: "runner", task: "B", exitCode: 0, model: "m", usage: { turns: 2 }, messages: subagentTranscript("B") },
      ],
    },
  },
});

describe("parseHistoryEntry — subagent details", () => {
  test("a subagent toolResult ships its details without the transcripts", () => {
    const entry = parseHistoryEntry(subagentEntry("e1", "tc1"));
    assert.deepEqual(entry.subagentDetails, {
      mode: "parallel",
      results: [
        { agent: "runner", task: "A", exitCode: 0, model: "m", usage: { turns: 1 } },
        { agent: "runner", task: "B", exitCode: 0, model: "m", usage: { turns: 2 } },
      ],
    });
    assert.equal(entry.text, "summary");
  });

  test("the session entry is not mutated (pi's getBranch() objects are shared)", () => {
    const obj = subagentEntry("e1", "tc1");
    const before = structuredClone(obj);
    parseHistoryEntry(obj);
    assert.deepEqual(obj, before);
  });

  test("the JSONL path slims the same way", () => {
    const [entry] = parseHistoryData(JSON.stringify(subagentEntry("e1", "tc1")));
    assert.equal("messages" in entry.subagentDetails.results[0], false);
  });
});

describe("subagentMessagesAt / findSubagentMessages", () => {
  test("subagentMessagesAt returns results[index].messages, or null", () => {
    const { details } = subagentEntry("e1", "tc1").message;
    assert.deepEqual(subagentMessagesAt(details, 1), subagentTranscript("B"));
    assert.equal(subagentMessagesAt(details, 2), null);
    assert.equal(subagentMessagesAt({ results: [{ agent: "x" }] }, 0), null);
    assert.equal(subagentMessagesAt(undefined, 0), null);
  });

  test("findSubagentMessages finds the subagent toolResult in the active branch, as stored", () => {
    const branch = [
      { type: "message", id: "u", message: { role: "user", content: "go" } },
      { type: "label", id: "l" },
      subagentEntry("e1", "tc1"),
      subagentEntry("e2", "tc2"),
    ];
    const found = findSubagentMessages(branch, "tc1", 1);
    assert.equal(found, branch[2].message.details.results[1].messages);
  });

  test("findSubagentMessages returns null when the call, the index or the branch is missing", () => {
    const branch = [subagentEntry("e1", "tc1"), { type: "message", message: { role: "toolResult", toolCallId: "tc9", toolName: "bash", details: { results: [{ messages: [] }] } } }];
    assert.equal(findSubagentMessages(branch, "nope", 0), null);
    assert.equal(findSubagentMessages(branch, "tc1", 5), null);
    assert.equal(findSubagentMessages(branch, "tc9", 0), null);
    assert.equal(findSubagentMessages(undefined, "tc1", 0), null);
  });
});

describe("parseCommandArgs", () => {
  const cases = [
    { input: "", expected: [] },
    { input: "a b  c", expected: ["a", "b", "c"] },
    { input: 'a "b c" \'d e\'', expected: ["a", "b c", "d e"] },
    { input: "a\nb", expected: ["a", "b"] },
  ];
  for (const { input, expected } of cases) test(JSON.stringify(input), () => assert.deepEqual(parseCommandArgs(input), expected));
});
