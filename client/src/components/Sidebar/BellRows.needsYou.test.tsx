/**
 * Every row of the needs-you list opens what it is about. A chat has no card
 * and no address of its own, and its row was the one with no «Open».
 *
 * @covers HOLD-31
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NeedsYouRow } from '../../../../shared/needs-you';
import { HubRow } from './BellRows';

const row = (over: Partial<NeedsYouRow>): NeedsYouRow =>
  ({ key: 'task:1', source: 'card', title: 'A title', reason: 'review', class: null, due: null, since: null, link: null, taskId: null, ...over });
const drawn = (r: NeedsYouRow) => renderToStaticMarkup(<HubRow entry={{ source: 'needs-you', key: r.key, row: r }} first />);

describe('a row of the needs-you list', () => {
  test.each([
    ['a card', row({ taskId: '1', link: '#task=1' }), 'data-target="task"'],
    ['a chat', row({ key: 'topic:abc', source: 'chat', reason: 'chat' }), 'data-target="chat"'],
    ['an agent in a terminal', row({ key: 'terminal:abc', source: 'chat', reason: 'chat' }), 'data-target="chat"'],
    ['an entry about an automation', row({ key: 'entry:3', source: 'entry', reason: 'decision', link: '#automations/job:nightly' }), 'data-target="automation"'],
    ['an entry with an address', row({ key: 'entry:1', source: 'entry', reason: 'decision', link: 'https://example.com/x' }), 'href="https://example.com/x"'],
  ] as const)('%s has its «Open»', (_what, r, how) => {
    const html = drawn(r);
    expect(html).toContain('data-testid="bell-open"');
    expect(html).toContain(how);
  });

  test('an entry that points nowhere offers nothing to open', () => {
    expect(drawn(row({ key: 'entry:2', source: 'entry', reason: 'decision' }))).not.toContain('data-testid="bell-open"');
  });
});
