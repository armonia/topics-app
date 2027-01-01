/** @covers LAYOUT-51 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Hourglass } from 'lucide-react';
import { NestedRow } from './NestedRow';
import { RowSign } from './RowEnd';
import { WaitSign } from './WaitSign';

const words = (html: string) => html.replace(/<[^>]*>/g, '');

describe('a row that waits is one line: its hourglass says the rest', () => {
  test('the whole name and what it waits for, under the pointer and to a screen reader, never written', () => {
    for (const lead of [true, false]) {
      const html = renderToStaticMarkup(<WaitSign lead={lead} name="Listino" words="Aspetta: PR #12" />);
      expect(html).toContain('lucide-hourglass');
      expect(html).toContain('aria-label="Listino · Aspetta: PR #12"');
      expect(html).toContain('title="Listino · Aspetta: PR #12"');
      expect(words(html)).toBe('');
    }
  });
  test('a folder, a project and a terminal have it after the name, with the name', () => {
    const html = renderToStaticMarkup(<RowSign state="waiting" name="Prodotti" />);
    expect(html).toContain('lucide-hourglass');
    expect(html).toMatch(/title="Prodotti · (In attesa|Waiting)"/);
  });
  test('it stays beside a louder sign, and with rows inside that ask', () => {
    expect(renderToStaticMarkup(<RowSign state="unread" name="Listino" standsBy />)).toContain('lucide-hourglass');
    expect(renderToStaticMarkup(<RowSign state="waiting" name="Listino" inside={{ n: 2, state: 'unread', words: '2' }} />)).toContain('lucide-hourglass');
  });
  test('a card under its chat: its name alone is written', () => {
    const html = renderToStaticMarkup(<NestedRow icon={Hourglass} iconSays="Foto · Aspetta un posto libero" name="Foto" depth={1} onOpen={() => {}} openLabel="Apri" linkOf={() => ''} />);
    expect(html).toContain('aria-label="Foto · Aspetta un posto libero"');
    expect(words(html)).toBe('Foto');
  });
});
