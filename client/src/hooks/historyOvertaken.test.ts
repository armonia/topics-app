import { afterEach, describe, expect, test } from 'bun:test';
import { dispatchLifecycle } from '../lib/wsFrameBus';
import { applyCatchupToMessages } from './streamCatchupMerge';
import { beginRead, carriedOn, endRead, forgetWhole, noteMore, notePiece, noteShown, noteStored, noteWholeText, pastTheEndOf, rereadAtEnd } from '../state/liveSinceRead';
import { HeldToolFacts, withAnnouncedToolCall } from './heldToolFacts';
import { isPiecedTogether, liveTailAfter, mergeFetchedHistory } from './reconcileMessages';
import type { ChatMessage } from '../types';

/**
 * A history read overtaken by the turn it photographs. @covers CCLI-04
 *
 * The frames are those of two red runs: a server back after a restart, and one that had been still for 100 s.
 */
const words = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => `p-${String(a + i).padStart(2, '0')} `);
const text = (a: number, b: number) => words(a, b).join('');
const row = (content: string, more: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: 'r1', role: 'assistant', content, blocks: [{ kind: 'text', text: content }], timestamp: 't', partial: true, ...more });
const numbers = (s: string) => (s.match(/\d\d/g) ?? []).map(Number);
const drawn = (m: ChatMessage) => numbers((m.blocks ?? []).map((b) => (b.kind === 'text' ? b.text : '')).join(''));
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/** The read of one chat: what came meanwhile, then the merge. */
function merged(local: ChatMessage[], answer: ChatMessage, meanwhile: () => void): ChatMessage {
  beginRead('s');
  meanwhile();
  const live = endRead('s');
  return mergeFetchedHistory(local, [answer], { live }).at(-1)!;
}
const came = (pieces: string[]) => () => pieces.forEach((p) => notePiece('s', p));

afterEach(() => { endRead('s'); forgetWhole('s'); rereadAtEnd.clear(); });

describe('a history older than the pieces already here', () => {
  test('pieces sent twice at a reconnect: nothing leaves the screen, and nothing stays twice', () => {
    const local = row(text(1, 9) + text(7, 9) + text(10, 20));
    const m = merged([local], row(text(1, 10)), () => { noteWholeText('s', text(1, 9)); came([...words(7, 9), ...words(10, 20)])(); });
    expect(numbers(m.content)).toEqual(upTo(20));
    expect(drawn(m)).toEqual(upTo(20));
  });

  test('a bubble that does not begin like the answer: the pieces after it are added, with no hole', () => {
    const m = merged([row(text(22, 25))], row(text(1, 21)), came(words(18, 25)));
    expect(numbers(m.content)).toEqual(upTo(25));
    expect(drawn(m)).toEqual(upTo(25));
  });

  test('an answer older than the catch-up itself', () => {
    const m = merged([row('?')], row(text(1, 6)), () => { noteWholeText('s', text(1, 9)); came(words(10, 12))(); });
    expect(numbers(m.content)).toEqual(upTo(12));
    expect(drawn(m)).toEqual(upTo(12));
  });

  test('a turn replayed from the start while the answer was in flight', () => {
    const m = merged([row('?')], row(text(1, 21)), () => { came(words(10, 10))(); noteWholeText('s', ''); came(words(1, 25))(); });
    expect(numbers(m.content)).toEqual(upTo(25));
  });

  test('the replay was all here before the read left, in a bubble still under its local name', () => {
    noteWholeText('s', '');
    came(words(1, 25))();
    const m = merged([row(text(1, 25), { id: 'msg_1798816016_1' })], row(text(1, 9)), () => {});
    expect(numbers(m.content)).toEqual(upTo(25));
    expect(drawn(m)).toEqual(upTo(25));
  });

  test('a bubble already closed by the stored row, its end not heard yet', () => {
    noteWholeText('s', text(1, 9));
    came(words(10, 90))();
    const m = merged([row(text(1, 90), { partial: false })], row(text(1, 70), { blocks: [{ kind: 'text', text: text(1, 63) }] }), () => {});
    expect(numbers(m.content)).toEqual(upTo(90));
    expect(drawn(m)).toEqual(upTo(90));
  });

  test('the end heard while the read is in flight', () => {
    noteWholeText('s', '');
    came(words(1, 30))();
    const m = merged([row(text(1, 30), { id: 'msg_1' })], row(text(1, 20)), () => forgetWhole('s'));
    expect(drawn(m)).toEqual(upTo(30));
  });

  test('nothing came meanwhile, and the timeline of the answer is behind its own text', () => {
    const m = merged([row('?')], row(text(1, 50), { blocks: [{ kind: 'text', text: text(1, 46) }] }), () => {});
    expect(drawn(m)).toEqual(upTo(50));
  });

  test('a dropped socket: what was kept before it is not taken for the whole turn', () => {
    noteWholeText('s', text(1, 9));
    dispatchLifecycle('close');
    const m = merged([row(text(1, 9))], row(text(1, 15)), came(words(16, 17)));
    expect(numbers(m.content)).toEqual(upTo(17));
  });

  test('a timeline a step behind its text is brought up to it', () => {
    const answer = row(text(1, 12), { blocks: [{ kind: 'text', text: text(1, 10) }] });
    expect(drawn(merged([row('?')], answer, came(words(11, 14))))).toEqual(upTo(14));
  });

  test('a tool came too: the bubble here is kept, and only if it says at least as much', () => {
    const tool = { kind: 'tool' as const, toolCall: { id: 't', name: 'bash', args: {} } } as unknown as NonNullable<ChatMessage['blocks']>[number];
    const local = row(`x${text(1, 12)}`, { blocks: [{ kind: 'text', text: text(1, 10) }, tool, { kind: 'text', text: text(11, 12) }] });
    const meanwhile = () => { came(words(9, 10))(); noteMore('s'); came(words(11, 12))(); };
    expect(merged([local], row(text(1, 9)), meanwhile).blocks).toEqual(local.blocks);
    expect(numbers(merged([row(text(11, 12))], row(text(1, 9)), meanwhile).content)).toEqual([...upTo(12)]);
  });
});

describe('an answer that holds everything is left alone', () => {
  test('the pieces are all in it', () => {
    const answer = row(text(1, 20));
    expect(merged([row(text(15, 20))], answer, came(words(15, 20)))).toBe(answer);
  });

  test('nothing came meanwhile, or the turn is over', () => {
    const answer = row(text(1, 20));
    expect(merged([row('?')], answer, () => {})).toBe(answer);
    const closed = row(text(1, 20), { partial: false });
    expect(merged([row('?')], closed, came(words(21, 22)))).toBe(closed);
  });
});

test('the same words twice in a row are two pieces', () => {
  expect(carriedOn('a ', ['a ', 'a '])).toBe('a a ');
  expect(carriedOn('so ', ['and ', 'so ', 'and '])).toBe('so and so and ');
});

/** The same rule with no piece kept: the bubble on screen is all there is to go by. */
describe('a server awake after 100 s', () => {
  const bare = (content: string): ChatMessage => ({ id: 'r1', role: 'assistant', content, timestamp: 't', partial: true });

  // What the window received, in the order of the red run: the catch-up, the pieces, a history read at piece 10.
  function afterWake(caughtUpTo: number, firstPiece: number): number[] {
    const caught = applyCatchupToMessages([bare(text(1, 6))], { messageId: 'r1', content: text(1, caughtUpTo), blocks: [], toolCalls: [] } as never, () => 'x', 't');
    const live = [{ ...caught.at(-1)!, content: caught.at(-1)!.content + text(firstPiece, 20) }];
    return numbers(mergeFetchedHistory(live, [bare(text(1, 10))]).at(-1)!.content + text(21, 90));
  }

  test('catch-up and pieces do not overlap', () => { expect(afterWake(6, 7)).toEqual(upTo(90)); });
  test('the pieces 07-09 are in the catch-up AND come again', () => { expect(afterWake(9, 7)).toEqual(upTo(90)); });

  test('a bubble closed by its final row is not replaced by a history that still says partial', () => {
    const local = row(text(1, 90), { partial: false });
    const m = mergeFetchedHistory([local], [row(text(1, 70), { blocks: [{ kind: 'text', text: text(1, 63) }] })]).at(-1)!;
    expect(drawn(m)).toEqual(upTo(90));
  });
});

test('the place is the end of the answer, and a few letters in common are not it', () => {
  expect(pastTheEndOf(text(1, 10), text(1, 5) + text(7, 14))).toBe(text(1, 14));
  expect(pastTheEndOf('an answer of the server', 'quite another bubble, and longer than that')).toBe('an answer of the server');
  const refrain = 'the same words again. ';
  expect(pastTheEndOf(`${refrain}one. ${refrain}`, `x${refrain}one. ${refrain}two. ${refrain}three.`)).toBe(`${refrain}one. ${refrain}two. ${refrain}three.`);
});

test('a turn nobody interrupted is not read again at its end', () => {
  const answer = row(text(1, 20));
  const live = { whole: text(1, 20), since: words(15, 20), more: false };
  expect(isPiecedTogether([row(text(1, 20))], answer, live)).toBe(false);
  expect(isPiecedTogether([row(text(1, 25))], answer, { ...live, whole: text(1, 25) })).toBe(false);
  expect(isPiecedTogether([row(text(22, 25), { id: 'msg_1' })], answer, { ...live, whole: text(1, 25) })).toBe(true);
});

test('pieces sent twice are found out by the stored answer, and a turn told once is not', () => {
  noteWholeText('s', text(1, 10));
  came(words(11, 12))();
  noteStored('s', `${text(1, 12).trim()}\n`);
  expect(rereadAtEnd.has('s')).toBe(false);
  noteWholeText('s', text(1, 10));
  came(words(7, 12))();
  noteStored('s', text(1, 12));
  expect(rereadAtEnd.has('s')).toBe(true);
});

describe('a read that lands after the next turn has begun', () => {
  const late = (meanwhile: () => void) => {
    noteWholeText('s', text(1, 5), 'row-A');
    beginRead('s');
    meanwhile();
    const answer = row(text(1, 9), { id: 'row-A' });
    return { merged: mergeFetchedHistory([row(text(50, 54), { id: 'row-B' })], [answer], { live: endRead('s', 'row-A') }), answer };
  };

  test('the catch-up of B came meanwhile: its pieces are not written after A', () => {
    const { merged, answer } = late(() => { dispatchLifecycle('close'); noteWholeText('s', text(50, 52), 'row-B'); words(53, 54).forEach((p) => notePiece('s', p, 'row-B')); });
    expect(merged.find((m) => m.id === 'row-A')).toBe(answer);
  });

  test('only the pieces of B came, its start was not heard', () => {
    const { merged, answer } = late(() => words(50, 54).forEach((p) => notePiece('s', p, 'row-B')));
    expect(merged.find((m) => m.id === 'row-A')).toBe(answer);
  });

  test('the pieces of A itself still go on from it', () => {
    const { merged } = late(() => words(6, 12).forEach((p) => notePiece('s', p, 'row-A')));
    expect(numbers(merged.find((m) => m.id === 'row-A')!.content)).toEqual(upTo(12));
  });
});

test('a question reached here during the read: one bubble, under the name of its row', () => {
  const ask = { kind: 'tool' as const, toolCall: { id: 'ask-1', name: 'ask_user_question', args: {}, status: 'waiting_for_input' } } as unknown as NonNullable<ChatMessage['blocks']>[number];
  beginRead('s');
  noteMore('s');
  const local = row('', { id: 'msg_1798823000_1', blocks: [ask] });
  const out = mergeFetchedHistory([local], [row('', { id: 'row-Q', blocks: [ask] })], { live: endRead('s', 'row-Q') });
  expect(out.map((m) => m.id)).toEqual(['row-Q']);
  expect(out[0]!.blocks).toEqual([ask]);
});

test('a call the history brought only in its blocks, announced again by the replay, is not drawn twice', () => {
  const asked = { id: 'ask-1', name: 'ask_user_question', args: { questions: [1] }, status: 'waiting_for_input' };
  const fromHistory = row('', { toolCalls: [], blocks: [{ kind: 'tool', toolCall: asked }] as unknown as ChatMessage['blocks'] });
  const again = withAnnouncedToolCall(fromHistory, { ...asked, args: {}, status: 'pending' } as never, new HeldToolFacts(), 's');
  expect(again.blocks).toHaveLength(1);
  expect(again.toolCalls).toHaveLength(1);
  expect(again.toolCalls![0]!.status as string).toBe('waiting_for_input');
});

describe('a history ahead of the pieces heard so far', () => {
  /** What the window draws: the history lands, then the replay tells the turn again from its first piece. */
  const drawnWith = (heard: string[], answer: ChatMessage, rest: string[]) => {
    noteWholeText('s', '', 'r1');
    beginRead('s');
    heard.forEach((p) => notePiece('s', p, 'r1'));
    const live = endRead('s', 'r1');
    const tail = liveTailAfter([row(heard.join(''))], answer, live);
    noteShown('s', tail.content ?? '');
    return (tail.content ?? '') + rest.map((p) => notePiece('s', p, 'r1')).join('');
  };

  test('ten pieces shown by the history, and the same ten told again after it: once on screen', () => {
    expect(numbers(drawnWith([], row(text(1, 10)), words(1, 30)))).toEqual(upTo(30));
  });

  test('the history lands halfway through the replay', () => {
    expect(numbers(drawnWith(words(1, 4), row(text(1, 10)), words(5, 30)))).toEqual(upTo(30));
  });

  test('a piece that goes past what is shown is drawn from there on', () => {
    expect(drawnWith([], row(text(1, 2)), ['p-01 p-', '02 p-03 ', 'p-04 '])).toBe(text(1, 4));
  });

  test('other words than the ones shown are never swallowed, and the row is read again', () => {
    expect(drawnWith([], row('one two '), ['three '])).toBe('one two three ');
    expect(rereadAtEnd.has('s')).toBe(true);
  });

  test('nobody ahead: every piece is drawn as it comes', () => {
    expect(numbers(drawnWith(words(1, 10), row(text(1, 8)), words(11, 20)))).toEqual(upTo(20));
  });
});
