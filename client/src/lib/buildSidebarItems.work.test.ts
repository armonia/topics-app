/**
 * A SIDEBAR REBUILD THAT NO TOPIC CAUSED DOES NOT WALK THE TOPIC MAP (card
 * b554cdb1).
 *
 * The sidebar is rebuilt on every attention, stream, terminal or pane change,
 * while the topic map keeps its identity across all of them. On a real
 * workspace the map holds ~16,000 topics, almost all archived, and each
 * rebuild walked it four times: that was the bulk of the garbage the renderer
 * made per frame. The test counts the reads of the map itself (a Proxy), so it
 * measures the work, not the time.
 *
 * @covers ATTN-COST-01
 */
import { describe, test, expect } from 'bun:test';
import { buildSidebarItems } from './buildSidebarItems';
import type { AttentionSnapshot } from '../../../shared/attention';
import type { Topic } from '../types';

const N = 2000;

function makeTopics(): Record<string, Topic> {
  const out: Record<string, Topic> = {};
  for (let i = 0; i < N; i++) {
    const id = `t${i}`;
    out[id] = {
      id, name: id, sessionKey: `topic:${id}`,
      archived: i >= 20,
      // Like the real map: agents' sessions and topics living in a worktree.
      projectPath: i % 50 === 1 ? '/Users/a/.topics/agents/jarvis' : i % 3 === 0 ? `/work/p${i % 7}` : i % 11 === 0 ? '/work/p1-wt' : undefined,
      ...(i === 5 ? { subagentOf: 'topic:t1' } : {}),
      createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', lastMessageAt: '2026-12-01T10:00:00.000Z',
    } as unknown as Topic;
  }
  return out;
}

/** The map behind a Proxy that counts every property read and key listing. */
function counted(target: Record<string, Topic>) {
  const hits = { reads: 0 };
  const proxy = new Proxy(target, {
    get(t, k, r) { hits.reads++; return Reflect.get(t, k, r); },
    ownKeys(t) { hits.reads++; return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, k) { hits.reads++; return Reflect.getOwnPropertyDescriptor(t, k); },
  });
  return { proxy, hits };
}

function snap(subject: string, epoch: number): AttentionSnapshot {
  return {
    subject, state: 'needs-you', reason: 'permission', outcome: null, detail: null, since: '2026-12-01T10:00:00.000Z',
    epoch, seenEpoch: 0, lit: true, unread: 0, turnUnseen: false, lastTurnAt: null, background: [],
  };
}

const base = { workspaceProjects: [], browserContexts: [], terminalSessions: [], showArchived: false, worktreeRoots: { '/work/p1-wt': '/work/p1' } };

describe('sidebar rebuild cost', () => {
  test('an attention change with the same topic map reads the map a bounded number of times, not once per topic', () => {
    const { proxy, hits } = counted(makeTopics());
    const first = buildSidebarItems({ ...base, topics: proxy, attention: new Map([['topic:t2', snap('topic:t2', 1)]]) });
    expect(first.length).toBeGreaterThan(0);

    // The frames that follow change attention only: the map is the same object.
    hits.reads = 0;
    for (let f = 2; f < 12; f++) {
      buildSidebarItems({ ...base, topics: proxy, attention: new Map([['topic:t3', snap('topic:t3', f)]]) });
    }
    // Before the cure each rebuild walked the map four times (~4 * 2 * N reads).
    // Lookups of a few ids by key are fine; a walk of the archive is not.
    expect(hits.reads / 10).toBeLessThan(N / 10);
  });

  test('the cached index gives the same rows as a fresh map with the same topics', () => {
    const topics = makeTopics();
    const attention = new Map([['topic:t2', snap('topic:t2', 1)]]);
    const warm = buildSidebarItems({ ...base, topics, attention });
    const again = buildSidebarItems({ ...base, topics, attention: new Map(attention) });
    const fresh = buildSidebarItems({ ...base, topics: { ...topics }, attention });
    const shape = (items: ReturnType<typeof buildSidebarItems>) => items.map((i) => [i.id, i.type, (i.children ?? []).map((c) => c.id)]);
    expect(shape(again)).toEqual(shape(warm));
    expect(shape(fresh)).toEqual(shape(warm));
  });
});
