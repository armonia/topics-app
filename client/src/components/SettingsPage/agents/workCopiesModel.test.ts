/**
 * What the working copies of the Settings page compute.
 *
 * @covers SETPAGE-07
 */
import { describe, expect, test } from 'bun:test';
import type { WorktreePlanEntryPayload } from '../../../../../shared/worktree-plan';
import { CLEANUP_OPTIONS, SETTINGS } from '../settingsIndex';
import { busiestProject, floorScale, listOf } from './workCopiesModel';

const entry = (cls: string, projectName: string | null) => ({ cls, projectName }) as WorktreePlanEntryPayload;

describe('working copies on the Settings page', () => {
  test('SETPAGE-07e: the fullest project counts only its own copies, and only with a name', () => {
    expect(busiestProject([entry('tracked', 'a'), entry('tracked', 'b'), entry('tracked', 'b'), entry('ghost', 'a'), entry('foreign', 'a'), entry('tracked', null)])).toEqual({ name: 'b', count: 2 });
    expect(busiestProject([entry('tracked', null)])).toBeNull();
  });

  test('SETPAGE-07f: the bar reaches what is free now, up to what the server accepts', () => {
    expect(floorScale(12, 64, 500)).toBe(100);
    expect(floorScale(12, null, 500)).toBe(100);
    expect(floorScale(12, 310, 500)).toBe(350);
    expect(floorScale(12, 1800, 500)).toBe(500);
  });

  test('SETPAGE-07g: a stored list is read like the server reads it', () => {
    expect(listOf(' one \n\ntwo, three')).toEqual(['one', 'two', 'three']);
    expect(listOf(null)).toEqual([]);
  });

  test('SETPAGE-07h: every option behind the closed line has an address', () => {
    for (const id of CLEANUP_OPTIONS) expect(SETTINGS.some((s) => s.id === id && s.section === 'agents')).toBe(true);
  });
});
