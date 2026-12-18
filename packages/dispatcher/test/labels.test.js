import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { addLabelsToName, buildName, extractLabels, labelsInName, matchSessions, nameHasAll, parseLabelList, removeLabelsFromName } from "../src/labels.js";

describe("extractLabels", () => {
  const cases = [
    ["Jira key", "please look at ENG-123456 today", ["ENG-123456"]],
    ["several keys in order, deduped", "OBS-1 then ENG-2 and OBS-1 again", ["OBS-1", "ENG-2"]],
    ["lowercase key is not a label", "eng-123", []],
    ["PR URL normalizes to repo#N", "review https://github.com/netSkope/service/pull/107231/files please", ["service#107231"]],
    ["owner/repo#N", "see netSkope/client-oppy#42", ["client-oppy#42"]],
    ["repo#N", "approve service#9", ["service#9"]],
    ["bare #N is ambiguous and ignored", "approve #9", []],
    ["xservice#12 is not service#12", "xservice#12", ["xservice#12"]],
    ["repo#12abc is not a label", "service#12abc", []],
    ["mixed, order of appearance", "ENG-1 for https://github.com/o/r/pull/3 and r#4", ["ENG-1", "r#3", "r#4"]],
    ["URL and its short form dedupe", "https://github.com/o/service/pull/5 = service#5", ["service#5"]],
    ["null text", null, []],
  ];
  for (const [name, text, want] of cases) test(name, () => assert.deepEqual(extractLabels(text), want));
});

describe("matching", () => {
  const sessions = [
    { sessionId: "a", sessionName: "service#1 fix" },
    { sessionId: "b", sessionName: "service#12 review" },
    { sessionId: "c", sessionName: "ENG-7 service#12 approve" },
    { sessionId: "d", name: "ENG-7 dead one" },
    { sessionId: "e", sessionName: null },
  ];
  test("exact token: service#1 never matches service#12", () => {
    assert.deepEqual(
      matchSessions(sessions, ["service#1"]).map((s) => s.sessionId),
      ["a"],
    );
    assert.deepEqual(
      matchSessions(sessions, ["service#12"]).map((s) => s.sessionId),
      ["b", "c"],
    );
  });
  test("every label must be present; `name` is read when there is no sessionName", () => {
    assert.deepEqual(
      matchSessions(sessions, ["ENG-7", "service#12"]).map((s) => s.sessionId),
      ["c"],
    );
    assert.deepEqual(
      matchSessions(sessions, ["ENG-7"]).map((s) => s.sessionId),
      ["c", "d"],
    );
  });
  test("no labels match nothing", () => assert.deepEqual(matchSessions(sessions, []), []));
  test("labelsInName normalizes the name like the message", () => {
    assert.deepEqual([...labelsInName("o/service#3 and ENG-1 review")], ["service#3", "ENG-1"]);
    assert.deepEqual([...labelsInName(undefined)], []);
    assert.equal(nameHasAll("service#77 hand renamed", ["service#77"]), true);
    assert.equal(nameHasAll("service#77 hand renamed", ["service#7"]), false);
  });
});

describe("names", () => {
  test("buildName: labels then title; fallback", () => {
    assert.equal(buildName(["ENG-1", "service#2"], " fix login "), "ENG-1 service#2 fix login");
    assert.equal(buildName(["ENG-1"]), "ENG-1");
    assert.equal(buildName([], ""), "worker");
  });
  test("buildName: the title's newlines and whitespace runs become one space (a name pi's rename stores unchanged)", () => {
    const piRename = (n) => n.replace(/[\r\n]+/g, " ").trim(); // session-manager appendSessionInfo
    for (const title of ["fix\nlogin", "  fix \r\n  login\t now \n", "a\n\nb"]) {
      const name = buildName(["ENG-1"], title);
      assert.equal(piRename(name), name, JSON.stringify(title));
      assert.doesNotMatch(name, /\s{2}|[\r\n\t]/);
    }
    assert.equal(buildName(["ENG-1"], "fix\nlogin"), "ENG-1 fix login");
  });
  const cases = [
    ["adds after leading labels, keeps title", "ENG-1 fix login", ["service#9"], "ENG-1 service#9 fix login"],
    ["idempotent", "ENG-1 service#9 fix login", ["service#9", "ENG-1"], "ENG-1 service#9 fix login"],
    ["label inside the title counts as present", "fix service#9 now", ["service#9"], "fix service#9 now"],
    ["title-only name gets labels in front", "review stuff", ["ENG-2"], "ENG-2 review stuff"],
    ["empty name", "", ["ENG-2", "ENG-2"], "ENG-2"],
    ["unknown (null) name: null, never a name made of the labels alone", null, ["ENG-2"], null],
    ["unknown (undefined) name", undefined, ["ENG-2"], null],
    ["nothing to add on empty", "", [], ""],
  ];
  for (const [name, current, labels, want] of cases) test(`addLabelsToName: ${name}`, () => assert.equal(addLabelsToName(current, labels), want));
});

describe("removeLabelsFromName", () => {
  const cases = [
    ["leading label", "ENG-1 service#9 fix login", ["ENG-1"], "service#9 fix login"],
    ["several, in the title too", "ENG-1 fix service#9 now", ["ENG-1", "service#9"], "fix now"],
    ["punctuation-wrapped (the UTF-8, case)", "csv UTF-8, export", ["UTF-8"], "csv export"],
    ["wrapped in parentheses", "fix (ENG-1) now", ["ENG-1"], "fix now"],
    ["owner/repo form and PR URL normalize to the label", "see netSkope/service#9 and https://github.com/o/r/pull/5/ ok", ["service#9", "r#5"], "see and ok"],
    ["emptied name is worker", "ENG-1 ENG-2", ["ENG-1", "ENG-2"], "worker"],
    ["a repo that starts with punctuation", ".github#3 fix", [".github#3"], "fix"],
    ["a different label with the same text after its leading dot stays", ".github#3 fix", ["github#3"], ".github#3 fix"],
    ["a wrapped repo that starts with a dot is that label", "(.github#3) fix .github#4, x", [".github#3", ".github#4"], "fix x"],
    ["a wrapped dotted repo does not remove the undotted label", "(.github#3) fix .github#4, x", ["github#3", "github#4"], "(.github#3) fix .github#4, x"],
    ["an empty name has nothing to remove", "", ["ENG-1"], ""],
    ["absent label: the name, trimmed and untouched", "  ENG-1   fix  ", ["ENG-2"], "ENG-1   fix"],
    ["a label that is only part of a longer word stays", "ENG-1/ENG-2 x", ["ENG-1"], "ENG-1/ENG-2 x"],
    ["unknown (null) name", null, ["ENG-1"], ""],
    ["no labels to remove", "ENG-1 x", [], "ENG-1 x"],
  ];
  for (const [name, current, labels, want] of cases) {
    test(name, () => {
      assert.equal(removeLabelsFromName(current, labels), want);
      // idempotent: a second run changes nothing
      assert.equal(removeLabelsFromName(want, labels), want);
    });
  }
  test("the removed labels are gone from labelsInName, the others stay", () => {
    const next = removeLabelsFromName("ENG-1 service#9 UTF-8, work", ["ENG-1", "UTF-8"]);
    assert.deepEqual([...labelsInName(next)], ["service#9"]);
  });
});

describe("parseLabelList", () => {
  test("normalizes and collects invalid parts", () => {
    assert.deepEqual(parseLabelList("ENG-1, netSkope/service#4 https://github.com/o/r/pull/5,ENG-1"), {
      labels: ["ENG-1", "service#4", "r#5"],
      invalid: [],
    });
    assert.deepEqual(parseLabelList("foo,ENG-1#x ENG-2"), { labels: ["ENG-2"], invalid: ["foo", "ENG-1#x"] });
    assert.deepEqual(parseLabelList(undefined), { labels: [], invalid: [] });
  });
});
