/**
 * Opening a file is a real tab: two files give two tabs, an open file is
 * reactivated, and nothing is replaced as a preview.
 *
 * @covers FILES-USAB-01
 */
import { describe, expect, test } from 'bun:test';
import type { Pane, PaneGroup } from '../../../types';
import { openFileRequest, planOpenPane } from './paneOpenPlan';

describe('opening a file', () => {
  test('a second file from any entry point is a second tab, the first is not replaced', () => {
    const a = openFileRequest('/p/a.ts', 'file:a', 'a.ts');
    const panes: Pane[] = [a.pane];
    const groups: PaneGroup[] = [{ id: 'g', paneIds: ['file:a'], activePaneId: 'file:a', type: 'file' }];
    const b = openFileRequest('/p/b.ts', 'file:b', 'b.ts');
    const plan = planOpenPane(panes, groups, 'g', b.pane, b.opts);
    expect(plan.kind).toBe('append');
    expect(b.pane.preview).toBe(false);
  });

  test('an already open file reactivates its tab', () => {
    const a = openFileRequest('/p/a.ts', 'file:a', 'a.ts');
    const groups: PaneGroup[] = [{ id: 'g', paneIds: ['file:a'], activePaneId: 'file:a', type: 'file' }];
    const again = openFileRequest('/p/a.ts', 'file:a2', 'a.ts');
    expect(planOpenPane([a.pane], groups, 'g', again.pane, again.opts)).toEqual({ kind: 'focus', paneId: 'file:a', groupId: 'g' });
  });

  test('a preview tab already in the group is not replaced', () => {
    const prev: Pane = { id: 'file:p', type: 'file', filePath: '/p/p.ts', title: 'p.ts', preview: true };
    const groups: PaneGroup[] = [{ id: 'g', paneIds: ['file:p'], activePaneId: 'file:p', type: 'file' }];
    const b = openFileRequest('/p/b.ts', 'file:b', 'b.ts');
    expect(planOpenPane([prev], groups, 'g', b.pane, b.opts).kind).toBe('append');
  });
});
