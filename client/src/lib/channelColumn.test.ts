/**
 * @covers CHANNEL-ROW-01
 * @covers CHANNEL-ROW-03
 */
import { describe, expect, test } from 'bun:test';
import type { ChannelColumnRow } from '../../../shared/channel-column';
import { channelName, channelsByProject, keepKnown, laterReads, newReads, readsOf } from './channelColumn';

const row = (chat: string, over: Partial<ChannelColumnRow> = {}): ChannelColumnRow => ({
  projectPath: '/w/site', chat, service: 'discord', name: `#${chat}`, last: 100, state: null, arrivals: [], down: false, why: null, ...over,
});

describe('what is new in a channel', () => {
  test('the messages after the last reading, and since when', () => {
    const [a, b] = channelsByProject([row('a', { arrivals: [10, 20, 30] }), row('b', { arrivals: [10] })], { a: 10, b: 10 }).get('/w/site')!;
    expect(a).toMatchObject({ chat: 'a', unread: 2, since: 20 });
    expect(b).toMatchObject({ chat: 'b', unread: 0, since: 0 });
  });

  test('a channel seen for the first time starts read: its past is not news', () => {
    const rows = [row('a', { arrivals: [10, 90], last: 90 }), row('b')];
    expect(newReads(rows, { b: 5 })).toEqual({ a: 90 });
    expect(channelsByProject(rows, {}).get('/w/site')![0]!.unread).toBe(0);
  });

  test('two devices: the later reading of each channel wins', () => {
    expect(laterReads({ a: 10, b: 5 }, { a: 7, b: 9, c: 1 })).toEqual({ a: 10, b: 9, c: 1 });
    expect(readsOf({ a: 3, b: 'x', c: -1 })).toEqual({ a: 3 });
    expect(readsOf(null)).toEqual({});
  });
});

describe('a channel the service says nothing of', () => {
  test('keeps the name, the mark and the time this device already knew', () => {
    const [kept] = keepKnown([row('a', { service: '', name: null, last: 0, down: true })], [row('a', { last: 77 })]);
    expect(kept).toMatchObject({ service: 'discord', name: '#a', last: 77, down: true });
  });

  test('one never seen before stays without them', () => {
    expect(keepKnown([row('z', { service: '', name: null, last: 0 })], [])[0]).toMatchObject({ service: '', name: null });
  });
});

test('a sign put in front of the name is not part of it', () => {
  expect(channelName('\u{1F680} #lancio')).toBe('#lancio');
  expect(channelName('#clienti')).toBe('#clienti');
  expect(channelName('\u{1F680}')).toBe('\u{1F680}');
});
