/** @covers FILE-32 */
import { describe, expect, test } from 'bun:test';
import { changedPart, corrections } from './corrections';
import { deliveryText } from './delivery';
import { t } from '../i18n';

const pairs = (a: string, b: string) => corrections(a, b).map((c) => [c.before, c.after]);
const undoAll = (a: string, b: string) => corrections(a, b).reduceRight((t, c) => t.slice(0, c.fromB) + c.before + t.slice(c.toB), b);

describe('corrections', () => {
  test('a fix inside a word is the whole word, and only its letters are struck', () => {
    expect(pairs('un paese comunne qui', 'un paese comune qui')).toEqual([['comunne', 'comune']]);
    expect(changedPart(corrections('comunne', 'comune')[0]!).removed).toBe('n');
  });

  test('words a space apart are one correction, lines apart are two', () => {
    expect(pairs('il gatto nero', 'i gatti nero')).toEqual([['il gatto', 'i gatti']]);
    expect(pairs('uno\ndue\ntre', 'Uno\ndue\nTre')).toEqual([['uno', 'Uno'], ['tre', 'Tre']]);
  });

  test('undoing every correction gives the original back, character for character', () => {
    const a = 'Ciao a tutti,\n\nvi mando la bozza.  \n\tDue righe.\nA presto';
    const b = 'Ciao a tutti,\n\nvi mando la versione.  \nA presto,\nMarta';
    expect(undoAll(a, b)).toBe(a);
  });

  test('the message says place, before, after and the notes', () => {
    const tr = (k: string, v?: Record<string, string | number>) => t(k, 'it', v);
    const out = deliveryText('Prima riga\nvi mando la bozza.', 'Prima riga\nvi mando la versione.', [{ from: 0, to: 5, quote: 'Prima', note: 'troppo secco' }], tr);
    expect(out).toContain('1. Riga 2, in «vi mando la bozza.»');
    expect(out).toContain('Prima: «bozza»\n   Dopo: «versione»');
    expect(out).toContain('su «Prima»: troppo secco');
  });
});
