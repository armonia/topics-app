/**
 * A title tab is as wide as its name, on one line, capped at the row: a free
 * bar never wraps the title onto a second line, and a squeezed one truncates.
 * @covers LAYOUT-USAB-02
 */
import { describe, expect, test } from 'bun:test';
import { TAB_W, TAB_W_KANBAN, titleTabStyle } from './tabWidths';

describe('titleTabStyle', () => {
  test('a chat title tab takes its content width, capped at the row, and may shrink', () => {
    expect(titleTabStyle('chat')).toEqual({ width: 'max-content', minWidth: 0, maxWidth: '100%', flexShrink: 1 });
  });
  test('no fixed pixel width is left for a non-browser title', () => {
    for (const type of ['chat', 'terminal', 'project', 'kanban']) expect(typeof titleTabStyle(type).width).toBe('string');
  });
  test('the browser keeps its wide natural width, for the address beside the name', () => {
    expect(typeof titleTabStyle('browser').width).toBe('number');
  });

  test('a project board tab is wider than a plain tab, for its per-column numbers (LAYOUT-USAB-10)', () => {
    expect(TAB_W_KANBAN).toBeGreaterThan(TAB_W);
  });
});
