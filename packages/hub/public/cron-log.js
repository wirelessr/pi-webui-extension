/**
 * Pure helper for the Cron panel's log overlay. Browser-safe (no Node or DOM
 * APIs), imported by the panel and by the tests. Keep it pure.
 */

const OPEN_RE = /^```(?:md|markdown)?[ \t]*$/;
const CLOSE_RE = /^```[ \t]*$/;
const FENCE_RE = /^[ \t]*(?:```|~~~)/;
const MARKDOWN_SIGNAL_RE = /^(?:#{2,6}\s|\|?[ \t]*:?-{3,}:?[ \t]*\|)/;
const MAX_TRAILER_LINES = 3;

/**
 * A model sometimes wraps its whole report in one leading ``` fence, followed
 * by a short trailer after the closing one, which makes every markdown table
 * inside render as literal code. Unwrap only that exact shape: the first
 * content line (after pi's `Warning:` lines and blank lines) is a bare fence,
 * the next fence-looking line is a bare closing fence, and at most a few
 * plain trailer lines follow, and the fenced body looks like a markdown
 * report (a level 2-6 heading or a table separator row; `# x` is too
 * common as a shell comment). Anything else (a real leading
 * code block, a nested fence, a long tail) is returned unchanged.
 * Line-based on purpose: a backtracking regex over a 256 KB log can stall the
 * browser.
 * @param {string} text
 * @returns {string}
 */
export function unwrapOuterFence(text) {
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  let i = 0;
  while (i < lines.length && lines[i].startsWith("Warning:")) i++;
  const warnings = lines.slice(0, i);
  while (i < lines.length && lines[i].trim() === "") i++;
  if (i >= lines.length || !OPEN_RE.test(lines[i])) return text;
  const start = i + 1;
  let end = start;
  while (end < lines.length && !FENCE_RE.test(lines[end])) end++;
  if (end >= lines.length || !CLOSE_RE.test(lines[end])) return text;
  const body = lines.slice(start, end);
  if (!body.some((l) => MARKDOWN_SIGNAL_RE.test(l))) return text;
  const trailer = lines.slice(end + 1);
  if (trailer.some((l) => FENCE_RE.test(l))) return text;
  if (trailer.filter((l) => l.trim() !== "").length > MAX_TRAILER_LINES) return text;
  return [...warnings, "", ...body, "", ...trailer].join("\n");
}
