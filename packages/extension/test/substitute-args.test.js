// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the placeholders are the literal syntax under test
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { substituteArgs } from "../helpers.js";

describe("substituteArgs", () => {
  const cases = [
    { name: "$ARGUMENTS and $@", content: "x $ARGUMENTS / $@", args: ["a", "b"], expected: "x a b / a b" },
    { name: "empty args leaves no placeholder", content: "end\n$ARGUMENTS", args: [], expected: "end\n" },
    { name: "positional, missing is empty", content: "$1-$2-$3", args: ["a", "b"], expected: "a-b-" },
    { name: "default when empty", content: "${1:-d} ${ARGUMENTS:-all}", args: [], expected: "d all" },
    { name: "default ignored when set", content: "${1:-d}", args: ["x"], expected: "x" },
    { name: "slice from N", content: "${@:2}", args: ["a", "b", "c"], expected: "b c" },
    { name: "slice N:L", content: "${@:2:1}", args: ["a", "b", "c"], expected: "b" },
    { name: "slice N=0 behaves like 1", content: "${@:0}", args: ["a", "b"], expected: "a b" },
    { name: "slice length 0", content: "${@:2:0}", args: ["a", "b", "c"], expected: "" },
    { name: "all-args default", content: "${@:-none}", args: [], expected: "none" },
    { name: "multi-digit index", content: "$10", args: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"], expected: "j" },
    { name: "values are not re-substituted", content: "$1", args: ["$ARGUMENTS"], expected: "$ARGUMENTS" },
    { name: "no placeholder: content unchanged", content: "plain", args: ["a"], expected: "plain" },
  ];
  for (const c of cases) test(c.name, () => assert.equal(substituteArgs(c.content, c.args), c.expected));
});
