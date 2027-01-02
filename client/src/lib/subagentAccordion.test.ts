/**
 * The sub-agents accordion starts closed, counts every descendant, says when
 * one is working or waits on the person, and opens by itself only while a child is the focused row.
 * @covers SUBAGENT-21
 */
import { describe, expect, test } from 'bun:test';
import type { SidebarItem } from './buildSidebarItems';
import { summarizeSubagents, toggledAccordions } from './subagentAccordion';

const item = (id: string, subAgents?: SidebarItem[]): SidebarItem =>
  ({ id, type: 'chat', name: id, icon: '', lastActivity: 0, notificationCount: 0, archived: false, ...(subAgents ? { subAgents } : {}) }) as SidebarItem;

describe('sub-agents accordion', () => {
  const tree = [item('a', [item('a1')]), item('b')];

  test('closed by default: nothing opened, nothing focused', () => {
    const s = summarizeSubagents(tree, () => false, () => false);
    expect(s).toEqual({ count: 3, working: false, holdsFocus: false, needsYou: false });
  });

  test('a working grandchild lights the header dot, without opening it', () => {
    const s = summarizeSubagents(tree, (i) => i.id === 'a1', () => false);
    expect(s.working).toBe(true);
  });

  // Review of 05/10: a child's question or permission sat behind a closed
  // header that said nothing; only the parent's row could have been lit.
  test('a grandchild waiting on the person marks the closed header, without opening it', () => {
    const s = summarizeSubagents(tree, () => false, () => false, (i) => i.id === 'a1');
    expect(s.needsYou).toBe(true);
  });

  test('opens on a click and shuts on the next, whoever is in front', () => {
    expect(toggledAccordions(new Set(), 'parent').has('parent')).toBe(true);
    expect(toggledAccordions(new Set(['parent']), 'parent').has('parent')).toBe(false);
    expect(summarizeSubagents(tree, () => false, (i) => i.id === 'b').holdsFocus).toBe(true);
  });
});
