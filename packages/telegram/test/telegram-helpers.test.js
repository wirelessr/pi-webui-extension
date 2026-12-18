import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildSessionKeyboard,
  findSessionByPid,
  formatDone,
  isAuthorized,
  normalizeState,
  parseCommand,
  resolveForwardCommand,
  resultTexts,
  sessionLabel,
  sessionTag,
  splitMessage,
} from "../src/telegram-helpers.js";

describe("isAuthorized", () => {
  const msg = (chat, from) => ({ message: { chat: { id: chat }, from: { id: from }, text: "x" } });
  const cb = (chat, from) => ({ callback_query: { from: { id: from }, message: { chat: { id: chat } } } });
  const cases = [
    { name: "matching message", update: msg(5, 5), allowed: "5", expected: true },
    { name: "numeric vs string id", update: msg(5, 5), allowed: 5, expected: true },
    { name: "matching callback", update: cb(5, 5), allowed: "5", expected: true },
    { name: "wrong chat", update: msg(6, 5), allowed: "5", expected: false },
    { name: "right chat, other sender (group)", update: msg(5, 9), allowed: "5", expected: false },
    { name: "callback from other sender", update: cb(5, 9), allowed: "5", expected: false },
    { name: "unconfigured id rejects everything", update: msg(5, 5), allowed: "", expected: false },
    { name: "undefined id rejects everything", update: msg(5, 5), allowed: undefined, expected: false },
    { name: "update without message", update: { edited_message: {} }, allowed: "5", expected: false },
    { name: "null update", update: null, allowed: "5", expected: false },
  ];
  for (const c of cases) test(c.name, () => assert.equal(isAuthorized(c.update, c.allowed), c.expected));
});

describe("splitMessage", () => {
  test("short text is one chunk", () => assert.deepEqual(splitMessage("hi"), ["hi"]));
  test("empty text yields no chunks", () => assert.deepEqual(splitMessage(""), []));
  test("prefers newline boundaries and keeps all content", () => {
    const text = `${"a".repeat(60)}\n${"b".repeat(60)}`;
    const out = splitMessage(text, 100);
    assert.deepEqual(out, ["a".repeat(60), "b".repeat(60)]);
  });
  test("hard cuts when there is no usable newline", () => {
    const out = splitMessage("x".repeat(250), 100);
    assert.deepEqual(out.map((c) => c.length), [100, 100, 50]);
    assert.equal(out.join(""), "x".repeat(250));
  });
  test("a newline too early to be useful does not cause tiny chunks", () => {
    const out = splitMessage(`a\n${"b".repeat(150)}`, 100);
    assert.equal(out[0].length, 100);
  });
});

describe("parseCommand", () => {
  const cases = [
    { text: "/sessions", expected: { cmd: "sessions", args: "" } },
    { text: "/new ~/proj", expected: { cmd: "new", args: "~/proj" } },
    { text: "/NEW@MyBot  /tmp/x ", expected: { cmd: "new", args: "/tmp/x" } },
    { text: "/rename two words", expected: { cmd: "rename", args: "two words" } },
    { text: "/code-review x", expected: { cmd: "code-review", args: "x" } },
    { text: "plain text", expected: null },
    { text: "see /sessions", expected: null },
    { text: "", expected: null },
    { text: undefined, expected: null },
  ];
  for (const c of cases) test(String(c.text), () => assert.deepEqual(parseCommand(c.text), c.expected));
});

describe("sessionTag", () => {
  test("name wins", () => assert.equal(sessionTag({ sessionId: "abcdefghij", sessionName: "fix bug" }), "fix bug"));
  test("short id when unnamed", () => assert.equal(sessionTag({ sessionId: "abcdefghij" }), "abcdefgh"));
});

describe("sessionLabel", () => {
  test("name, cwd basename, busy marker", () =>
    assert.equal(sessionLabel({ sessionId: "abcdefghij", sessionName: "fix bug", cwd: "/a/b/proj", busy: true }), "[busy] fix bug (proj)"));
  test("falls back to short id, no cwd", () =>
    assert.equal(sessionLabel({ sessionId: "abcdefghij", sessionName: null, cwd: null }), "abcdefgh"));
  test("root cwd", () => assert.equal(sessionLabel({ sessionId: "abcdefghij", cwd: "/" }), "abcdefgh (/)"));
});

describe("buildSessionKeyboard", () => {
  test("one row per session, current marked, callback carries id", () => {
    const kb = buildSessionKeyboard(
      [
        { sessionId: "s1", sessionName: "one" },
        { sessionId: "s2", sessionName: "two" },
      ],
      "s2",
    );
    assert.deepEqual(kb.inline_keyboard, [
      [{ text: "one", callback_data: "sel:s1" }],
      [{ text: "* two", callback_data: "sel:s2" }],
    ]);
  });
});

describe("resultTexts", () => {
  const CURSOR = Date.parse("2026-12-03T01:44:00.000Z");
  const at = (s) => `2026-12-03T01:${s}Z`;
  const call = [{ id: "c1", name: "bash", arguments: {} }];
  const cases = [
    {
      name: "multi-exchange run delivers every result in order",
      history: [
        { role: "assistant", text: "old reply", timestamp: at("43:59.000") },
        { role: "user", text: "[wake-me] census", timestamp: at("44:29.000") },
        { role: "assistant", text: "prod census done", timestamp: at("46:15.604") },
        { role: "user", text: "[wake-me] census", timestamp: at("46:15.608") },
        { role: "assistant", text: "checking", toolCalls: call, timestamp: at("46:16.000") },
        { role: "toolResult", text: "ok", timestamp: at("46:17.000") },
        { role: "assistant", text: "duplicate notification", timestamp: at("46:30.000") },
      ],
      expected: ["prod census done", "duplicate notification"],
    },
    {
      name: "narration with tool calls is not sent",
      history: [
        { role: "assistant", text: "let me look", toolCalls: call, timestamp: at("45:00.000") },
        { role: "assistant", text: "answer", timestamp: at("45:01.000") },
      ],
      expected: ["answer"],
    },
    {
      name: "tool-only tail",
      history: [
        { role: "assistant", text: "answer", timestamp: at("43:00.000") },
        { role: "assistant", toolCalls: call, timestamp: at("45:00.000") },
        { role: "toolResult", text: "r", timestamp: at("45:01.000") },
      ],
      expected: ["(no text reply)"],
    },
    {
      name: "only a system banner after the cursor",
      history: [
        { role: "assistant", text: "answer", timestamp: at("43:00.000") },
        { role: "system", banner: true, text: "scg ok", timestamp: at("45:00.000") },
      ],
      expected: [],
    },
    {
      name: "no new entries",
      history: [
        { role: "user", text: "q", timestamp: at("43:00.000") },
        { role: "assistant", text: "answer", timestamp: at("44:00.000") },
      ],
      expected: [],
    },
    {
      name: "entries without a parseable timestamp are not sent",
      history: [
        { role: "assistant", text: "no timestamp" },
        { role: "assistant", text: "bad timestamp", timestamp: "garbage" },
      ],
      expected: [],
    },
  ];
  for (const c of cases) test(c.name, () => assert.deepEqual(resultTexts(c.history, CURSOR), c.expected));
});

describe("resolveForwardCommand", () => {
  const commands = [
    { name: "turbo", source: "prompt" },
    { name: "skill:wiki", source: "skill" },
    { name: "compact", source: "builtin", executable: true },
    { name: "model", source: "builtin", executable: false },
    { name: "tree", source: "builtin" },
  ];
  const cases = [
    { cmd: "turbo", expected: { kind: "template", name: "turbo" } },
    { cmd: "wiki", expected: { kind: "skill", name: "skill:wiki" } },
    { cmd: "compact", expected: { kind: "builtin", name: "compact" } },
    { cmd: "model", expected: null },
    { cmd: "tree", expected: null },
    { cmd: "stauts", expected: null },
    { cmd: "turbo", commands: null, expected: null },
  ];
  for (const c of cases) {
    test(`${c.cmd} (${c.commands === null ? "no list" : "commands"})`, () =>
      assert.deepEqual(resolveForwardCommand(c.commands === null ? null : commands, c.cmd), c.expected));
  }
  test("a bridge builtin missing from /api/commands resolves by name", () =>
    assert.deepEqual(
      resolveForwardCommand([{ name: "turbo", source: "prompt" }], "compact", ["compact"]),
      { kind: "builtin", name: "compact" },
    ));
  test("commands list builtin still resolves without bridgeBuiltins", () =>
    assert.deepEqual(resolveForwardCommand(commands, "compact"), { kind: "builtin", name: "compact" }));
  test("bridgeBuiltins do not open arbitrary names", () =>
    assert.equal(resolveForwardCommand([], "stauts", ["compact"]), null));
});

describe("formatDone", () => {
  test("text wins", () => assert.equal(formatDone({ text: "hello", toolCalls: ["a"] }), "hello"));
  test("whitespace-only text with tool calls", () => assert.equal(formatDone({ text: " ", toolCalls: ["a", "b"] }), "(no text reply; 2 tool calls)"));
  test("single tool call is singular", () => assert.equal(formatDone({ toolCalls: ["a"] }), "(no text reply; 1 tool call)"));
  test("nothing at all", () => assert.equal(formatDone({}), "(no text reply)"));
});

describe("findSessionByPid", () => {
  const sessions = [{ sessionId: "a", pid: 1 }, { sessionId: "b", pid: 2 }];
  test("match", () => assert.equal(findSessionByPid(sessions, 2).sessionId, "b"));
  test("miss", () => assert.equal(findSessionByPid(sessions, 3), null));
});

describe("normalizeState", () => {
  const cases = [
    { raw: { selected: "s1" }, expected: { selected: "s1" } },
    { raw: { selected: "" }, expected: { selected: null } },
    { raw: { selected: 5 }, expected: { selected: null } },
    { raw: {}, expected: { selected: null } },
    { raw: null, expected: { selected: null } },
    { raw: "junk", expected: { selected: null } },
  ];
  for (const c of cases) test(JSON.stringify(c.raw), () => assert.deepEqual(normalizeState(c.raw), c.expected));
});
