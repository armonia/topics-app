/** @covers CHAT-WORK-01 */
import { describe, expect, test } from 'bun:test';
import { WORK_PANEL_MIN_CHAT, WORK_PANEL_WIDTH, workLayout } from './chatWorkLayout';

describe('where the work of a chat goes', () => {
  test('one point under the threshold it stands over the chat and takes no room', () => {
    expect(workLayout(WORK_PANEL_MIN_CHAT - 1, 820, true, false)).toEqual({ mode: 'over', inset: 0, right: 8 });
    expect(workLayout(384, 820, true, false).mode).toBe('over');
    expect(workLayout(WORK_PANEL_MIN_CHAT, 820, true, false).mode).toBe('panel');
  });
  test('in a chat no wider than the panel it is a sheet: over it nothing of the text would be left', () => {
    expect(workLayout(320, 820, true, false).mode).toBe('sheet');
  });
  test('on the phone it is a sheet, whatever the width', () => {
    for (const w of [390, 1_200]) expect(workLayout(w, 820, true, true)).toEqual({ mode: 'sheet', inset: 0, right: 0 });
  });
  test('closed it never takes room, so work that starts moves nothing', () => {
    for (const w of [390, 834, 1_120, 1_200, 3_200]) expect(workLayout(w, 820, false, false).inset).toBe(0);
  });
  test('open, the reading column keeps its whole width at the threshold', () => {
    const { inset } = workLayout(WORK_PANEL_MIN_CHAT, 776, true, false);
    expect(WORK_PANEL_MIN_CHAT - inset).toBeGreaterThanOrEqual(776);
  });
  test('on a very wide chat it stands in the margin beside the text', () => {
    const { inset, right } = workLayout(3_200, 820, true, false);
    expect(inset).toBe(0);
    expect(3_200 - right - WORK_PANEL_WIDTH - (3_200 + 820) / 2).toBe(16);
  });
  test('text as wide as the chat gives the panel its room', () => {
    expect(workLayout(1_600, Number.NaN, true, false).inset).toBeGreaterThan(WORK_PANEL_WIDTH);
  });
});
