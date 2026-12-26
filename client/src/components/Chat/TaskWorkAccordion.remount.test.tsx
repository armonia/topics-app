/**
 * A fold the person opened stays open when its bubble remounts (CHAT-USAB-09).
 *
 * @covers CHAT-USAB-09
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount, type Harness, type HostNode } from '../../test/reactHarness';
import { TaskWorkAccordion } from './TaskWorkAccordion';
import type { ToolCall } from '../../types';

const g = globalThis as unknown as Record<string, unknown>;
const saved = { window: g.window };
let harness: Harness | null = null;
afterEach(() => {
  harness?.unmount();
  harness = null;
  if (saved.window === undefined) delete g.window; else g.window = saved.window;
});

const tools: ToolCall[] = [
  { id: 't1', name: 'Bash', args: { command: 'ls' }, status: 'success' } as ToolCall,
  { id: 't2', name: 'Bash', args: { command: 'pwd' }, status: 'success' } as ToolCall,
];
const draw = () => mount(createElement(TaskWorkAccordion, { tools, messageId: 'm-remount', testId: 'turn-work-fold', children: createElement('div') }));
const summary = (h: Harness): HostNode | undefined => h.last().hosts.find((n) => n.props['data-testid'] === 'task-work-summary');

describe('the open fold survives a remount', () => {
  test('one click opens it, and a fresh mount of the same message is still open', () => {
    g.window = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true, matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) };
    const first = draw();
    expect(summary(first)?.props['aria-expanded']).toBe(false);
    (summary(first)!.props.onClick as (e: unknown) => void)({ currentTarget: {} });
    first.unmount();
    harness = draw();
    expect(summary(harness)?.props['aria-expanded']).toBe(true);
  });
});
