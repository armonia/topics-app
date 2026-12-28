import { plainMentions } from "./mention";
import type { Topic } from "./types";

/** The placeholder of a chat nobody has named yet, the person or the machine. */
export const UNNAMED_CHAT = "New Chat";

/** The person's messages after which a name given at the start is looked at once more. */
export const SECOND_LOOK_AT = 6;

/** What the person wrote in a message, without what the composer wraps around it: attachments, context files, the quote of a reply. */
export function ownWords(content: string): string {
  return plainMentions(content)
    .replace(/\[Context files\][\s\S]*?\[\/Context files\]/g, "")
    .replace(/^\[Attached file: .*\]$/gm, "")
    .trim()
    .replace(/^(?:>.*(?:\n|$))+/, "")
    .trim();
}

/** The name a chat has until the AI gives one: the first five words of its first message, at most 40 letters. */
export function provisionalName(text: string): string {
  const words = text.replace(/https?:\/\/\S+/g, "").replace(/[#*_`~[\]()]/g, "").split(/\s+/).filter(Boolean);
  let name = words.slice(0, 5).join(" ");
  if (name.length > 40) name = `${name.slice(0, 40).trim()}…`;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const bare = (name: string) => name.normalize("NFC").replace(/[’‘]/g, "'").replace(/(?:…|\.{3})\s*$/, "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Whether an old chat's name is certainly the machine's: what `provisionalName`
 * makes of the first message, give or take spaces, case and dots. Anything else
 * is the person's, and so is what could be either: a single word, and a first
 * line that stands alone over a longer text, which reads as a title.
 */
export function isProvisionalName(name: string, firstMessage: string): boolean {
  const text = ownWords(firstMessage);
  const made = provisionalName(text);
  if (!made.includes(" ") || bare(name) !== bare(made)) return false;
  const lines = text.split("\n").filter((l) => l.trim());
  return lines.length < 2 || bare(lines[0]!) !== bare(name);
}

type Named = Pick<Topic, "nameSource" | "nameRounds">;

/**
 * Where a chat stands after the AI was asked: 0 never, -1 one try without a
 * name, 1 named and owed a second look, 2 over. Two tries without a name are
 * enough, or a broken provider would be called at every turn. The second look is
 * the last whatever it says, and a name read from a long talk needs none.
 */
export function nextNameRounds(rounds: number, named: boolean, longTalk: boolean): number {
  if (rounds > 0) return 2;
  if (named) return longTalk ? 2 : 1;
  return rounds === 0 ? -1 : 2;
}

/**
 * Whether the AI owes this chat a name: after the first answer, and once more
 * when the talk has gone on, in case it is about something else by now. Never
 * for a name the person wrote. The window asks and the server checks, with the
 * same rule.
 */
export function chatNameDue(topic: Named, messages: ReadonlyArray<{ role: string; content: string }>): boolean {
  if (topic.nameSource !== "auto") return false;
  if (!messages.some((m) => m.role === "assistant" && m.content.trim() !== "")) return false;
  const rounds = topic.nameRounds ?? 0;
  if (rounds <= 0) return true;
  return rounds === 1 && messages.filter((m) => m.role === "user").length >= SECOND_LOOK_AT;
}
