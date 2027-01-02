/**
 * The arrow of a tool row leads it, in the place of its icon (`FoldIcon`).
 *
 * With a mouse the icon turns into it while the row is hovered or focused, so
 * the row has no column for it and the label never moves; a finger sees the two
 * side by side. Rendered with `renderToStaticMarkup` (no DOM in this
 * repo): the class contract is checked here, the measured no-shift is in the
 * e2e spec.
 *
 * @covers CHAT-TOOL-14
 */
import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolCall } from '../../types';
import { ToolCallRow } from './ToolCallRow';
import { loadToolWords } from '../../lib/toolWords';

await loadToolWords();

const failedBash: ToolCall = {
  id: 'chevron-1',
  name: 'Bash',
  args: { command: 'bun test' },
  status: 'error',
  error: 'exit 1: 3 tests failed',
};

describe('ToolCallRow chevron', () => {
  test('a row with a body has it before the name, hidden until hover or focus with a mouse only', () => {
    const html = renderToStaticMarkup(createElement(ToolCallRow, { toolCall: failedBash }));
    const arrow = html.indexOf('data-fold-arrow');
    expect(arrow).toBeGreaterThan(-1);
    expect(arrow).toBeLessThan(html.indexOf('data-testid="tool-call-name"'));
    const tag = html.slice(html.lastIndexOf('<span', arrow), html.indexOf('>', arrow));
    expect(tag).toContain('pointer-fine:opacity-0');
    expect(tag).toContain('pointer-fine:group-hover/fold:opacity-100');
    expect(tag).toContain('pointer-fine:group-focus-within/fold:opacity-100');
    expect(tag, 'a finger always sees it').not.toMatch(/(?<![\w:-])opacity-0/);
  });

  test('a sub-agent row is on the same grid: the chevron cue, a name and its line, no parentheses', () => {
    const subAgent: ToolCall = {
      id: 'chevron-sub',
      name: 'Task',
      args: { subagent_type: 'Explore', description: 'Controlla il modulo di pagamento' },
      status: 'success',
      result: 'ok',
    };
    const html = renderToStaticMarkup(createElement(ToolCallRow, { toolCall: subAgent }));
    expect(html).toContain('Controlla il modulo di pagamento');
    expect(html).toContain('data-testid="tool-call-name"');
    expect(html).toContain('>Sotto-agente<');
    expect(html).toContain('data-work-kind="subagent"');
    expect(html).toContain('data-fold-arrow');
    expect(html).not.toContain('>(<');
    expect(html).toContain('title="Sotto-agente · Explore');
  });

  test('a sub-agent call with no description is not an empty row (the bare robot)', () => {
    for (const toolCall of [
      { id: 'e1', name: 'Task', args: {}, status: 'running' },
      { id: 'e2', name: 'spawn_agent', args: {}, status: 'running' },
      { id: 'e3', name: 'Task', args: {}, status: 'success', result: 'ok' },
      { id: 'e4', name: 'Task', args: {}, status: 'error', error: 'boom' },
    ] as ToolCall[]) {
      const html = renderToStaticMarkup(createElement(ToolCallRow, { toolCall }));
      expect(html).toMatch(/data-testid="tool-call-name"[^>]*>Sotto-agente</);
    }
  });

  test('a finished sub-agent call with nothing at all is not drawn; a failed one is', () => {
    const nothing = renderToStaticMarkup(createElement(ToolCallRow, { toolCall: { id: 'n1', name: 'Task', args: {}, status: 'success' } as ToolCall }));
    expect(nothing).toBe('');
    const failed = renderToStaticMarkup(createElement(ToolCallRow, { toolCall: { id: 'n2', name: 'Task', args: {}, status: 'error', error: 'boom' } as ToolCall }));
    expect(failed).toMatch(/data-testid="tool-call-name"[^>]*>Sotto-agente</);
  });

  test('background work is its own kind: another name, not the sub-agent\'s', () => {
    const html = renderToStaticMarkup(createElement(ToolCallRow, {
      toolCall: { id: 'bg1', name: 'run_command', args: { command: 'bun run dev' }, status: 'success', result: 'started · processId=p1' },
    }));
    expect(html).toContain('data-work-kind="background"');
    expect(html).toMatch(/data-testid="tool-call-name"[^>]*>In background: avvia il server</);
  });

  test('the running tool is flat: no tint, no ring, no negative margin', () => {
    const html = renderToStaticMarkup(createElement(ToolCallRow, {
      toolCall: { id: 'run1', name: 'Bash', args: { command: 'bun test' }, status: 'running', startedAt: 1 },
    }));
    expect(html).not.toContain('bg-primary/5');
    expect(html).not.toContain('ring-primary');
    expect(html).not.toContain('-mx-1.5');
  });
});
