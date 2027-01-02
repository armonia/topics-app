/**
 * @covers CHAT-USAB-02
 * @covers CHAT-USAB-04
 * @covers CHAT-USAB-13
 */
import { describe, expect, test } from 'bun:test';
import { foldFinishedTurn, type FoldableGroup } from './turnFold';
import { resolveToolDetail, rowSentence } from './toolDetail';
import { t } from '../../lib/i18n';
import type { ToolCall } from '../../types';
import { loadToolWords } from '../../lib/toolWords';

await loadToolWords();

const tool = (id: string): ToolCall => ({ id, name: 'Bash', args: { command: 'ls' }, status: 'success' } as ToolCall);

describe('CHAT-USAB-04: the reasoning stays where it happened', () => {
  test('reasoning before the first action stays above its fold row', () => {
    const groups: FoldableGroup[] = [
      { kind: 'thinking', idx: 0, text: 'plan' },
      { kind: 'tools', startIdx: 1, tools: [tool('a'), tool('b')] },
      { kind: 'text', idx: 3, text: 'done' },
    ];
    const parts = foldFinishedTurn(groups, false)!;
    expect(parts.map((p) => (p.folded ? 'fold' : p.group.kind))).toEqual(['thinking', 'fold', 'text']);
  });

  test('reasoning after some work stays after its row', () => {
    const groups: FoldableGroup[] = [
      { kind: 'tools', startIdx: 0, tools: [tool('a'), tool('b')] },
      { kind: 'thinking', idx: 2, text: 'later' },
      { kind: 'text', idx: 3, text: 'done' },
    ];
    const parts = foldFinishedTurn(groups, false)!;
    expect(parts.map((p) => (p.folded ? 'fold' : p.group.kind))).toEqual(['fold', 'thinking', 'text']);
  });
});

describe('CHAT-USAB-02: the row says what the call does, the command is beside it', () => {
  const tr = (key: string, vars?: Record<string, string>) => t(key, 'it', vars);
  const row = (tc: Partial<ToolCall>) => { const call = { id: 'b', args: {}, ...tc } as ToolCall; return rowSentence(tr, call, resolveToolDetail(call)); };

  test('a command reads as a sentence, without its cd beside it', () => {
    expect(row({ name: 'bash', detail: { type: 'shell', command: 'cd /x && rg -n "HeatRow" client | head -20' } }))
      .toEqual({ text: 'Cerca «HeatRow» in client', beside: 'rg -n "HeatRow" client | head -20' });
  });

  test('what the model wrote the command is for comes first', () => {
    expect(row({ name: 'Bash', detail: { type: 'shell', command: 'rg -n "a" src', description: 'Find the row component' } })?.text).toBe('Find the row component');
  });

  test('a file is named, its folder is beside it', () => {
    expect(row({ name: 'Read', args: { file_path: 'client/src/components/Chat/GoalBar.tsx' } }))
      .toEqual({ text: 'Legge GoalBar.tsx', beside: 'client/src/components/Chat' });
  });
});
