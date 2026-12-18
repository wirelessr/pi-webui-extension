/**
 * Label extraction and session-name matching (pure).
 *
 * A label is a Jira key (`ENG-123456`) or a PR reference normalized to
 * `repo#N`. Labels live in the session name, so routing is an exact-token
 * match over the name, never a classification.
 */

const JIRA_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const PR_URL_RE = /https?:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)\b[^\s]*/g;
// `owner/repo#N` or `repo#N`. The lookbehind keeps `xservice#12` from yielding
// `service#12` and drops a bare `#N` (no repo: ambiguous).
const PR_REF_RE = /(?<![\w./#-])(?:[\w.-]+\/)?([\w.-]*[\w])#(\d+)\b/g;

/**
 * Labels found in free text, in order of first appearance, deduplicated.
 * @param {string} text
 * @returns {string[]}
 */
export function extractLabels(text) {
  const found = [];
  const add = (label) => {
    if (!found.includes(label)) found.push(label);
  };
  const hits = [];
  let rest = String(text ?? "").replace(PR_URL_RE, (m, repo, n, offset) => {
    hits.push({ at: offset, label: `${repo}#${n}` });
    return " ".repeat(m.length);
  });
  rest = rest.replace(PR_REF_RE, (m, repo, n, offset) => {
    hits.push({ at: offset, label: `${repo}#${n}` });
    return " ".repeat(m.length);
  });
  for (const m of rest.matchAll(JIRA_RE)) hits.push({ at: m.index, label: m[0] });
  hits.sort((a, b) => a.at - b.at);
  for (const h of hits) add(h.label);
  return found;
}

/**
 * The labels a session name carries (same normalization as extractLabels).
 * @param {string|null|undefined} name
 * @returns {Set<string>}
 */
export function labelsInName(name) {
  return new Set(extractLabels(name ?? ""));
}

/** Whether a name carries every one of `labels` as an exact token. */
export function nameHasAll(name, labels) {
  const have = labelsInName(name);
  return labels.every((l) => have.has(l));
}

/**
 * Sessions whose name carries every label. An empty label list matches none
 * (an unlabelled request never routes to an arbitrary session).
 * @param {Array<{sessionName?: string|null, name?: string|null}>} sessions
 * @param {string[]} labels
 */
export function matchSessions(sessions, labels) {
  if (!labels.length) return [];
  return sessions.filter((s) => nameHasAll(s.sessionName ?? s.name, labels));
}

/**
 * Name for a created worker: `<labels> <title>`. Whitespace runs (newlines
 * included) become one space, so the name is one pi's rename stores unchanged
 * (it turns newlines into spaces and trims) and a wait for it can succeed.
 * @param {string[]} labels
 * @param {string} [title]
 */
export function buildName(labels, title) {
  const name = [...labels, String(title ?? "").replace(/\s+/g, " ").trim()].filter(Boolean).join(" ");
  return name || "worker";
}

/**
 * Add the labels the name does not carry yet, after its leading label tokens,
 * keeping the rest (the title). Idempotent. A null or undefined name is an
 * unknown one (the session was not in the list read): null, and the caller
 * renames nothing, so a name it did not see is never replaced by the labels.
 * @param {string|null|undefined} name
 * @param {string[]} labels
 * @returns {string|null}
 */
export function addLabelsToName(name, labels) {
  if (name == null) return null;
  const current = name.trim();
  const have = labelsInName(current);
  const missing = labels.filter((l, i) => !have.has(l) && labels.indexOf(l) === i);
  if (!missing.length) return current;
  const words = current ? current.split(/\s+/) : [];
  let lead = 0;
  while (lead < words.length && extractLabels(words[lead]).length === 1 && extractLabels(words[lead])[0] === words[lead]) lead++;
  return [...words.slice(0, lead), ...missing, ...words.slice(lead)].join(" ");
}

/**
 * Remove labels from a session name: a word is dropped when, without the
 * punctuation around it (`UTF-8,`, `(ENG-1)`), it is exactly one of `labels`
 * (normalized like extractLabels). An emptied name is "worker" (as buildName).
 * Nothing to drop: the name, trimmed. Idempotent. A label that is only part of a longer word stays: the caller
 * checks `labelsInName` on the result.
 * @param {string} name
 * @param {string[]} labels
 */
export function removeLabelsFromName(name, labels) {
  const drop = new Set(labels);
  const current = String(name ?? "").trim();
  const words = current.split(/\s+/).filter(Boolean);
  const isDropped = (t) => WHOLE_LABEL_RE.test(t) && drop.has(extractLabels(t)[0]);
  // A word that is itself a label stands or falls as that label (`.github#3` is not `github#3`). Any other
  // word is judged by its core, without the punctuation around it (a leading dot kept first, for `(.github#3)`),
  // and only when that core's label is one the word itself carries.
  const cores = (w) => [w.replace(/^[^\w#.]+|[^\w#]+$/g, ""), w.replace(/^[^\w#]+|[^\w#]+$/g, "")];
  const kept = words.filter((w) => !(WHOLE_LABEL_RE.test(w) ? isDropped(w) : cores(w).some((c) => isDropped(c) && extractLabels(w).includes(extractLabels(c)[0]))));
  if (kept.length === words.length) return current;
  return kept.join(" ") || "worker";
}

// A `--labels` part must be one whole label, not text that merely contains one.
const WHOLE_LABEL_RE = /^(?:[A-Z][A-Z0-9]+-\d+|(?:[\w.-]+\/)?[\w.-]*\w#\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#]\S*)?)$/;

/**
 * Parse a `--labels A,B` / `--label A` argument: comma or space separated,
 * each normalized like extractLabels (`owner/repo#N` and PR URLs become
 * `repo#N`). Parts that are not a single label are returned in `invalid`.
 * @param {string} arg
 * @returns {{labels: string[], invalid: string[]}}
 */
export function parseLabelList(arg) {
  const labels = [];
  const invalid = [];
  for (const part of String(arg ?? "").split(/[,\s]+/).filter(Boolean)) {
    const found = extractLabels(part);
    if (found.length !== 1 || !WHOLE_LABEL_RE.test(part)) invalid.push(part);
    else if (!labels.includes(found[0])) labels.push(found[0]);
  }
  return { labels, invalid };
}
