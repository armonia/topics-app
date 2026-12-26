/**
 * @covers THINK-07
 * @covers CHAT-TOOL-02
 * @covers CHAT-BROWSER-01
 */
import { describe, expect, test } from 'bun:test';
import { carryWatchedLive, foldFinishedTurn, noteWatchedLive, wasWatchedLive, type FoldableGroup } from './turnFold';
import type { ToolCall } from '../../types';

const tool = (id: string, status: ToolCall['status'] = 'success'): ToolCall =>
  ({ id, name: 'Bash', args: { command: 'ls' }, status } as ToolCall);
const text = (idx: number, t: string): FoldableGroup => ({ kind: 'text', idx, text: t });
const tools = (startIdx: number, ...tc: ToolCall[]): FoldableGroup => ({ kind: 'tools', startIdx, tools: tc });

const folded = (parts: ReturnType<typeof foldFinishedTurn>) => parts!.flatMap((p) => (p.folded ? [p.groups] : []));
const shown = (parts: ReturnType<typeof foldFinishedTurn>) => parts!.flatMap((p) => (p.folded ? [] : [p.group]));

describe('the finished turn folds its commands and keeps what was written', () => {
  test('commentary, reasoning and answer stay in order; each run of calls folds where it ran', () => {
    const thought = { kind: 'thinking', idx: 3, text: 'hmm' } as FoldableGroup;
    const groups = [
      text(0, 'Guardo il file.'), tools(1, tool('a'), tool('b')),
      thought, tools(4, tool('c'), tool('d')),
      text(6, 'Ora il test.'), tools(7, tool('e')),
      text(8, 'Fatto: il test passa.'),
    ];
    const parts = foldFinishedTurn(groups, false)!;
    expect(parts.map((p) => p.folded)).toEqual([false, true, false, true, false, false, false]);
    expect(folded(parts)).toEqual([[tools(1, tool('a'), tool('b'))], [tools(4, tool('c'), tool('d'))]]);
    expect(shown(parts)).toEqual([text(0, 'Guardo il file.'), thought, text(6, 'Ora il test.'), tools(7, tool('e')), text(8, 'Fatto: il test passa.')]);
  });

  test('what needs a person keeps the turn open: question, permission, running tool', () => {
    for (const status of ['waiting_for_input', 'awaiting_permission', 'running'] as const) {
      const groups = [tools(0, tool('a'), tool('q', status)), text(1, 'Aspetto.')];
      expect(foldFinishedTurn(groups, false)).toBeNull();
    }
  });

  test('a live turn, a turn without work, a turn without an answer: nothing to fold', () => {
    const work = [tools(0, tool('a'), tool('b')), text(1, 'Fatto.')];
    expect(foldFinishedTurn(work, true)).toBeNull();
    expect(foldFinishedTurn([text(0, 'Solo prosa.')], false)).toBeNull();
    expect(foldFinishedTurn([tools(0, tool('a'), tool('b'))], false)).toBeNull();
    expect(foldFinishedTurn([tools(0, tool('a')), text(1, 'Un tool solo.')], false)).toBeNull();
  });

  // CHAT-BROWSER-01: twelve calls, the seventh opened the browser.
  test('a browser marker stays in sight between the two runs', () => {
    const marker: FoldableGroup = { kind: 'browser', idx: 6, marker: { id: 'o', contextId: 't1', pages: [{ toolCallId: 'o', url: 'http://localhost:5173/', title: 'Vite App' }] } };
    const before = Array.from({ length: 6 }, (_, i) => tool(`b${i}`));
    const after = Array.from({ length: 5 }, (_, i) => tool(`a${i}`));
    const parts = foldFinishedTurn([tools(0, ...before), marker, tools(7, ...after), text(12, 'Fatto.')], false)!;
    expect(folded(parts)).toEqual([[tools(0, ...before)], [tools(7, ...after)]]);
    expect(shown(parts)).toEqual([marker, text(12, 'Fatto.')]);
  });

  test('an image drawn in the work stays in sight, and what follows the answer is shown', () => {
    const img: FoldableGroup = { kind: 'media', idx: 2, path: '/a.png', seq: 0 };
    const groups = [tools(0, tool('a'), tool('b')), img, text(3, 'Ecco.'), tools(4, tool('c'), tool('d'))];
    const parts = foldFinishedTurn(groups, false)!;
    expect(shown(parts)).toEqual([img, text(3, 'Ecco.'), tools(4, tool('c'), tool('d'))]);
    expect(folded(parts)).toEqual([[tools(0, tool('a'), tool('b'))]]);
  });

  // 24/09: 55 compacted turns of 55 on the prod DB had the CLI recap folded
  // behind «N actions», boundary and «Context compacted» row included.
  test('a compaction recap is a boundary: it stays in sight, only the work after it folds', () => {
    const recap = text(2, 'This session is being continued from a previous conversation that ran out of context. Summary: ...');
    const groups = [text(0, 'Prima.'), tools(1, tool('a')), recap, tools(3, tool('b'), tool('c')), text(4, 'Fatto dopo la compattazione.')];
    const parts = foldFinishedTurn(groups, false)!;
    expect(folded(parts)).toEqual([[tools(3, tool('b'), tool('c'))]]);
    expect(shown(parts)).toEqual([text(0, 'Prima.'), tools(1, tool('a')), recap, text(4, 'Fatto dopo la compattazione.')]);
  });

  // 04/10: the agent asks mid-turn, works on and closes with a text. Folded,
  // the answered question went back into «3 actions» after a reload, and the
  // choice the person made was out of sight again.
  test('an answered question stays in sight; the work around it still folds', () => {
    const ask = { ...tool('q'), name: 'AskUserQuestion', userResponse: { kind: 'questions', answers: { 'Quale database?': 'SQLite' }, submittedAt: '' } } as ToolCall;
    const groups = [tools(0, tool('r'), tool('s'), ask, tool('b')), text(4, 'Fatto: ho configurato SQLite.')];
    const parts = foldFinishedTurn(groups, false)!;
    expect(folded(parts)).toEqual([[tools(0, tool('r'), tool('s'))]]);
    expect(shown(parts)).toEqual([tools(2, ask), tools(3, tool('b')), text(4, 'Fatto: ho configurato SQLite.')]);
    // What is left to fold is counted without it: one call is not worth a row.
    expect(foldFinishedTurn([tools(0, tool('r'), ask), text(2, 'Fatto.')], false)).toBeNull();
  });

  test('a recap that is the last text never becomes the folded answer', () => {
    const recap = text(2, 'This session is being continued from a previous conversation that ran out of context. Summary: ...');
    expect(foldFinishedTurn([tools(0, tool('a'), tool('b')), text(1, 'x'), recap], false)).toBeNull();
  });
});

describe('the turn watched live stays spread out under its new name', () => {
  test('the sender\'s reload renames the reply in place: the new id is watched too', () => {
    noteWatchedLive('msg_carry_1');
    const prev = [{ id: 'u1', role: 'user' }, { id: 'msg_user_1', role: 'user' }, { id: 'msg_carry_1', role: 'assistant' }];
    const next = [{ id: 'u1', role: 'user' }, { id: 'srv-user-1', role: 'user' }, { id: 'srv-carry-1', role: 'assistant' }];
    carryWatchedLive(prev, next);
    expect(wasWatchedLive('srv-carry-1')).toBe(true);
    expect(wasWatchedLive('srv-user-1')).toBe(false);
  });

  test('a page of older rows in front changes nothing: rows match from the end', () => {
    noteWatchedLive('msg_carry_2');
    const prev = [{ id: 'a', role: 'user' }, { id: 'msg_carry_2', role: 'assistant' }];
    const next = [{ id: 'older', role: 'assistant' }, { id: 'a', role: 'user' }, { id: 'srv-carry-2', role: 'assistant' }];
    carryWatchedLive(prev, next);
    expect(wasWatchedLive('srv-carry-2')).toBe(true);
    expect(wasWatchedLive('older')).toBe(false);
  });

  test('a row that is still there, or a row the list already held, takes nothing', () => {
    noteWatchedLive('msg_carry_3');
    carryWatchedLive([{ id: 'msg_carry_3', role: 'assistant' }], [{ id: 'msg_carry_3', role: 'assistant' }]);
    carryWatchedLive([{ id: 'old-4', role: 'assistant' }, { id: 'msg_carry_3', role: 'assistant' }], [{ id: 'x', role: 'user' }, { id: 'old-4', role: 'assistant' }]);
    expect(wasWatchedLive('old-4')).toBe(false);
    // A turn nobody watched is not watched after a rename either.
    carryWatchedLive([{ id: 'msg_unseen', role: 'assistant' }], [{ id: 'srv-unseen', role: 'assistant' }]);
    expect(wasWatchedLive('srv-unseen')).toBe(false);
  });
});
