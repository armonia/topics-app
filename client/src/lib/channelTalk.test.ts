/** @covers CHANNEL-ROW-02 */
import { expect, test } from 'bun:test';
import type { ChannelLine } from '../../../shared/channel-column';
import { talkBlocks } from './channelTalk';

const day = (d: number, h: number) => new Date(2026, 11, d, h).getTime();
const line = (id: string, who: string, t: number, over: Partial<ChannelLine> = {}): ChannelLine => ({ id, who, by: 'person', text: id, t, thread: null, ...over });

test('a day opens a block, the same person in a row is named once', () => {
  const blocks = talkBlocks([line('a', 'Marta', day(22, 23)), line('b', 'Marta', day(23, 9)), line('c', 'Marta', day(23, 9)), line('d', 'Ada', day(23, 9), { by: 'agent' })], null, null);
  expect(blocks.map((b) => [b.line.id, b.day, b.head])).toEqual([['a', true, true], ['b', true, true], ['c', false, false], ['d', false, true]]);
});

test('the news starts at the first message after the last reading, whoever wrote it', () => {
  const lines = [line('a', 'Marta', day(23, 9)), line('b', 'Marta', day(23, 10)), line('c', 'Leo', day(23, 11))];
  expect(talkBlocks(lines, day(23, 9), null).map((b) => b.news)).toEqual([0, 2, 0]);
  expect(talkBlocks(lines, day(23, 11), null).map((b) => b.news)).toEqual([0, 0, 0]);
  expect(talkBlocks(lines, null, null).map((b) => b.news)).toEqual([0, 0, 0]);
});

test('answers count as no news, and a thread is named where it starts', () => {
  const lines = [line('a', 'Ada', day(23, 10), { by: 'agent' }), line('b', 'Leo', day(23, 11), { thread: 'Prezzi' }), line('c', 'Leo', day(23, 11), { thread: 'Prezzi' })];
  expect(talkBlocks(lines, day(23, 9), null).map((b) => [b.news, b.thread])).toEqual([[0, null], [2, 'Prezzi'], [0, null]]);
});

test('where the answers begin to be kept is said once, only with something before it', () => {
  const lines = [line('a', 'Marta', day(22, 9)), line('b', 'Ada', day(23, 9), { by: 'agent' })];
  expect(talkBlocks(lines, null, day(23, 9)).map((b) => b.answersFrom)).toEqual([false, true]);
  expect(talkBlocks(lines.slice(1), null, day(23, 9)).map((b) => b.answersFrom)).toEqual([false]);
});
