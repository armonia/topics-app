/**
 * The servers a chat keeps up, as a count of its row: the label says it when one
 * of them can be opened from other devices (BGVIS-08). On 24/10 a chat's server
 * listened on every interface and the sign looked the same as for one on the
 * loopback.
 *
 * @covers BGVIS-08, NATDEL-06
 */
import { describe, expect, test } from 'bun:test';
import type { RunningServiceSummary } from '../../../../shared/background-work';
import { pagesSegment, serversSegment } from './useChatCounts';

const tr = (key: string, vars?: Record<string, unknown>) => `${key} ${String(vars?.where)}`;
const server = (host: string, port: number): RunningServiceSummary => ({
  processId: `p${port}`, description: 'server', command: 'python3 -m http.server', listen: [{ host, port }],
});

describe('the servers of a chat on its row', () => {
  test('a server on every interface says LAN, and names it alone', () => {
    const s = serversSegment(tr, [server('127.0.0.1', 8781), server('*', 8777)])!;
    expect(s).toMatchObject({ n: 2, lan: true });
    expect(s.label).toBe('topic.serverOnLan 0.0.0.0:8777');
  });

  test('the label names the address open to the network, also when it is not the first', () => {
    const s = serversSegment(tr, [{ ...server('127.0.0.1', 5173), listen: [{ host: '127.0.0.1', port: 5173 }, { host: '*', port: 24678 }] }])!;
    expect(s.label).toBe('topic.serverOnLan 0.0.0.0:24678');
  });

  test('servers on the loopback only: no LAN; none running: nothing', () => {
    expect(serversSegment(tr, [server('127.0.0.1', 8781)])).toMatchObject({ lan: false, label: 'topic.serverOn 127.0.0.1:8781' });
    expect(serversSegment(tr, [{ ...server('127.0.0.1', 8781), ended: true } as unknown as RunningServiceSummary])).toBeNull();
    expect(serversSegment(tr, undefined)).toBeNull();
  });
});

describe('the pages of a chat on its row', () => {
  const pages = { total: 3, open: false, onToggle: () => {} };
  const used = { contextId: 'c1', topicId: 't1', url: 'https://example.com/', site: 'example.com', card: false };

  test('one an agent uses out of sight changes the sign, not the number its parent adds up', () => {
    expect(pagesSegment(tr, pages, [])).toMatchObject({ id: 'pages', n: 3, testId: 'topic-pages-chip' });
    expect(pagesSegment(tr, pages, [used])).toMatchObject({ id: 'page-in-use', n: 3, working: true });
  });

  test("a card's page counts by itself, and with none there is no pill", () => {
    expect(pagesSegment(tr, undefined, [{ ...used, card: true }])).toMatchObject({ n: 1 });
    expect(pagesSegment(tr, undefined, [])).toBeNull();
  });
});
