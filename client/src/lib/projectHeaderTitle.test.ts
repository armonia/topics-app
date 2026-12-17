/**
 * The project window's header names the topic you are in, with the folder as a
 * breadcrumb segment beside it; on the phone the title starts after the sidebar
 * toggle's room.
 * @covers LAYOUT-USAB-06
 * @covers LAYOUT-USAB-07
 */
import { describe, expect, test } from 'bun:test';
import { phoneTitleRowClass, projectHeader } from './projectHeaderTitle';
import { CHROME_ROW_ACTION_RESERVE_LEFT } from './selectionStyles';

describe('projectHeader', () => {
  test('with a topic open and the files out, the title is the topic and the folder a crumb', () => {
    expect(projectHeader('notte', 'Rifinitura usabilità chat e sidebar')).toEqual({ title: 'Rifinitura usabilità chat e sidebar', crumb: 'notte' });
  });
  test('without a topic the folder is the title and there is no crumb', () => {
    expect(projectHeader('notte', null)).toEqual({ title: 'notte', crumb: null });
    expect(projectHeader('notte', '   ')).toEqual({ title: 'notte', crumb: null });
  });
});

describe('phoneTitleRowClass', () => {
  test('the title row keeps the toggle room whether or not the cell owns the toggle', () => {
    for (const owns of [true, false]) expect(phoneTitleRowClass(owns).split(' ')).toEqual(expect.arrayContaining(CHROME_ROW_ACTION_RESERVE_LEFT.split(' ')));
    expect(phoneTitleRowClass(true)).toContain('column-toggle-room');
    expect(phoneTitleRowClass(false)).not.toContain('column-toggle-room');
  });
});
