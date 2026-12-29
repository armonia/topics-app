/**
 * The strip says what its files are measured against and what to do with
 * them, on one row at rest, and it opens downward.
 *
 * @covers CHAT-USAB-08, CHAT-USAB-14, CHAT-CHANGES-02
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount, type Harness, type HostNode } from '../../test/reactHarness';
import { useTopicChanges } from '../../hooks/useTopicChanges';
import type { Topic } from '../../types';
import { ChangedFilesStrip } from './ChangedFilesStrip';
import type { TopicChanges } from '../../../../shared/topic-changes';

/** The strip fed as the chat feeds it: the list is read once, by the hook its row counts from. */
function Strip({ topic, onWSMessage }: { topic: Pick<Topic, 'id' | 'projectPath' | 'worktreeId'>; onWSMessage: Parameters<typeof useTopicChanges>[1] }) {
  return createElement(ChangedFilesStrip, { topic, changes: useTopicChanges(topic.id, onWSMessage) });
}

const g = globalThis as unknown as Record<string, unknown>;
const saved = { window: g.window, fetch: g.fetch };
let harness: Harness | null = null;
let changes: TopicChanges;

beforeEach(() => {
  g.window = {
    location: { origin: 'http://localhost', href: 'http://localhost/', pathname: '/', search: '' },
    history: { pushState: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  };
  g.fetch = async (input: unknown) => new Response(JSON.stringify(String(input).includes('/changes/diff')
    ? { stat: [], patch: '', truncated: false, revs: null }
    : changes));
});

afterEach(() => {
  harness?.unmount();
  harness = null;
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete g[key]; else g[key] = value;
  }
});

const host = (h: Harness, id: string): HostNode | undefined => h.last().hosts.find((n) => n.props['data-testid'] === id);

async function draw(worktreeId: string | null, git: TopicChanges['git'], taskId?: string): Promise<Harness> {
  changes = {
    files: [{ path: 'app.ts', kind: 'modified', turns: 1, lastAt: '' }],
    git,
    revs: null,
    ...(taskId ? { taskId } : {}),
  };
  const h = mount(createElement(Strip, {
    topic: { id: 't', projectPath: '/p', worktreeId },
    onWSMessage: () => () => {},
  }));
  harness = h;
  for (let i = 0; i < 100 && !host(h, 'chat-changes-chip'); i++) await new Promise((r) => setTimeout(r, 1));
  return h;
}

describe('the base of the summary', () => {
  test('a worktree names its branch and its base, with diff, merge and discard', async () => {
    const h = await draw('wt', { root: '/r', branch: 'claude/notte', base: 'main' }, 'card-1');
    expect(h.last().hosts.map((n) => n.props['data-testid'])).toEqual(expect.arrayContaining([
      'chat-changes-see-diff', 'chat-changes-merge', 'chat-changes-discard',
    ]));
    const summary = JSON.stringify(host(h, 'chat-changes-summary')?.props.children);
    expect(summary).toContain('claude/notte');
    expect(summary).toContain('main');
  });

  test('without a worktree it says since the start of the turn, and only offers the diff', async () => {
    const h = await draw(null, { root: '/r', branch: 'main', base: 'main' });
    const ids = h.last().hosts.map((n) => n.props['data-testid']);
    expect(ids).toContain('chat-changes-see-diff');
    expect(ids).not.toContain('chat-changes-merge');
    expect(ids).not.toContain('chat-changes-discard');
    // One row at rest: the words live in the chip, and there is no second bar.
    expect(ids).not.toContain('chat-changes-actions');
    expect(ids.filter((id) => id === 'chat-changes-chip')).toHaveLength(1);
    expect(host(h, 'chat-changes-see-diff')?.type).toBe('span');
    expect(JSON.stringify(host(h, 'chat-changes-summary')?.props.children)).not.toContain('claude/');
  });
});

describe('the strip opens downward', () => {
  test('the chip comes before the list in the strip', async () => {
    const h = await draw(null, { root: '/r', branch: 'main' });
    (host(h, 'chat-changes-chip')!.props.onClick as (e: { currentTarget: unknown }) => void)({ currentTarget: null });
    for (let i = 0; i < 100 && !host(h, 'chat-changes-panel'); i++) await new Promise((r) => setTimeout(r, 1));
    const ids = h.last().hosts.map((n) => n.props['data-testid']);
    expect(ids.indexOf('chat-changes-chip')).toBeGreaterThan(-1);
    expect(ids.indexOf('chat-changes-chip')).toBeLessThan(ids.indexOf('chat-changes-panel'));
  });
});
