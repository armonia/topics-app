/**
 * A SHORT TEXT REPLY TO THE DIGEST, read against the numbers that digest sent.
 *
 * Closed forms only, and anything else is refused with the reason: a reply is
 * applied to real cards, so a guess here is an answer nobody gave.
 *
 *   ok                      every decision shown with a recommended option takes it
 *   ok but 2.1 no           the same, except the numbers listed after it
 *   1.1 ok, 2.1 no: reason  one answer per number (`,` `;` newline or spaces)
 *   1.1 2                   the second option
 *   1.1 cookie              the one option containing the word, else a free note
 *   3.2                     just the number: show that item in full
 */
import { optionLabel } from "./items";
import type { DigestEntry } from "./state";

export type DigestAnswer =
  | { n: string; kind: "option"; option: string }
  | { n: string; kind: "no"; reason: string }
  | { n: string; kind: "note"; text: string }
  | { n: string; kind: "show" };

export type ParsedReply = { ok: true; answers: DigestAnswer[] } | { ok: false; reason: string };

type ReplyEntry = Pick<DigestEntry, "n" | "kind" | "options" | "recommended">;

const YES = new Set(["ok", "okay", "yes", "y", "sì", "si", "vai", "va bene", "tutto ok"]); // allow-italian: reply keywords
const BUT = new Set(["but", "ma", "except", "tranne"]); // allow-italian: reply keywords
const NUMBER = /(?<![\d.])(\d{1,2})\.([1-9])(?![\d.])/g;
const NO = /^no\b[\s:,.-]*([\s\S]*)$/i;

const squash = (s: string) => s.toLowerCase().replace(/[!.]+$/, "").replace(/\s+/g, " ").trim();

/** `ok`, `ok,`, `ok but`, `ok ma`: the "all recommended" opener, or null. */
function opener(prefix: string): "none" | "all" | null {
  const words = squash(prefix.replace(/[,;:]/g, " "));
  if (!words) return "none";
  for (const yes of YES) {
    if (words === yes) return "all";
    if (words.startsWith(`${yes} `) && BUT.has(words.slice(yes.length + 1))) return "all";
  }
  return null;
}

function answerFor(entry: ReplyEntry, raw: string): DigestAnswer | string {
  const said = raw.replace(/^[\s:=-]+/, "").replace(/[\s,;]+$/, "").trim();
  if (!said) return { n: entry.n, kind: "show" };
  if (YES.has(squash(said))) {
    return entry.recommended ? { n: entry.n, kind: "option", option: entry.recommended } : `${entry.n} has no recommended answer: reply with an option number or "no: reason".`;
  }
  const no = said.match(NO);
  if (no) return { n: entry.n, kind: "no", reason: no[1]!.trim() };
  if (/^\d+$/.test(said)) {
    const index = Number(said);
    const option = entry.options[index - 1];
    return option ? { n: entry.n, kind: "option", option } : `${entry.n} has no option ${index}${entry.options.length ? ` (it has ${entry.options.length})` : ""}.`;
  }
  const word = said.toLowerCase();
  const hits = entry.options.filter((o) => optionLabel(o).toLowerCase().includes(word));
  if (hits.length === 1) return { n: entry.n, kind: "option", option: hits[0]! };
  if (hits.length > 1) return `"${said}" matches ${hits.length} options of ${entry.n}: reply with the option number.`;
  return { n: entry.n, kind: "note", text: said };
}

export function parseReply(text: string, map: readonly ReplyEntry[]): ParsedReply {
  const body = (text ?? "").trim();
  if (!body) return { ok: false, reason: "The reply is empty." };
  const byN = new Map(map.map((e) => [e.n, e]));
  const matches = [...body.matchAll(NUMBER)];
  const open = opener(matches.length ? body.slice(0, matches[0]!.index) : body);
  if (open === null) return { ok: false, reason: `Not understood: "${body.slice(0, 60)}". Reply "ok", or a number with ok, no, an option number or a word.` };

  const answers: DigestAnswer[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  matches.forEach((m, i) => {
    const n = `${m[1]}.${m[2]}`;
    const entry = byN.get(n);
    if (!entry) { errors.push(`There is no ${n} in the last digest.`); return; }
    if (seen.has(n)) { errors.push(`${n} is answered twice.`); return; }
    seen.add(n);
    const end = i + 1 < matches.length ? matches[i + 1]!.index : body.length;
    const answer = answerFor(entry, body.slice(m.index! + m[0].length, end));
    if (typeof answer === "string") errors.push(answer); else answers.push(answer);
  });
  if (errors.length) return { ok: false, reason: errors.join(" ") };

  if (open === "all") {
    const all = map.filter((e) => e.kind === "decision" && e.recommended && !seen.has(e.n))
      .map((e): DigestAnswer => ({ n: e.n, kind: "option", option: e.recommended! }));
    if (!all.length && !answers.length) return { ok: false, reason: "No decision in the last digest has a recommended answer." };
    answers.unshift(...all);
  }
  return { ok: true, answers };
}
