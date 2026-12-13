/**
 * @covers KANBAN-TODO-SPLIT-01
 */
import { describe, expect, it } from 'bun:test';
import { splitReadyWaiting } from './todoSplit';

const card = (id: string, tone?: 'queued' | 'waiting' | 'stalled') => ({ id, queueReason: tone ? { kind: 'slot', tone, key: 'k' } : null });
type Row = ReturnType<typeof card>;

describe('splitReadyWaiting', () => {
  it('puts waiting and stalled below, keeping each group in order', () => {
    const { ready, waiting } = splitReadyWaiting([card('a', 'waiting'), card('b', 'queued'), card('c'), card('d', 'stalled'), card('e', 'queued')] as unknown as Row[] as never[]);
    expect((ready as unknown as Row[]).map((t) => t.id)).toEqual(['b', 'c', 'e']);
    expect((waiting as unknown as Row[]).map((t) => t.id)).toEqual(['a', 'd']);
  });

  it('keeps a card ready when the only reason is the board-wide dispatch switch', () => {
    const off = { id: 'x', queueReason: { kind: 'dispatch_off', tone: 'stalled', key: 'k' } };
    const { ready, waiting } = splitReadyWaiting([off, card('a', 'waiting')] as never[]);
    expect((ready as unknown as Row[]).map((t) => t.id)).toEqual(['x']);
    expect((waiting as unknown as Row[]).map((t) => t.id)).toEqual(['a']);
  });

  it('puts a deferred card and a card of a paused project in the waiting group', () => {
    const deferred = { id: 'd', queueReason: { kind: 'deferred', tone: 'waiting', key: 'k' } };
    const paused = { id: 'p', queueReason: { kind: 'project-paused', tone: 'waiting', key: 'k' } };
    const { ready, waiting } = splitReadyWaiting([deferred, card('r', 'queued'), paused] as never[]);
    expect((ready as unknown as Row[]).map((t) => t.id)).toEqual(['r']);
    expect((waiting as unknown as Row[]).map((t) => t.id)).toEqual(['d', 'p']);
  });
});
