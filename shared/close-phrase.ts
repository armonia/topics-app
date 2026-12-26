/**
 * WHAT A FINAL MESSAGE SAYS ABOUT CLOSING ITS CHAT: the one reader of the words.
 *
 * The verdict of a chat comes from facts and from what its agent declares
 * (`shared/close-state.ts`). The words are the fallback for an engine that does
 * not declare, and this module is the only place that reads them: the server's
 * verdict, the automatic archive and the turn-end hook all ask here.
 *
 * A closing statement counts only when it ENDS its sentence: right after the
 * phrase (past bold or italic marks) comes a period, an exclamation mark or the
 * end of the line. Almost anything may stand before it ("All delivered: you can
 * close this."), but not a condition in the same sentence ("If the goal is v2,
 * you can close this."). Code is dropped first and a phrase may wrap across a
 * line. A quoted phrase is cited, not said. A message that also says to keep the
 * chat open, leaves a choice to the person or asks anything never says "closable".
 */

/** Used while the install has not written its own list (`finishedSessionPhrases`). */
export const DEFAULT_CLOSE_PHRASES: readonly string[] = ["you can close this", "puoi chiuderla"]; // allow-italian: a phrase chats really end with

/** The wider set the turn-end hook looks for: every way a report claims the chat can go. */
const CLAIM_PHRASES: readonly string[] = [
  ...DEFAULT_CLOSE_PHRASES, "you can close it", "you can close the session",
  "puoi chiuderle", "puoi chiudere la sessione", "potete chiuderla", "potete chiuderle", // allow-italian: phrases chats really end with
  "potete chiudere la sessione", "si può chiuderla", "si può chiuderle", "si può chiudere la sessione", // allow-italian: phrases chats really end with
];

const RULES = {
  keepOpen: ["non chiuderla", "non puoi chiuderla", "do not close", "don't close", "dont close", "can't close", "cannot close", "resta aperto:", "stays open:"], // allow-italian: the opposite phrases chats write
  /** A chat still waiting for a choice of the person's is not done, whatever it says. */
  pendingChoice: ["da decidere", "ok / ok ma", "ok/ok ma", "to decide"], // allow-italian: the choice block chats write
  conditions: ["se", "quando", "appena", "if", "when", "once", "unless"], // allow-italian: words that make the phrase a promise
  quotes: ["\"", "'", "«", "»", "“", "”", "‘", "’"],
  /** What may close the sentence right after the phrase; "\n" is the end of the line. */
  enders: [".", "!", "\n"],
  /** Inline markup that may wrap a phrase without changing it. */
  markup: ["*", "_"],
} as const;

/** The heading of a decision block: the message ends by leaving a choice open. */
const DECISION_BLOCK = /^\s{0,3}(?:#{1,6}\s*|\*\*)?(?:da decidere|to decide)\b(?!\W*(?:niente|nulla|nessun|nothing|none)\b)/im; // allow-italian: the choice block chats write

/** A pull request or a card a keep-open sentence names. `repo` is null when only the number is written. */
export type CloseTextRef =
  | { kind: "pr"; repo: string | null; prNumber: number }
  | { kind: "card"; id: string };

export interface ClosePhraseReading {
  /** `closable`: a plain closing statement and nothing against it. `keep-open`: it says not to close. */
  verdict: "closable" | "keep-open" | null;
  /** The message ends by asking the person something, or leaves a choice block open. */
  asks: boolean;
  /** It asks something anywhere, code and links aside: not proof that it waits, but no ending either. */
  questions: boolean;
  /** With `keep-open`: the words after it, one line. */
  reason: string;
  /** With `keep-open`: what those words name. */
  refs: CloseTextRef[];
  /** The reason holds the references and nothing else, so settling them settles it. */
  onlyRefs: boolean;
}

/** Splits the setting (one phrase per line or comma separated) into lowercase phrases. */
export function parsePhrases(raw: string | null | undefined): string[] {
  return (raw ?? "").split(/[\n,]/).map((p) => p.trim().toLowerCase()).filter(Boolean);
}

function withoutCode(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, "\n").replace(/`[^`\n]*`/g, " ");
}

/** Lowercase, no code, no URL (its "?" is a query, not a question), one space between words, one "\n" between lines. */
function normalizeMessage(text: string): string {
  return withoutCode(text.toLowerCase())
    .replace(/\bhttps?:\/\/\S+/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n\s*/g, "\n")
    .trim();
}

const has = (list: readonly string[], ch: string | undefined) => ch !== undefined && list.includes(ch);

/** Where `phrase` starts in `low`, quoted occurrences left out. A phrase may wrap across a line. */
function* spoken(low: string, phrases: readonly string[]): Generator<{ at: number; end: number }> {
  const flat = low.replace(/\n/g, " "); // same length, so the offsets hold in `low`
  for (const phrase of phrases) {
    for (let at = flat.indexOf(phrase); at >= 0; at = flat.indexOf(phrase, at + 1)) {
      let before = at;
      while (before > 0 && has(RULES.markup, low[before - 1])) before--;
      if (has(RULES.quotes, low[before - 1])) continue;
      yield { at, end: at + phrase.length };
    }
  }
}

function statesClosing(low: string, phrases: readonly string[]): boolean {
  for (const { at, end } of spoken(low, phrases)) {
    const opening = Math.max(...[".", "!", "?", "\n"].map((e) => low.lastIndexOf(e, at - 1))) + 1;
    const words = low.slice(opening, at).split(/[^\p{L}']+/u);
    if (RULES.conditions.some((c) => words.includes(c))) continue; // a promise, not an end
    let after = end;
    while (after < low.length && has(RULES.markup, low[after])) after++;
    if (after === low.length || has(RULES.enders, low[after])) return true;
  }
  return false;
}

/** The last paragraph asks something, quotes aside, or a decision block is open. */
function endsAsking(text: string): boolean {
  const prose = withoutCode(text);
  if (DECISION_BLOCK.test(prose) || /\bok ?\/ ?ok ma\b/i.test(prose)) return true;
  const last = prose.replace(/\bhttps?:\/\/\S+/g, " ").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).at(-1) ?? "";
  return last.replace(/«[^»]*»|“[^”]*”|"[^"\n]*"/g, " ").includes("?");
}

const PR_URL = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)[^\s)\]]*/gi;
const PR_NUMBER = /\b(?:pr|pull request)\s*#?(\d+)\b|#(\d+)\b/gi;
const CARD_ID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const CARD_SHORT_ID = /\b(?:card|task)\s+#?([0-9a-f]{8})\b/gi;
/** The words that may stand around a reference without adding a second thing to wait for. */
const CONNECTORS = new Set((
  "a and card ci closed done for green in is it land landed lands main merge merged merges of on pr pull queue request task that the to until wait waiting waits " +
  "aspetta aspetto atterra atterri attende attendo attesa che chiuda chiusa chiusura coda del della di e finché fino in l la merge on sia unione unita venga verde viene" // allow-italian: the glue of a keep-open sentence
).split(" "));

const WAITING_VERB = /^[*_\s]*(?:aspett[ao]|attend[eo]|in attesa di|(?:it )?waits for|(?:it is |it's |still )?waiting (?:for|on))\s+/i; // allow-italian: how a keep-open sentence starts

function readKeepOpen(text: string): Pick<ClosePhraseReading, "reason" | "refs" | "onlyRefs"> {
  const source = withoutCode(text);
  const low = source.toLowerCase();
  const last = [...spoken(low, RULES.keepOpen)].sort((a, b) => a.at - b.at).at(-1);
  if (!last) return { reason: "", refs: [], onlyRefs: false };
  const rest = source.slice(last.end).replace(/^\s*(?:it|this|the (?:chat|session))\b/i, "").replace(/^[*_\s]*[:,;.]?[*_\s]*/, "");
  // One sentence: up to a period that ends it (not the one inside a URL or a number), or the end of the line.
  const sentence = (rest.split(/\n|[.!](?=\s|$)/)[0] ?? "").trim();
  const refs: CloseTextRef[] = [];
  const left = sentence
    .replace(PR_URL, (_m, repo: string, n: string) => { refs.push({ kind: "pr", repo, prNumber: Number(n) }); return " "; })
    .replace(CARD_ID, (m) => { refs.push({ kind: "card", id: m.toLowerCase() }); return " "; })
    .replace(CARD_SHORT_ID, (_m, id: string) => { refs.push({ kind: "card", id: id.toLowerCase() }); return " "; })
    .replace(PR_NUMBER, (_m, a?: string, b?: string) => {
      const prNumber = Number(a ?? b);
      // `[PR #12](https://github.com/o/r/pull/12)` names one pull request, not two.
      if (!refs.some((r) => r.kind === "pr" && r.prNumber === prNumber)) refs.push({ kind: "pr", repo: null, prNumber });
      return " ";
    });
  const words = left.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // The row that shows it already says "waiting for".
  const reason = sentence.replace(WAITING_VERB, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_]+/g, "").replace(/\s+/g, " ").trim();
  return { reason: reason.length > 160 ? `${reason.slice(0, 159)}…` : reason, refs, onlyRefs: refs.length > 0 && words.every((w) => CONNECTORS.has(w)) };
}

/** What the text says about closing the chat, by the rules above. */
export function readClosePhrase(text: string | null | undefined, phrases: readonly string[] = DEFAULT_CLOSE_PHRASES): ClosePhraseReading {
  const none: ClosePhraseReading = { verdict: null, asks: false, questions: false, reason: "", refs: [], onlyRefs: false };
  if (!text?.trim()) return none;
  const low = normalizeMessage(text);
  const asks = endsAsking(text);
  const questions = asks || low.includes("?");
  if (!spoken(low, RULES.keepOpen).next().done) return { verdict: "keep-open", asks, questions, ...readKeepOpen(text) };
  const against = [...RULES.keepOpen, ...RULES.pendingChoice].some((v) => low.includes(v)) || low.includes("?");
  return { ...none, asks, questions, verdict: !against && statesClosing(low, phrases) ? "closable" : null };
}

const OPEN_ITEM =
  /\bnon (ancora )?(provat|verificat|testat|finit|chius|atterrat|mergiat)[oaie]\b|\bancora (apert|in corso|da)\w*|\b(apert|bloccat)[oaie]\s*:|\bbloccat[oaie] (su|da|in attesa)\b|\brest(a|ano) (da|apert)\w*|\bda fare\b|\bin sospeso\b|\bmanca(no)? ancora\b|\bin attesa\b|\baspett(a|ano)\b|\bnot (yet )?(tested|verified|done|landed|merged)\b|\bstill (open|waiting)\b|\bblocked on\b|\bwaiting (for|on)\b/gi; // allow-italian: what reports write about open work
const NEGATED = /\b(niente|nulla|nessun\w*|no|nothing)\b[^.\n]{0,12}$/i; // allow-italian: the words that turn an open item into none

/**
 * The open items a report that claims "you can close it" contradicts, or [] when
 * it claims nothing or is clean. Used by the turn-end hook of the harnesses
 * without a native equivalent.
 */
export function closeClaimConflicts(text: string): string[] {
  const low = normalizeMessage(text);
  if (!spoken(low, RULES.keepOpen).next().done || spoken(low, CLAIM_PHRASES).next().done) return [];
  const found: string[] = [];
  for (const m of text.matchAll(OPEN_ITEM)) {
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    if (!NEGATED.test(before)) found.push(m[0]);
  }
  if (text.trim().split("\n").at(-1)?.replace(/[*_ ]+$/, "").endsWith("?")) found.push("a question left at the end");
  return [...new Set(found.map((f) => f.trim()))];
}
