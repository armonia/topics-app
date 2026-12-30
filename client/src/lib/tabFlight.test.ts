/** @covers WINDOW-10 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EASE, MOTION } from './motion';
import { TAB_SHOWS_AT, curveOf, homeIdsOf } from './tabFlight';

describe('the flight of a window back to its tab', () => {
  test('every curve of the app is four numbers for the shell', () => {
    expect(curveOf(EASE.spring)).toEqual([0.32, 0.72, 0, 1]);
    for (const easing of Object.values(EASE)) expect(curveOf(easing)).toHaveLength(4);
  });

  test('a chat is looked for under its own name and under the one its project gives it', () => {
    expect(homeIdsOf('a1')).toEqual(['a1', 'chat:a1']);
  });

  test('the tab shows when the picture starts to fade, and is whole before it is gone', () => {
    const shell = readFileSync(join(import.meta.dir, '../../../desktop-tauri/src-tauri/src/window_flight_picture.rs'), 'utf8');
    expect(Number(shell.match(/FADE_FROM: f64 = ([\d.]+)/)?.[1])).toBe(TAB_SHOWS_AT);
    expect(MOTION.slow * TAB_SHOWS_AT + MOTION.fast).toBeLessThan(MOTION.slow);
  });
});
