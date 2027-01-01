/**
 * SUGGESTIONS ON A TEXT (FILE-32). The document being edited is plain text; a
 * correction is a difference between the text it started from and the text now.
 * Nothing is tracked on the side, so what is drawn, what "undo this one" puts
 * back and what the chat receives are the same list, letter for letter.
 */
import { presentableDiff } from '@codemirror/merge';

export interface Correction {
  /** Range in the original text. */
  fromA: number;
  toA: number;
  /** Range in the text as it is now. */
  fromB: number;
  toB: number;
  before: string;
  after: string;
}

export interface Note {
  /** Range in the text as it is now; it follows the typing. */
  from: number;
  to: number;
  /** The words the note was written on. */
  quote: string;
  note: string;
}

const WORD = /[\p{L}\p{N}\p{M}_'’]/u;
/** True when position `p` of `s` falls between two characters of one word. */
const insideWord = (s: string, p: number) => p > 0 && p < s.length && WORD.test(s[p - 1]!) && WORD.test(s[p]!);

/** One correction per touched word: «comunne» → «comune», never «n» → «». */
export function corrections(original: string, text: string): Correction[] {
  const ranges: { fromA: number; toA: number; fromB: number; toB: number }[] = [];
  for (const c of presentableDiff(original, text)) {
    let { fromA, toA, fromB, toB } = c;
    // The characters around a change are the same in both texts, so both ranges grow together.
    while (fromA > 0 && fromB > 0 && original[fromA - 1] === text[fromB - 1] && (insideWord(original, fromA) || insideWord(text, fromB))) { fromA--; fromB--; }
    while (toA < original.length && toB < text.length && original[toA] === text[toB] && (insideWord(original, toA) || insideWord(text, toB))) { toA++; toB++; }
    const last = ranges[ranges.length - 1];
    // Grown into the previous one, or only a space apart: one correction.
    if (last && (fromA <= last.toA || /^[ \t]*$/.test(original.slice(last.toA, fromA)))) {
      if (toA >= last.toA) { last.toB = toB; last.toA = toA; }
      continue;
    }
    ranges.push({ fromA, toA, fromB, toB });
  }
  return ranges.map((r) => ({ ...r, before: original.slice(r.fromA, r.toA), after: text.slice(r.fromB, r.toB) }));
}

/**
 * What of a correction is really struck and really new: the letters the two
 * sides share at their ends stay plain, as in a suggestion typed by hand.
 */
export function changedPart(c: Correction): { from: number; to: number; removed: string } {
  const { before, after } = c;
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { from: c.fromB + head, to: c.toB - tail, removed: before.slice(head, before.length - tail) };
}
