/**
 * THE RAIL OF MENU-04: the browser draws no dropdown of its own in the app. A
 * choice is the house's `Select`, a field with proposals is `SuggestField`.
 *
 * The native pickers that stay are declared below, one by one with the reason.
 * The list is a ratchet: a new one fails, and so does one nobody needs any more.
 *
 * Read on the SOURCE, the whole of `client/src`, the preview kit included.
 *
 * @covers MENU-04
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(import.meta.dir, '..');

/** A dropdown of the browser. No exception. */
const DROPDOWN = /<(?:select|datalist)(?=[\s/>])|<input\b(?:[^<>]|=>)*?\slist=|createElement\(\s*['"](?:select|datalist)['"]/g;

/** A field whose picker the system draws: hours, moments and colours, not lists of choices. */
const SYSTEM_PICKER = /\btype=(?:"|'|\{')(?:time|datetime-local|month|week|color)\b/g;

const DECLARED_PICKERS: Record<string, { count: number; why: string }> = {
  'components/Automations/JobPanel.tsx': { count: 2, why: 'the hour and the single moment of a job: the kit has a calendar, no clock' },
  'components/Board/CardMenu.tsx': { count: 1, why: 'until when a card sleeps: a date with its hour' },
  'components/Board/NightModeCard.tsx': { count: 1, why: 'the hour the night starts' },
  'components/Board/ScheduledCardsControl.tsx': { count: 1, why: 'the hour of a daily or weekly card' },
  'components/Modals/TopicSettingsModal.tsx': { count: 1, why: "the colour of a chat: the system's colour picker" },
};

const stripComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

function count(files: Array<{ file: string; code: string }>, pattern: RegExp): Record<string, number> {
  const found: Record<string, number> = {};
  for (const { file, code } of files) {
    const n = stripComments(code).match(pattern)?.length ?? 0;
    if (n > 0) found[file] = n;
  }
  return found;
}

const files = (readdirSync(SRC, { recursive: true }) as string[])
  .map((f) => f.replaceAll('\\', '/'))
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map((file) => ({ file, code: readFileSync(join(SRC, file), 'utf8') }));

describe('MENU-04: no dropdown drawn by the browser', () => {
  test('no `<select>` and no `<datalist>` anywhere in the client', () => {
    expect(files.length).toBeGreaterThan(500);
    expect(count(files, DROPDOWN)).toEqual({});
  });

  test('a picker the system draws is declared, with its reason', () => {
    expect(count(files, SYSTEM_PICKER)).toEqual(Object.fromEntries(Object.entries(DECLARED_PICKERS).map(([file, d]) => [file, d.count])));
  });

  test('the rail sees each way of drawing one', () => {
    const planted = [
      { file: 'a.tsx', code: '<select\n value="a"><option /></select>' },
      { file: 'b.tsx', code: '<datalist id="x" />' },
      { file: 'c.tsx', code: '<input onChange={(e) => set(e)} list="x" />' },
      { file: 'd.ts', code: "document.createElement('select')" },
      { file: 'e.tsx', code: '/* <select> */ <Select list={rows} />' },
    ];
    expect(Object.keys(count(planted, DROPDOWN))).toEqual(['a.tsx', 'b.tsx', 'c.tsx', 'd.ts']);
    expect(count([{ file: 'f.tsx', code: '<input type="time" /><TextField type="datetime-local" />' }], SYSTEM_PICKER)).toEqual({ 'f.tsx': 2 });
  });
});
