/**
 * `inboxModel`: what the «To look at» panel lists (ATTN-09, tasks.md 4.2 and
 * 4.3). The panel only draws this, so the contract lives here: the two
 * sections and their order, the epochs «Mark seen» and «Mark all seen» send,
 * and the quiet line that never turns into a number.
 *
 * @covers ATTN-09, NOTIF-ONE-02
 */
import { describe, test, expect } from 'bun:test';
import { historyDayKey, inboxModel, markAllSeenItems, quietItemsOf } from './inboxModel';
import { chromeAttentionSubjects } from '../state/attentionTotal';
import type { AttentionSnapshot } from '../../../shared/attention';
import type { Topic, TerminalSessionInfo } from '../types';

const topic = (id: string, over: Partial<Topic> = {}): Topic => ({ id, name: `chat ${id}`, ...over } as Topic);
const term = (id: string): TerminalSessionInfo =>
  ({ id, name: `term ${id}`, createdAt: new Date(0).toISOString(), cwd: '/w/alpha', command: 'claude', clients: 1, type: 'claude-code' });

function snap(subject: string, over: Partial<AttentionSnapshot> = {}): AttentionSnapshot {
  return {
    subject, state: 'idle', reason: null, outcome: null, detail: null, since: '2026-10-03T10:00:00.000Z',
    epoch: 1, seenEpoch: 0, lit: false, unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
  };
}
const at = (minute: number) => `2026-10-03T10:${String(minute).padStart(2, '0')}:00.000Z`;
const done = (subject: string, minute: number, over: Partial<AttentionSnapshot> = {}) =>
  snap(subject, { state: 'finished', outcome: 'done', lit: true, since: at(minute), ...over });
const ask = (subject: string, minute: number, reason: AttentionSnapshot['reason'] = 'question') =>
  snap(subject, { state: 'needs-you', reason, lit: true, since: at(minute) });
const rowsOf = (...rows: AttentionSnapshot[]) => new Map(rows.map((r) => [r.subject, r]));

describe('inboxModel: «Waiting for you» and «Finished»', () => {
  const topics = { a: topic('a'), b: topic('b'), c: topic('c'), q: topic('q'), p: topic('p'), old: topic('old', { archived: true }) };
  const rows = rowsOf(
    done('topic:a', 5, { epoch: 4, lastTurnAt: '2026-10-03T10:04:00.000Z', unread: 3 }),
    done('topic:b', 9),
    done('topic:c', 7, { outcome: 'error', detail: 'boom' }),
    ask('topic:q', 8),
    ask('topic:p', 2, 'permission'),
    done('topic:old', 9),
    done('terminal:s1', 1),
    ask('task:r1', 6, 'review'),
  );
  const model = inboxModel(rows, topics, [term('s1')], [{ id: 'r1', text: 'Fix the badge\nmore text' }]);

  test('needs-you waits in its own section, the OLDEST first', () => {
    expect(model.waiting.map((i) => i.subject)).toEqual(['topic:p', 'task:r1', 'topic:q']);
  });

  test('the finished ones follow, the most RECENT first, an archived chat never', () => {
    expect(model.finished.map((i) => i.subject)).toEqual(['topic:b', 'topic:c', 'topic:a', 'terminal:s1']);
  });

  test('a row names its subject and says why: the card by its first line, the error by its tier', () => {
    expect(model.waiting.find((i) => i.subject === 'task:r1')).toMatchObject({ kind: 'card', title: 'Fix the badge', reason: 'review' });
    expect(model.finished.find((i) => i.subject === 'topic:c')).toMatchObject({ tier: 'error', detail: 'boom' });
    expect(model.finished.find((i) => i.subject === 'terminal:s1')).toMatchObject({ kind: 'terminal', title: 'term s1', url: null });
    expect(model.finished.find((i) => i.subject === 'topic:a')?.url).toBe('/topic/a');
  });

  test("a chat's permission from the bridge is answerable from the row: its session and the call; anything else is not", () => {
    const m = inboxModel(
      rowsOf({ ...ask('topic:pc', 3, 'permission'), permissionCall: 'toolu_x' }, ask('topic:p', 2, 'permission'), { ...ask('topic:q', 4), permissionCall: 'toolu_y' }),
      { pc: topic('pc', { sessionKey: 'sk-pc' }), p: topic('p', { sessionKey: 'sk-p' }), q: topic('q', { sessionKey: 'sk-q' }) },
      [], [],
    );
    expect(m.waiting.find((i) => i.subject === 'topic:pc')?.permission).toEqual({ sessionKey: 'sk-pc', toolCallId: 'toolu_x' });
    expect(m.waiting.find((i) => i.subject === 'topic:p')?.permission).toBeNull();
    expect(m.waiting.find((i) => i.subject === 'topic:q')?.permission).toBeNull();
  });

  test('«Mark seen» sends the epoch and the turn the row SHOWS', () => {
    expect(model.finished.find((i) => i.subject === 'topic:a')?.seen).toEqual({ subject: 'topic:a', epoch: 4, turnAt: '2026-10-03T10:04:00.000Z' });
  });

  test('a lit terminal whose session left the roster is not listed: the inbox says what the sidebar shows', () => {
    const gone = inboxModel(rowsOf(done('terminal:gone', 1)), {}, [], []);
    expect(gone.finished).toEqual([]);
  });

  test('the panel lists exactly what the chrome counts', () => {
    expect(model.waiting.length + model.finished.length).toBe(chromeAttentionSubjects(rows, topics, [term('s1')]).length);
  });

  test('«Mark all seen» sends the finished rows only: with three finished and two waiting the number is 2', () => {
    const three = rowsOf(done('topic:a', 1), done('topic:b', 2), done('topic:c', 3), ask('topic:q', 4), ask('topic:p', 5));
    const items = markAllSeenItems(inboxModel(three, topics, [], []));
    expect(items.map((i) => i.subject).sort()).toEqual(['topic:a', 'topic:b', 'topic:c']);
    const after = new Map(three);
    for (const i of items) after.set(i.subject, { ...three.get(i.subject)!, seenEpoch: i.epoch, lit: false });
    expect(chromeAttentionSubjects(after, topics, []).length).toBe(2);
  });
});

describe('inboxModel: the quiet line', () => {
  test('nothing lit, two chats waiting on their jobs and one answering: both sections empty, «3 at work», no number', () => {
    const topics = { x: topic('x'), y: topic('y'), z: topic('z') };
    const task = { id: 't1', kind: 'agent', label: 'verify render', startedAt: '' };
    const rows = rowsOf(
      snap('topic:x', { state: 'working', background: [{ id: 'c', kind: 'cron', label: '*/5', startedAt: '', recurring: true }, task] }),
      snap('topic:y', { state: 'working', background: [task] }),
      snap('topic:z', { state: 'working' }),
    );
    const model = inboxModel(rows, topics, [], []);
    expect(model.waiting).toEqual([]);
    expect(model.finished).toEqual([]);
    expect(model.working.map((q) => q.subject).sort()).toEqual(['topic:x', 'topic:y', 'topic:z']);
    expect(model.working.find((q) => q.subject === 'topic:z')?.firstTask).toBeNull();
    expect(chromeAttentionSubjects(rows, topics, []).length).toBe(0);
  });

  test('the first task named is the first one that is not a recurring cron', () => {
    const task = { id: 't1', kind: 'agent', label: 'verify render', startedAt: '' };
    const rows = rowsOf(snap('topic:x', { state: 'working', background: [{ id: 'c', kind: 'cron', label: '*/5', startedAt: '', recurring: true }, task] }));
    expect(inboxModel(rows, { x: topic('x') }, [], []).working[0]?.firstTask).toEqual(task);
  });

  test('the foot lists the rows the identity pill counts, one per session, with the job each waits on', () => {
    const task = { id: 't1', kind: 'agent', label: 'verify render', startedAt: '' };
    const rows = rowsOf(snap('topic:x', { state: 'working', background: [task] }));
    const items = quietItemsOf([{ id: 'x', kind: 'topic', label: 'Chat X' }, { id: 's1', kind: 'terminal', label: '' }], rows);
    expect(items.map((q) => [q.subject, q.kind, q.title, q.firstTask?.label ?? null])).toEqual([
      ['topic:x', 'chat', 'Chat X', 'verify render'],
      ['terminal:s1', 'terminal', 's1', null],
    ]);
  });
});

describe('historyDayKey: the «History» tab groups by day', () => {
  const now = new Date(2026, 9, 3, 15, 0, 0).getTime();
  test('today, yesterday, then the local date', () => {
    expect(historyDayKey(new Date(2026, 9, 3, 0, 5).toISOString(), now)).toBe('today');
    expect(historyDayKey(new Date(2026, 9, 2, 23, 55).toISOString(), now)).toBe('yesterday');
    expect(historyDayKey(new Date(2026, 8, 28, 12, 0).toISOString(), now)).toBe('2026-09-28');
    expect(historyDayKey('not a date', now)).toBe('');
  });
});

describe('a chat that waits for the person by name', () => {
  const topics = { a: topic('a', { updatedAt: at(3) }), b: topic('b', { updatedAt: at(1) }), old: topic('old', { archived: true, updatedAt: at(1) }) };
  test('is one row of «Waiting for you», with what it asks, once, and never an archived one', () => {
    const rows = rowsOf(ask('topic:a', 2), done('topic:b', 9, { unread: 2 }));
    const model = inboxModel(rows, topics, [], [], new Map([['a', 'ok al testo'], ['b', 'sì alla mail'], ['old', 'x']]));
    expect(model.waiting.map((i) => [i.id, i.reason, i.detail])).toEqual([['a', 'question', null], ['b', 'question', 'sì alla mail']]);
    expect(model.finished).toEqual([]);
  });
});
