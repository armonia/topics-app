/**
 * What the `@` menu of a composer offers, by the rules of the ⌘K field
 * (`newtabClassify`): every word of the query is the start of a word of the
 * name, accents and case do not count, the same project and the most recent
 * come first. Pure: the same things and the same query give the same list.
 */
import { fold } from './newtabClassify';
import { mentionKey, mentionToken, type MentionRef } from '../../../shared/mention';

export interface MentionCandidate extends MentionRef {
  /** Last used, in ms; 0 where the thing has no time (a file). */
  at: number;
  /** Belongs to the project of the chat being written in. */
  near: boolean;
  detail?: string;
}

/** Past this a text after `@` is a sentence, not a name. */
const QUERY_MAX = 60;
const WORDS_MAX = 6;
const PER_KIND = 8;
const TOTAL = 30;

/**
 * The `@…` being written at the caret: it opens at the start of the text or
 * after a space, stays on its line and may hold spaces. `null` when the `@` is
 * a mention already picked, or part of a word (an e-mail address).
 */
export function findMentionQuery(value: string, caret: number, picked: readonly MentionRef[]): { at: number; query: string } | null {
  const at = value.lastIndexOf('@', caret - 1);
  if (at < 0 || caret <= at || (at > 0 && !/[\s(«"']/.test(value[at - 1]!))) return null;
  const query = value.slice(at + 1, caret);
  if (query.length > QUERY_MAX || /^\s|\n/.test(query) || query.split(/\s+/).length > WORDS_MAX) return null;
  const rest = value.slice(Math.max(0, at - 1));
  if (picked.some((ref) => mentionToken(ref.name).exec(rest)?.index === 0)) return null;
  return { at, query };
}

export function searchMentions(things: readonly MentionCandidate[], query: string): MentionCandidate[] {
  const folded = fold(query);
  const terms = folded ? folded.split(' ').map((t) => ` ${t}`) : [];
  const found: { thing: MentionCandidate; exact: boolean }[] = [];
  for (const thing of things) {
    const hay = ` ${fold(thing.name)}`;
    let hit = terms.every((t) => hay.includes(t));
    // A file is also found by a piece of its path, as in ⌘K.
    const piece = query.trim().toLowerCase();
    if (!hit && piece.length >= 3 && !/\s/.test(piece) && (thing.kind === 'file' || thing.kind === 'folder')) {
      hit = thing.id.toLowerCase().includes(piece);
    }
    if (hit) found.push({ thing, exact: terms.length > 0 && hay === ` ${folded}` });
  }
  found.sort((a, b) => Number(b.exact) - Number(a.exact)
    || Number(b.thing.near) - Number(a.thing.near)
    || b.thing.at - a.thing.at
    || a.thing.id.length - b.thing.id.length
    || a.thing.name.localeCompare(b.thing.name));
  // No kind may push the others off the list.
  const taken: Record<string, number> = {};
  const out: MentionCandidate[] = [];
  for (const { thing } of found) {
    taken[thing.kind] = (taken[thing.kind] ?? 0) + 1;
    if (taken[thing.kind]! <= PER_KIND) out.push(thing);
    if (out.length === TOTAL) break;
  }
  return out;
}

/** The pick as it is kept: a second thing of the same name gets a number, or `@name` would name both. */
export function addMention(picked: readonly MentionRef[], ref: MentionRef): { refs: MentionRef[]; ref: MentionRef } {
  const same = picked.find((p) => mentionKey(p) === mentionKey(ref));
  if (same) return { refs: [...picked], ref: same };
  let name = ref.name;
  for (let n = 2; picked.some((p) => p.name === name); n++) name = `${ref.name} (${n})`;
  const added = { ...ref, name };
  return { refs: [...picked, added], ref: added };
}

/** The picks whose `@name` is still in the text. */
export function mentionsPresent(text: string, picked: readonly MentionRef[]): MentionRef[] {
  return picked.filter((ref) => mentionToken(ref.name).test(text));
}
