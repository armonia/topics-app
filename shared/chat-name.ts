import type { Topic } from "./types";

/** The placeholder of a chat nobody has named yet, the person or the machine. */
export const UNNAMED_CHAT = "New Chat";

/** The person's messages after which a name given at the start is looked at once more. */
export const SECOND_LOOK_AT = 6;

type Named = Pick<Topic, "nameSource" | "nameRounds">;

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
  if (rounds === 0) return true;
  return rounds === 1 && messages.filter((m) => m.role === "user").length >= SECOND_LOOK_AT;
}
