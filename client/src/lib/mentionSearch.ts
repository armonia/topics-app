/**
 * What the `@` menu of a composer offers, by the rules of the ⌘K field
 * (`newtabClassify`): every word of the query is the start of a word of the
 * name, accents and case do not count, the same project and the most recent
 * come first. Pure: the same things and the same query give the same list.
 */
import { fold } from './newtabClassify';
import { fuzzyScore } from './fuzzyScore';
import { mentionKey, mentionName, mentionToken, type MentionRef } from '../../../shared/mention';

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

/** A file or folder found by letters scattered over its name or its path in the project; 0 when not. */
function scattered(thing: MentionCandidate, letters: string): number {
  if (thing.kind !== 'file' && thing.kind !== 'folder') return 0;
  const path = thing.projectPath ? thing.id.slice(thing.projectPath.length + 1) : thing.id;
  const onName = fuzzyScore(letters, thing.name);
  const onPath = fuzzyScore(letters, path);
  return Math.max(onName.match ? onName.score + 10 : 0, onPath.match ? onPath.score : 0);
}

export function searchMentions(things: readonly MentionCandidate[], query: string): MentionCandidate[] {
  const folded = fold(query);
  const terms = folded ? folded.split(' ').map((t) => ` ${t}`) : [];
  const letters = /\s/.test(query.trim()) ? '' : query.trim();
  // `loose` ranks what only its scattered letters found: after every word match.
  const found: { thing: MentionCandidate; exact: boolean; loose: number }[] = [];
  for (const thing of things) {
    const hay = ` ${fold(thing.name)}`;
    const hit = terms.every((t) => hay.includes(t));
    const loose = !hit && letters ? scattered(thing, letters) : 0;
    if (hit || loose > 0) found.push({ thing, exact: terms.length > 0 && hay === ` ${folded}`, loose });
  }
  found.sort((a, b) => Number(b.exact) - Number(a.exact)
    || Number(a.loose > 0) - Number(b.loose > 0)
    || b.loose - a.loose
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
  // As the link will carry it: `@name` in the words must be what is looked for when sending.
  const clean = mentionName(ref.name);
  let name = clean;
  for (let n = 2; picked.some((p) => p.name === name); n++) name = `${clean} (${n})`;
  const added = { ...ref, name };
  return { refs: [...picked, added], ref: added };
}

/** The picks whose `@name` is still in the text. */
export function mentionsPresent(text: string, picked: readonly MentionRef[]): MentionRef[] {
  return picked.filter((ref) => mentionToken(ref.name).test(text));
}
