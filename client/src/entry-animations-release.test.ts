/**
 * An entry animation must not keep a live CSSAnimation after it ends (card 9826c813).
 * `fill-mode: both` keeps every finished entrance alive for as long as its element
 * exists: thousands of chat letters and rows made ~6500 live CSSAnimation objects.
 * `backwards` holds the first frame during the delay and releases at the end;
 * every keyframe below ends on the element's natural style, so nothing changes.
 *
 * @covers MOTION-03
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const css = readFileSync(join(import.meta.dir, 'index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const ENTRY = ['message-appear', 'stream-fade', 'morph-char', 'morph-block', 'reveal-in', 'first-run-rise', 'drawer-enter', 'popover-enter', 'modal-backdrop-enter', 'animate-timeline-in'];

describe('entry animations release their CSSAnimation', () => {
  for (const cls of ENTRY) {
    it(`.${cls} does not fill forwards`, () => {
      const m = css.match(new RegExp(`\\.${cls}\\s*\\{[^}]*?animation:[^;]*;`));
      expect(m).not.toBeNull();
      expect(m![0]).not.toMatch(/\b(both|forwards)\b/);
    });
  }
});
