/**
 * The person's prompts of one chat as a light list: what the pinned line
 * and its list walk through without the messages themselves (CHAT-MYPROMPTS-01).
 */
import { readableAnswers } from "./open-questions";

export interface PromptEntry {
  id: string;
  /** Epoch ms. */
  at: number;
  /** 1-based number in the whole thread (`prompt-number.ts`). */
  n: number;
  /** `promptExcerpt` of the content. */
  text: string;
}

export const PROMPT_EXCERPT_CHARS = 120;

/**
 * A stored prompt without what the composer wrapped around it: the files quoted
 * with @, the uploaded files' paths, the quote of a reply.
 */
export function unwrapPrompt(content: string): string {
  return content
    .replace(/^\[Context files\][\s\S]*?\[\/Context files\]\s*/, "")
    .replace(/^(?:\[Attached file: [^\]\n]*\]\n?)+/, "")
    .replace(/^(?:> .*\n)+\n/, "");
}

/** The words to read: a prompt made of attachments alone says their names. */
export function promptText(content: string): string {
  const typed = readableAnswers(unwrapPrompt(content)).trim();
  if (typed) return typed;
  return [...content.matchAll(/^\[Attached file: ([^\]\n]*)\]/gm)].map((m) => m[1]!.split("/").pop()).join(", ");
}

/** One line of at most `PROMPT_EXCERPT_CHARS` characters. */
export function promptExcerpt(content: string): string {
  const line = promptText(content).replace(/\s+/g, " ");
  return line.length > PROMPT_EXCERPT_CHARS ? `${line.slice(0, PROMPT_EXCERPT_CHARS - 1).trimEnd()}…` : line;
}

/**
 * `promptExcerpt` remembered per message: a message that arrives costs its own
 * excerpt, not the ones of the whole chat again. By id and content, because a
 * prompt being edited keeps its id.
 */
export function excerptMemo(excerpt: (content: string) => string = promptExcerpt): (id: string, content: string) => string {
  const known = new Map<string, { content: string; text: string }>();
  return (id, content) => {
    const hit = known.get(id);
    if (hit?.content === content) return hit.text;
    const text = excerpt(content);
    known.set(id, { content, text });
    return text;
  };
}

/**
 * The whole list, one entry per number from 1: the rows this page holds are the
 * truth for the tail (a prompt just sent, a branch just switched), the server's
 * list for what is above them. The number of the first loaded row already says
 * how many are above: until the server names them they are here without an id,
 * so nothing drawn from this list changes size when the names arrive.
 */
export function mergePrompts(server: readonly PromptEntry[], loaded: readonly PromptEntry[]): PromptEntry[] {
  const above = (loaded[0]?.n ?? (server[server.length - 1]?.n ?? 0) + 1) - 1;
  const out: PromptEntry[] = Array.from({ length: above }, (_, i) => ({ id: "", at: 0, n: i + 1, text: "" }));
  for (const p of server) if (p.n <= above) out[p.n - 1] = p;
  return out.concat(loaded);
}
