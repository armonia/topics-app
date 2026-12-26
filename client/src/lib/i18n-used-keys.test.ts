/**
 * A sentence asked by its name is in a catalogue, in both languages.
 *
 * `t()` prints the key itself when nobody defines it, and the types do not
 * know the keys: a sentence removed as dead while one surface still asked for
 * it reached a person as `browser.newTab.topSites`.
 *
 * Read from the sources, so the catalogues loaded with their page count too.
 *
 * @covers I18N-05
 */
import { expect, it } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = resolve(import.meta.dir, '..');
const SHARED = resolve(SRC, '../../shared');
const files = [...new Glob('**/*.{ts,tsx}').scanSync(SRC)].filter((f) => !/\.test\.|^ui-gallery\/|^demo\//.test(f));
const isCatalogue = (f: string) => /^lib\/i18n[^/]*\.ts$/.test(f);

it('every key written in a call to t() or tr() is defined', () => {
  const defined = new Set<string>();
  const asked = new Map<string, string>();
  const fromShared = new Set(new Glob('i18n*.ts').scanSync(SHARED));
  for (const f of files) {
    const text = readFileSync(resolve(SRC, f), 'utf8');
    if (isCatalogue(f)) {
      for (const m of text.matchAll(/^\s*['"]([\w.-]+)['"]\s*:/gm)) defined.add(m[1]);
      // Words the server says too live in `shared`, and the catalogue takes them from there.
      for (const m of text.matchAll(/from '(?:\.\.\/)+shared\/([\w-]+)'/g)) fromShared.add(`${m[1]}.ts`);
    } else for (const m of text.matchAll(/\b(?:t|tr)\(\s*'([a-zA-Z][\w-]*(?:\.[\w-]+)+)'\s*[,)]/g)) asked.set(m[1], f);
  }
  for (const f of fromShared) {
    for (const m of readFileSync(resolve(SHARED, f), 'utf8').matchAll(/^\s*['"]([\w.-]+)['"]\s*:/gm)) defined.add(m[1]);
  }
  expect(asked.size, 'the scan really reads the calls').toBeGreaterThan(2000);
  expect([...asked].filter(([key]) => !defined.has(key)).map(([key, f]) => `${key} (${f})`)).toEqual([]);
});
