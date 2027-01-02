/** The message the chat receives: place, before, after, and each note with its words (FILE-32). */
import { corrections, type Correction, type Note } from './corrections';
import '../i18n-suggest-words';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const AROUND = 60;
/** A line break is said as an arrow, so one correction stays on its own lines. */
const shown = (s: string) => `«${s.replace(/\n/g, '↵')}»`;

/** The line of the original where the correction falls, cut around it when long. */
function place(original: string, c: Correction): { line: number; around: string } {
  const start = original.lastIndexOf('\n', c.fromA - 1) + 1;
  const nextBreak = original.indexOf('\n', c.fromA);
  const end = nextBreak === -1 ? original.length : nextBreak;
  const from = Math.max(c.fromA === 0 ? 0 : start, c.fromA - AROUND);
  const to = Math.min(end, Math.max(c.toA, c.fromA) + AROUND);
  const around = `${from > start ? '…' : ''}${original.slice(from, Math.max(from, to))}${to < end ? '…' : ''}`;
  return { line: original.slice(0, c.fromA).split('\n').length, around };
}

export function deliveryText(original: string, text: string, notes: readonly Note[], tr: Translate, file?: string): string {
  const list = corrections(original, text);
  const opening = original.trim().split('\n')[0] ?? '';
  const out = [tr('suggest.message.lead', { text: shown(opening.length > 60 ? `${opening.slice(0, 60)}…` : opening) })];
  if (file) out.push(tr('suggest.message.file', { file }));
  list.forEach((c, i) => {
    const { line, around } = place(original, c);
    out.push('', `${i + 1}. ${around ? tr('suggest.message.place', { line, words: shown(around) }) : tr('suggest.message.emptyLine', { line })}`);
    if (!c.before) out.push(`   ${tr('suggest.message.added', { after: shown(c.after) })}`);
    else if (!c.after) out.push(`   ${tr('suggest.message.removed', { before: shown(c.before) })}`);
    else out.push(`   ${tr('suggest.message.before', { before: shown(c.before) })}`, `   ${tr('suggest.message.after', { after: shown(c.after) })}`);
  });
  if (notes.length) {
    out.push('', tr('suggest.message.notes'));
    notes.forEach((n) => out.push(`- ${tr('suggest.message.note', { quote: shown(n.quote), note: n.note })}`));
  }
  out.push('', tr('suggest.message.ask'));
  return out.join('\n');
}
