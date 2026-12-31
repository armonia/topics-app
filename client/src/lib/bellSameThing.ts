/**
 * TWO TEXTS THAT SOUND ALIKE (HUBBR-06). A card and a note about the same matter are written by two hands, so their
 * words differ: «Renew the invoices licence» and «Invoices: problem with the licence renewal». Two texts are alike when
 * the shorter has at least three words that count and three quarters of them are in the other. Two texts that each
 * name a number and share none are not («merge 437», «merge 423»).
 *
 * ALIKE IS A GUESS, never a reason to drop a row: two bills of two suppliers share every word but the name. The bell
 * lists the second one apart and counts it.
 */
const SHARE = 0.75;
const MIN_WORDS = 3;

/** Joining words of the app's two languages, long enough to pass for words that count. */
const JOINING = new Set('della dello delle degli dalla dalle dagli nella nelle negli sulla sulle sugli alla alle agli questa questo sono come with from that this have your what when'.split(' ')); // allow-italian: the words are data
const wordsOf = (text: string): Set<string> => new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => (w.length >= 4 && !JOINING.has(w)) || /^\d{2,}$/.test(w)));
/** The stem, short enough for «renew» and «renewal» to meet. */
const stem = (w: string) => (/^\d+$/.test(w) ? w : w.slice(0, 5));

export interface SaidThing { stems: ReadonlySet<string>; numbers: ReadonlySet<string> }

export function saidThing(text: string): SaidThing {
  const words = [...wordsOf(text)];
  return { stems: new Set(words.map(stem)), numbers: new Set(words.filter((w) => /^\d+$/.test(w))) };
}

export function soundsAlike(a: SaidThing, b: SaidThing): boolean {
  const [small, big] = a.stems.size <= b.stems.size ? [a, b] : [b, a];
  if (small.stems.size < MIN_WORDS) return false;
  if (a.numbers.size > 0 && b.numbers.size > 0 && ![...a.numbers].some((n) => b.numbers.has(n))) return false;
  let shared = 0;
  for (const s of small.stems) if (big.stems.has(s)) shared += 1;
  return shared / small.stems.size >= SHARE;
}
