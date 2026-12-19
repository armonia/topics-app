/**
 * @covers CHAT-USAB-02
 * @covers CHAT-USAB-04
 * @covers CHAT-USAB-12
 * @covers CHAT-USAB-13
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { foldFinishedTurn, type FoldableGroup } from './turnFold';
import { explainCommand } from './shellExplain';
import { buildToolDisplayLabel, resolveToolDetail } from './toolDetail';
import type { ToolCall } from '../../types';

const tool = (id: string): ToolCall => ({ id, name: 'Bash', args: { command: 'ls' }, status: 'success' } as ToolCall);

describe('CHAT-USAB-04: the reasoning stays where it happened', () => {
  test('reasoning before the first action is lifted above the fold row', () => {
    const groups: FoldableGroup[] = [
      { kind: 'thinking', idx: 0, text: 'plan' },
      { kind: 'tools', startIdx: 1, tools: [tool('a'), tool('b')] },
      { kind: 'text', idx: 3, text: 'done' },
    ];
    const fold = foldFinishedTurn(groups, false)!;
    expect(fold.lead).toEqual([{ kind: 'thinking', idx: 0, text: 'plan' }]);
    expect(fold.shown.some((g) => g.kind === 'thinking')).toBe(false);
  });

  test('reasoning after some work stays with what follows the row', () => {
    const groups: FoldableGroup[] = [
      { kind: 'tools', startIdx: 0, tools: [tool('a'), tool('b')] },
      { kind: 'thinking', idx: 2, text: 'later' },
      { kind: 'text', idx: 3, text: 'done' },
    ];
    const fold = foldFinishedTurn(groups, false)!;
    expect(fold.lead).toEqual([]);
    expect(fold.shown[0]).toEqual({ kind: 'thinking', idx: 2, text: 'later' });
  });
});

describe('CHAT-USAB-02: the command leads, the description is secondary', () => {
  test('the Shell label shows the command without the cd and keeps the description aside', () => {
    const tc = { id: 'b', name: 'Bash', args: {}, detail: { type: 'shell', command: 'cd /x && rg -n "a" src | head -20', description: 'Find it' } } as ToolCall;
    const label = buildToolDisplayLabel(resolveToolDetail(tc));
    expect(label.summary).toBe('rg -n "a" src | head -20');
    expect(label.secondary).toBe('Find it');
  });

  test('rg and -n are explained', () => {
    const e = explainCommand('rg -n "MessageHeader" client | head -20')!;
    expect(e.program).toBe('rg');
    expect(e.summary).toContain('searches');
    expect(e.options.map((o) => o.flag)).toEqual(['-n']);
    expect(e.piped).toBe(true);
  });

  test('an unknown program is named, not explained', () => {
    const e = explainCommand('FOO=1 frobnicate --x')!;
    expect(e.program).toBe('frobnicate');
    expect(e.summary).toBeUndefined();
  });
});

describe('CHAT-USAB-12: the message toolbar stays inside the message', () => {
  test('the toolbar is anchored at the top edge, not above it', () => {
    const src = readFileSync(new URL(`./${'MessageBubble'}.tsx`, import.meta.url), 'utf8');
    const m = src.match(/className=\{`absolute (\S+) right-1 flex flex-wrap/);
    expect(m).not.toBeNull();
    expect(m![1]).toBe('top-0');
  });
});
