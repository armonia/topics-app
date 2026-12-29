import type { AgentMessage } from "./agent-loop";
import { headUnits } from "../../lib/code-points";
import { isPersonPrompt, MACHINE_TEXT_PREFIXES } from "../../../shared/prompt-number";
import type { ContentBlock } from "../../../shared/types";

/**
 * Something the person wrote in this chat, with when. WHO wrote a row is
 * recorded on the row (`personWordsOfThread`): the history sent to the model
 * carries only role and text, where a sub-agent's report and the person's
 * message look alike.
 */
export interface PersonWord {
  at?: string;
  text: string;
  /** The files named in the replies this message answers: what a «yes, this one» was said about. */
  files?: string[];
}

/** Characters all the quoted words may take together; the oldest give way first. */
export const PERSON_WORDS_BUDGET = 24_000;
/** One message alone takes no more than this. */
const PERSON_WORD_MAX = 4_000;
/** A shortened message keeps at least this much: it is never left out. */
const PERSON_WORD_MIN = 80;

/** The line the loop writes to continue a reply cut by the output cap: a `user` message nobody typed. */
export const MAX_TOKENS_RESUME_PROMPT =
  "Output token limit hit. Resume directly, no apology, no recap of what you were doing. "
  + "Pick up mid-thought if that is where the cut happened. Break the remaining work into smaller pieces.";

/** Files one message keeps next to its words. */
const FILES_PER_WORD = 3;
/** A path of something one looks at or listens to: in backticks or a link (spaces allowed), or bare. */
const FILE_MENTION = /`([^`\n]{1,300}\.(?:png|jpe?g|gif|webp|heic|svg|mp4|m4v|mov|webm|mp3|m4a|wav|pdf|html))`|\]\(<?([^)\n>]{1,300}\.(?:png|jpe?g|gif|webp|heic|svg|mp4|m4v|mov|webm|mp3|m4a|wav|pdf|html))>?\)|([^\s`"'()<>[\]*|]{1,300}\.(?:png|jpe?g|gif|webp|heic|svg|mp4|m4v|mov|webm|mp3|m4a|wav|pdf|html))\b/gi;

/** How the notice of a cut opens, and the count it gives. */
const NOTICE = /\n*\[(\d+) earlier messages of this conversation were removed/;

/** A turn of the channels service (`turn_context` and `turn_message` of `services/channels`): where it came from, who wrote, the tag's other attributes. */
const CHANNEL_TURN = /(?:^|\n)\(turno [0-9]+ · ([^\n]*)\)\n\n<messaggio da="([^"\n]*)"([^>\n]*)>\n/; // allow-italian: the envelope the channels write
const CHANNEL_END = "\n</messaggio>"; // allow-italian: the envelope the channels write
const CHANNEL_OWNER = 'proprietario="sì"'; // allow-italian: the envelope the channels write
/** How the errands open that the service writes under a person's name. */
const CHANNEL_ERRANDS = ["Richiesta del gruppo «", "(lavoro finito: "]; // allow-italian: the envelope the channels write
const CHANNEL_JOB = "lavoro programmato"; // allow-italian: the envelope the channels write
const CHANNEL_QUOTE = "[In risposta a questo messaggio: «"; // allow-italian: the envelope the channels write
const ATTACHED_OPEN = "<allegati>\n"; // allow-italian: the envelope the channels write
const ATTACHED_CLOSE = "\n</allegati>"; // allow-italian: the envelope the channels write
const TRANSCRIPT = "  trascrizione: "; // allow-italian: the envelope the channels write
/** What is kept of the message a channel reply quotes. */
const QUOTED_MAX = 200;

/** The parts of a message somebody wrote in a channel; null for a job, an errand of the service, or any other text. */
function channelMessage(text: string): { before: string; sender: string; owner: boolean; body: string } | null {
  const found = CHANNEL_TURN.exec(text);
  if (!found || !text.endsWith(CHANNEL_END)) return null;
  const [envelope, place, sender, rest] = found as unknown as [string, string, string, string];
  const body = text.slice(found.index + envelope.length, text.length - CHANNEL_END.length).trim();
  if (place.startsWith(CHANNEL_JOB) || sender === "-" || CHANNEL_ERRANDS.some((p) => body.startsWith(p))) return null;
  return { before: text.slice(0, found.index), sender, owner: rest.includes(CHANNEL_OWNER), body };
}

/**
 * What to quote of a message: a channel's envelope (recent chat, date, tag, the
 * quoted reply) takes more than a shortened message keeps, so their own words
 * come first and what goes with them after. Any other text stays as it is.
 */
function saidIn(text: string): string {
  const message = channelMessage(text);
  if (!message) return text;
  const { before, sender, owner } = message;
  const said: string[] = [];
  const attached: string[] = [];
  const open = before.lastIndexOf(ATTACHED_OPEN);
  const close = before.indexOf(ATTACHED_CLOSE, Math.max(open, 0));
  let heard = false;
  for (const line of open >= 0 && close > open ? before.slice(open + ATTACHED_OPEN.length, close).split("\n") : []) {
    if (line.startsWith("- ")) {
      attached.push(line.slice(2));
      heard = false;
    } else if (line.startsWith(TRANSCRIPT)) {
      // A voice note that was transcribed is its words, not a file.
      attached.pop();
      said.push(line.slice(TRANSCRIPT.length));
      heard = true;
    } else if (heard) said.push(line);
  }
  let body = message.body;
  let quoted = "";
  const end = body.startsWith(CHANNEL_QUOTE) ? body.indexOf("»]\n") : -1;
  if (end >= 0) {
    quoted = ` [in reply to: ${headUnits(body.slice(CHANNEL_QUOTE.length, end), QUOTED_MAX)}]`;
    body = body.slice(end + 3).trim();
  }
  if (body) said.push(body);
  const name = sender.lastIndexOf(" (");
  const who = owner ? "" : `${name > 0 ? sender.slice(0, name) : sender}: `;
  return `${who}${said.join("\n")}${quoted}${attached.length ? ` [attached: ${attached.join(", ")}]` : ""}`.trim();
}

/** The words as they are quoted. Quoting them again changes nothing: a caller that weighs many cuts does this once. */
export const saidWords = (words: readonly PersonWord[]): PersonWord[] => words.map((w) => ({ ...w, text: saidIn(w.text) }));

/** `2026-12-25T18:03:09.000Z` -> `2026-12-25 18:03`. */
const stamp = (at: string): string => at.slice(0, 16).replace("T", " ");

/** Every word, shortened as needed to fit the budget: oldest first, none dropped. */
function fitted(words: readonly PersonWord[], budget: number): PersonWord[] {
  const sizes = words.map((w) => Math.min(w.text.length, PERSON_WORD_MAX));
  let total = sizes.reduce((a, b) => a + b, 0);
  for (let i = 0; i < sizes.length && total > budget; i++) {
    const size = Math.max(Math.min(sizes[i]!, PERSON_WORD_MIN), sizes[i]! - (total - budget));
    total -= sizes[i]! - size;
    sizes[i] = size;
  }
  return words.map((w, i) => (w.text.length > sizes[i]! ? { ...w, text: `${headUnits(w.text, sizes[i]!)}...` } : w));
}

/** The notice left on the initial request when turns have been cut away. */
export function droppedNotice(n: number, words: readonly PersonWord[] = [], budget = PERSON_WORDS_BUDGET): string {
  const base = `\n\n[${n} earlier messages of this conversation were removed to fit the context window. `
    + `What came before is gone: ask again for anything you need from it.]`;
  if (!words.length) return base;
  // The person's own words, verbatim: feedback they gave, a term they used.
  // Once gone, the agent undid what they had approved or asked them again.
  // The files take a quarter of the budget at most, the newest first.
  const files = words.map((w) => (w.files?.length ? ` [files in the reply before: ${w.files.join(", ")}]` : ""));
  let spent = 0;
  for (let i = files.length - 1; i >= 0; i--) {
    if (spent + files[i]!.length > budget / 4) files[i] = "";
    else spent += files[i]!.length;
  }
  const quoted = fitted(saidWords(words), budget - spent).map((w, i) => `${i + 1}. ${w.at ? `[${stamp(w.at)}] ` : ""}${w.text}${files[i]}`).join("\n");
  return `${base}\n[What the person wrote that is no longer above (${words.length} messages, oldest first, dates in UTC). `
    + `Older ones may be shortened, none is missing. `
    + `Re-read them before you ask for any clarification: the answer is probably there.\n${quoted}]`;
}

/** The texts of one `user` message: the whole string, or each text block. */
function userTexts(m: AgentMessage): string[] {
  if (m.role !== "user") return [];
  const texts = typeof m.content === "string"
    ? [m.content]
    : m.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string);
  return texts.map((t) => t.trim()).filter((t) => t.length > 0);
}

/**
 * What the person said inside `removed`, when no record of the rows exists:
 * every text of a `user` message that does not open like the machine's.
 */
export function wordsInHistory(removed: readonly AgentMessage[]): PersonWord[] {
  return removed.flatMap(userTexts)
    .filter((t) => t !== MAX_TOKENS_RESUME_PROMPT && !MACHINE_TEXT_PREFIXES.some((p) => t.startsWith(p)))
    .map((text) => ({ text }));
}

/** The words no kept message holds verbatim: one kept copy answers for one word, newest first. */
export function wordsNotIn(words: readonly PersonWord[], kept: readonly AgentMessage[]): PersonWord[] {
  const present = new Map<string, number>();
  for (const text of kept.flatMap(userTexts)) present.set(text, (present.get(text) ?? 0) + 1);
  const out: PersonWord[] = [];
  for (let i = words.length - 1; i >= 0; i--) {
    const left = present.get(words[i]!.text) ?? 0;
    if (left > 0) present.set(words[i]!.text, left - 1);
    else out.push(words[i]!);
  }
  return out.reverse();
}

/** The characters the notices of earlier cuts already take on the initial request. */
export function noticeChars(head: AgentMessage): number {
  return userTexts(head).join("").length - userTexts(withoutNotice(head).head).join("").length;
}

/** The initial request without the notice of an earlier cut, and the count that notice gave. */
export function withoutNotice(head: AgentMessage): { head: AgentMessage; dropped: number } {
  if (typeof head.content === "string") {
    const found = NOTICE.exec(head.content);
    return found
      ? { head: { ...head, content: head.content.slice(0, found.index) }, dropped: Number(found[1]) }
      : { head, dropped: 0 };
  }
  let dropped = 0;
  const content = head.content.filter((b) => {
    const found = b.type === "text" && typeof b.text === "string" ? NOTICE.exec(b.text) : null;
    if (!found || found.index !== 0) return true;
    dropped += Number(found[1]);
    return false;
  });
  return { head: { ...head, content }, dropped };
}

/** A row of the stored thread, as far as telling who wrote it goes. */
export interface PersonRow {
  role: string;
  content?: string | null;
  blocks?: unknown;
  timestamp?: string | null;
}

/**
 * The rows the person wrote, by the sender recorded on each (`isPersonPrompt`):
 * a sub-agent's report, a command's end, another chat's message, a job and a
 * hook's words are rows of the machine and take no place here.
 */
export function personWordsOfThread(rows: readonly PersonRow[]): PersonWord[] {
  const out: PersonWord[] = [];
  // Named by the assistant since the person last wrote, latest mention last.
  const named = new Set<string>();
  for (const r of rows) {
    const text = typeof r.content === "string" ? r.content.trim() : "";
    if (r.role === "assistant") {
      for (const m of text.matchAll(FILE_MENTION)) {
        const path = (m[1] ?? m[2] ?? m[3])!;
        named.delete(path);
        named.add(path);
      }
      continue;
    }
    const blocks = Array.isArray(r.blocks) ? r.blocks as ContentBlock[] : [];
    // A channel relays a person's message as a dispatch, and a guest's steered one
    // carries its route: `byPerson` on the envelope says somebody typed it.
    // A row from before that mark is told by the channel's own envelope.
    const relayed = r.role === "user"
      && blocks.some((b) => b.kind === "dispatched-envelope" && (b.byPerson === true || channelMessage(text) !== null));
    if (!text || (!relayed && !isPersonPrompt({ id: "", role: r.role, content: text, blocks }))) continue;
    // The one resume after our tool budget continues a turn: not typed either.
    if (blocks.some((b) => b.kind === "tool-budget-resume" && !(b as { byPerson?: boolean }).byPerson)) continue;
    const files = [...named].slice(-FILES_PER_WORD);
    named.clear();
    out.push({ ...(r.timestamp ? { at: r.timestamp } : {}), text, ...(files.length ? { files } : {}) });
  }
  return out;
}
