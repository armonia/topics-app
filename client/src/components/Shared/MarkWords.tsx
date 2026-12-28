/**
 * A text with the words of a search marked in it, each word on its own: the
 * search matches word by word, so two words are often not side by side. Longest
 * first, because an alternation takes the first branch that matches.
 */
import { Fragment } from 'react';
import { SEARCH_HIT } from '../../lib/popoverStyles';

export function MarkWords({ text, query, quiet = false }: {
  text: string;
  query: string;
  /** By weight alone, for a list of names where the ground is the choice's. */
  quiet?: boolean;
}) {
  const words = [...new Set(query.split(/\s+/).filter((w) => w.length > 1))].sort((a, b) => b.length - a.length);
  if (words.length === 0) return text;
  const pattern = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // The captured group is what gets marked: after a split, every odd piece.
  return text.split(new RegExp(`(${pattern})`, 'gi')).map((part, i) => (
    i % 2 === 1 ? <mark key={i} className={quiet ? 'bg-transparent font-semibold text-inherit' : `${SEARCH_HIT} rounded px-0.5`}>{part}</mark> : <Fragment key={i}>{part}</Fragment>
  ));
}
