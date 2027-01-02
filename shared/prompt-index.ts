/**
 * The person's prompts of one chat as a light list: what the pinned line and
 * the rail walk through without the messages themselves (CHAT-MYPROMPTS-01).
 */
import { readableAnswers } from "./open-questions";
import { plainMentions } from "./mention";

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
  const typed = plainMentions(readableAnswers(unwrapPrompt(content))).trim();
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

// The rail: one tick per prompt, or per group of them.

export const RAIL_MAX_TICKS = 60;
/** Closer than this two ticks are one under a pointer. */
export const RAIL_MIN_PITCH_PX = 8;
/** Few ticks stay together instead of spreading over the whole height. */
const RAIL_MAX_PITCH_PX = 12;

/** How many ticks `count` prompts get in `height` px. */
export function railBands(count: number, height: number): number {
  return Math.max(0, Math.min(count, RAIL_MAX_TICKS, Math.floor(height / RAIL_MIN_PITCH_PX)));
}

export function railPitch(bands: number, height: number): number {
  return bands === 0 ? 0 : Math.min(RAIL_MAX_PITCH_PX, height / bands);
}

/** First and last prompt (0-based, included) of a tick: the groups differ by one at most. */
export function bandPrompts(band: number, count: number, bands: number): [number, number] {
  if (bands === 0) return [0, 0];
  return [Math.ceil((band * count) / bands), Math.ceil(((band + 1) * count) / bands) - 1];
}

/** The tick a prompt (0-based) falls in; -1 without one. */
export function bandAt(prompt: number, count: number, bands: number): number {
  return prompt < 0 || count === 0 || bands === 0 ? -1 : Math.floor((prompt * bands) / count);
}
