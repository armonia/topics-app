/**
 * The bytes `topics-cache` costs with agents at work: the real persist path,
 * driven on a fake clock.
 *
 * @covers STORAGE-WAL-04
 */
import { describe, expect, test } from 'bun:test';
import type { Topic } from '../types';
import {
  createTopicsCacheWriter,
  emptyBuckets,
  persistBuckets,
  readTopicCaches,
  removeTopic,
  upsertTopics,
  type TopicBuckets,
} from './topicBuckets';

function rig() {
  const data = new Map<string, string>();
  let written = 0;
  let now = 0;
  let timers: { at: number; fn: () => void }[] = [];
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { written += v.length; data.set(k, v); },
  };
  const writer = createTopicsCacheWriter({
    storage,
    schedule: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
    cancel: (h) => { timers = timers.filter((t) => t !== h); },
  });
  const advance = (ms: number) => {
    now += ms;
    const due = timers.filter((t) => t.at <= now);
    timers = timers.filter((t) => t.at > now);
    for (const t of due) t.fn();
  };
  return { storage, writer, advance, written: () => written };
}

const topic = (i: number, extra: Partial<Topic> = {}): Topic => ({
  id: `t${i}`, name: `Topic ${i} ${'x'.repeat(900)}`, slug: `topic-${i}`, parentId: null, links: [],
  sessionKey: `s${i}`, color: '#000', icon: 'chat', createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z', archived: false, ...extra,
});

describe('topics-cache with agents at work', () => {
  test('20 topics changing every second for 2 minutes cost a tenth of a rewrite every 2 s', () => {
    const { storage, writer, advance, written } = rig();
    let buckets: TopicBuckets = upsertTopics(emptyBuckets(), Array.from({ length: 1000 }, (_, i) => topic(i)));
    const size = JSON.stringify(buckets.live).length;
    persistBuckets(emptyBuckets(), buckets, writer, true);
    const atRest = written();

    for (let second = 1; second <= 120; second++) {
      const next = upsertTopics(buckets, Array.from({ length: 20 }, (_, i) => topic(i, { updatedAt: `tick-${second}` })));
      persistBuckets(buckets, next, writer, true);
      buckets = next;
      advance(1000);
    }

    // The 2 s window rewrote the whole map sixty times in these two minutes.
    const before = size * 60;
    const after = written() - atRest;
    console.log(`topics-cache bytes in 120 s: ${before} before, ${after} after`);
    expect(after).toBeLessThan(before / 10);
    expect(readTopicCaches(storage).live).toEqual(buckets.live);
  });

  test('a removed and an added topic are read back as last written', () => {
    const { storage, writer } = rig();
    const first = upsertTopics(emptyBuckets(), Array.from({ length: 50 }, (_, i) => topic(i)));
    persistBuckets(emptyBuckets(), first, writer, true);
    const next = upsertTopics(removeTopic(first, 't3'), [topic(99)]);
    persistBuckets(first, next, writer, true);
    writer.flush();
    expect(readTopicCaches(storage).live).toEqual(next.live);
  });

  test('a change larger than the delta is worth becomes the new full copy', () => {
    const { storage, writer } = rig();
    const first = upsertTopics(emptyBuckets(), [topic(1), topic(2)]);
    persistBuckets(emptyBuckets(), first, writer, true);
    const next = upsertTopics(first, [topic(1, { updatedAt: 'later' })]);
    persistBuckets(first, next, writer, true);
    writer.flush();
    expect(storage.getItem('topics-cache')).toBe(JSON.stringify(next.live));
    expect(storage.getItem('topics-cache-delta') ?? '{}').toBe('{}');
  });

  test('the first frame is not written back, so the answer of the server is immediate', () => {
    const { storage, writer } = rig();
    const cached = upsertTopics(emptyBuckets(), [topic(1)]);
    persistBuckets(null, cached, writer, false);
    const server = upsertTopics(cached, [topic(2)]);
    persistBuckets(cached, server, writer, true);
    expect(readTopicCaches(storage).live).toEqual(server.live);
  });
});
