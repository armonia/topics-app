/**
 * THE FIRST SYNC WAITS FOR THE TOPICS.
 *
 * The layout seed opens the chats of `openChatTopicIds` even when `topics`
 * does not know them yet (a topic cache emptied or written badly). The empty
 * topic list then raised the first-sync gate, and the baseline of "topics
 * already here" was taken EMPTY: when the topics arrived the delta branch saw
 * every one of them as new and opened them all as tabs, the ones the user had
 * closed included, and the saved active chat was never restored.
 *
 * Driven through the real hook with `reactHarness` (no DOM in this project).
 *
 * @covers LAYOUT-01
 */
import { describe, test, expect } from 'bun:test';
import { createElement, useEffect } from 'react';
import { mount } from '../../../test/reactHarness';
import { useProjectChatSync } from './useProjectChatSync';
import type { ChatReconciliation } from './types';
import type { Pane, PaneGroup, Topic } from '../../../types';

const PROJECT = '/p/demo';

function topic(id: string, sortOrder: number): Topic {
  return {
    id, name: id, slug: id, parentId: null, links: [], sessionKey: id, color: '', icon: '',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    archived: false, projectPath: PROJECT, sortOrder,
  } as Topic;
}

// 04/10, pop-demo: every native sub-agent the chat spawned opened as a tab.
describe('useProjectChatSync, sub-agent chats', () => {
  test('a sub-agent arriving later opens no tab, and one saved as open is not restored', () => {
    const applied: ChatReconciliation[] = [];
    const child = (id: string): Topic => ({ ...topic(id, 9), subagentOf: 'A' } as Topic);
    let topics: Record<string, Topic> = { A: topic('A', 0), S1: child('S1') };
    const gateRefs = { initialChatsSyncedRef: { current: false } };

    function Probe() {
      useProjectChatSync({
        projectPath: PROJECT,
        topics,
        initial: { nonChatPanes: [], openChatTopicIds: ['A', 'S1'], activeChatTopicId: 'A' },
        panes: [],
        groups: [],
        focusedGroupId: null,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {},
        gateRefs,
        markChatSyncDone: () => {},
      });
      return null;
    }

    const h = mount(createElement(Probe));
    try {
      h.rerender();
      topics = { ...topics, S2: child('S2'), C: topic('C', 2) };
      h.rerender();
      const added = applied.flatMap(r => r.add.map(p => p.topicId));
      expect(added).toContain('A');
      expect(added).toContain('C');
      expect(added).not.toContain('S1');
      expect(added).not.toContain('S2');
    } finally {
      h.unmount();
    }
  });
});

describe('useProjectChatSync, a server snapshot naming sub-agent chats', () => {
  test('reopens the parent, not the sub-agents', () => {
    const applied: ChatReconciliation[] = [];
    const topics: Record<string, Topic> = { A: topic('A', 0), S1: { ...topic('S1', 1), subagentOf: 'A' } as Topic };
    const box: { hydrate: ((fresh: { nonChatPanes: Pane[]; openChatTopicIds?: string[] }) => void) | null } = { hydrate: null };

    function Probe() {
      const sync = useProjectChatSync({
        projectPath: PROJECT,
        topics,
        initial: { nonChatPanes: [], openChatTopicIds: [], activeChatTopicId: undefined },
        panes: [],
        groups: [],
        focusedGroupId: null,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {},
        gateRefs: { initialChatsSyncedRef: { current: false } },
        markChatSyncDone: () => {},
      });
      useEffect(() => { box.hydrate = sync.onServerHydrate; });
      return null;
    }

    const h = mount(createElement(Probe));
    try {
      if (!box.hydrate) throw new Error('useProjectChatSync did not mount');
      box.hydrate({ nonChatPanes: [], openChatTopicIds: ['A', 'S1'] });
      const added = applied.flatMap(r => r.add.map(p => p.topicId));
      expect(added).toContain('A');
      expect(added).not.toContain('S1');
    } finally {
      h.unmount();
    }
  });
});

// PANE-AUTH-04: a project singleton view has one id on every device.
describe('useProjectChatSync, remote panes and their identity', () => {
  function hydrateWith(local: Pane[], remote: Pane[]): Pane[] {
    const applied: ChatReconciliation[] = [];
    const box: { hydrate: ((fresh: { nonChatPanes: Pane[]; openChatTopicIds?: string[] }) => void) | null } = { hydrate: null };
    function Probe() {
      const sync = useProjectChatSync({
        projectPath: PROJECT,
        topics: {},
        initial: { nonChatPanes: local, openChatTopicIds: [], groups: [] as PaneGroup[] },
        panes: local,
        groups: [],
        focusedGroupId: null,
        applyChatReconciliation: (reconciliation) => { applied.push(reconciliation); },
        reopenChatPane: () => {},
        gateRefs: { initialChatsSyncedRef: { current: false } },
        markChatSyncDone: () => {},
      });
      useEffect(() => { box.hydrate = sync.onServerHydrate; });
      return null;
    }
    const h = mount(createElement(Probe));
    try {
      if (!box.hydrate) throw new Error('useProjectChatSync did not mount');
      box.hydrate({ nonChatPanes: remote });
      return applied.flatMap(reconciliation => reconciliation.add);
    } finally {
      h.unmount();
    }
  }
  const view = (id: string, type: Pane['type']): Pane => ({ id, type, title: id, preview: false } as Pane);
  const GIT_ID = `git:${encodeURIComponent(PROJECT)}`;

  test('a remote legacy singleton arrives with the project id', () => {
    const added = hydrateWith([view('files:here', 'files')], [view('git:old-random-id', 'git')]);
    expect(added.map(p => p.id)).toEqual([GIT_ID]);
    expect(added[0]?.stableKey).toBe('git:old-random-id');
  });

  test('a remote legacy singleton this device already has open is not added again', () => {
    expect(hydrateWith([view(GIT_ID, 'git')], [view('git:old-random-id', 'git')])).toEqual([]);
  });

  test('a type that mints its id per device is still skipped while one is open here', () => {
    expect(hydrateWith([view('file:here', 'file')], [view('file:there', 'file')])).toEqual([]);
  });
});

describe('useProjectChatSync, sub-agent tabs the saved layout seeded', () => {
  test('are closed at load; the parent chat stays', () => {
    const chatA: Pane = { id: 'chat:A', type: 'chat', topicId: 'A', title: 'A', preview: false };
    const chatS: Pane = { id: 'chat:S1', type: 'chat', topicId: 'S1', title: 'S1', preview: false };
    const group: PaneGroup = { id: 'g1', type: 'chat', paneIds: [chatA.id, chatS.id], activePaneId: chatA.id } as PaneGroup;
    const applied: ChatReconciliation[] = [];
    const topics: Record<string, Topic> = { A: topic('A', 0), S1: { ...topic('S1', 1), subagentOf: 'A' } as Topic };

    function Probe() {
      useProjectChatSync({
        projectPath: PROJECT,
        topics,
        initial: { nonChatPanes: [], openChatTopicIds: ['A', 'S1'], activeChatTopicId: 'A' },
        panes: [chatA, chatS],
        groups: [group],
        focusedGroupId: group.id,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {},
        gateRefs: { initialChatsSyncedRef: { current: false } },
        markChatSyncDone: () => {},
      });
      return null;
    }

    const h = mount(createElement(Probe));
    try {
      const removed = applied.flatMap(r => r.remove);
      expect(removed).toContain('chat:S1');
      expect(removed).not.toContain('chat:A');
    } finally {
      h.unmount();
    }
  });
});

// 23/12: a sub-agent's chat with no parent row to sit under lost its tab at
// every load, and with it its place in the sidebar. TOPIC-LISTED-02
describe('useProjectChatSync, sub-agent chats with no parent row to sit under', () => {
  const sub = (over: Partial<Topic>): Topic => ({ ...topic('S', 1), subagentOf: 'topic:P', ...over } as Topic);
  const parent = (over: Partial<Topic> = {}): Topic => ({ ...topic('P', 0), sessionKey: 'topic:P', ...over } as Topic);
  const CASES: Array<[string, Record<string, Topic>, boolean]> = [
    ['holds the project row', { P: parent(), S: sub({ listed: true }) }, true],
    ['its parent is archived', { P: parent({ archived: true }), S: sub({}) }, true],
    ['its parent is gone from the list', { S: sub({}) }, true],
    ['its parent is on screen', { P: parent(), S: sub({}) }, false],
    ['its parent is a terminal', { S: sub({ subagentOf: 'term-1' }) }, false],
  ];
  /** Mount with these panes, then hand over a server snapshot that lists S as open. */
  const load = (topics: Record<string, Topic>, panes: Pane[]) => {
    const applied: ChatReconciliation[] = [];
    const box: { hydrate: ((fresh: { nonChatPanes: Pane[]; openChatTopicIds?: string[] }) => void) | null } = { hydrate: null };
    function Probe() {
      const sync = useProjectChatSync({
        projectPath: PROJECT,
        topics,
        initial: { nonChatPanes: [], openChatTopicIds: ['S'], activeChatTopicId: undefined },
        panes,
        groups: [],
        focusedGroupId: null,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {},
        gateRefs: { initialChatsSyncedRef: { current: false } },
        markChatSyncDone: () => {},
      });
      useEffect(() => { box.hydrate = sync.onServerHydrate; });
      return null;
    }
    const h = mount(createElement(Probe));
    try {
      if (!box.hydrate) throw new Error('useProjectChatSync did not mount');
      const atLoad = applied.splice(0);
      box.hydrate({ nonChatPanes: [], openChatTopicIds: ['S'] });
      return { atLoad, hydrated: applied };
    } finally {
      h.unmount();
    }
  };
  const added = (rs: ChatReconciliation[]) => rs.some(r => r.add.some(p => p.topicId === 'S'));

  for (const [name, topics, keeps] of CASES) {
    test(`${name}: the tab ${keeps ? 'stays and is restored' : 'is closed and not restored'}`, () => {
      const pane: Pane = { id: 'chat:S', type: 'chat', topicId: 'S', title: 'S', preview: false };
      expect(load(topics, [pane]).atLoad.some(r => r.remove.includes('chat:S'))).toBe(!keeps);
      const bare = load(topics, []);
      expect(added(bare.atLoad)).toBe(keeps);
      expect(added(bare.hydrated)).toBe(keeps);
    });
  }
});

describe('useProjectChatSync, topics that arrive after the layout', () => {
  test('restores the saved chats and opens none of the closed ones', () => {
    const chatA: Pane = { id: 'chat:A', type: 'chat', topicId: 'A', title: 'A', preview: false };
    const group: PaneGroup = { id: 'g1', type: 'chat', paneIds: [chatA.id], activePaneId: chatA.id } as PaneGroup;
    const applied: ChatReconciliation[] = [];
    let topics: Record<string, Topic> = {};
    const gateRefs = { initialChatsSyncedRef: { current: false } };

    function Probe() {
      useProjectChatSync({
        projectPath: PROJECT,
        topics,
        initial: { nonChatPanes: [], openChatTopicIds: ['A'], activeChatTopicId: 'A' },
        panes: [chatA],
        groups: [group],
        focusedGroupId: group.id,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {},
        gateRefs,
        markChatSyncDone: () => {},
      });
      return null;
    }

    const h = mount(createElement(Probe));
    try {
      // The topics land: A was open, B and C had been closed by the user.
      topics = { A: topic('A', 0), B: topic('B', 1), C: topic('C', 2) };
      h.rerender();
      const added = applied.flatMap(r => r.add.map(p => p.topicId));
      expect(added).not.toContain('B');
      expect(added).not.toContain('C');
      // The saved active chat is restored by the first sync proper.
      expect(applied.some(r => r.activateInGroup?.paneId === chatA.id)).toBe(true);
    } finally {
      h.unmount();
    }
  });

  test('a layout with no chat panes waits for the topics too, and opens none of them', () => {
    // The saved layout holds only a terminal; the topic cache was empty, so
    // the topics list is still pending. Nothing told the first sync to wait:
    // it took an EMPTY baseline and the delta branch then opened every
    // non-archived topic of the project as a tab when the list arrived.
    const term: Pane = { id: 'terminal:t1', type: 'terminal', title: 'zsh', preview: false } as Pane;
    const group: PaneGroup = { id: 'g1', type: 'utility', paneIds: [term.id], activePaneId: term.id } as PaneGroup;
    const applied: ChatReconciliation[] = [];
    let topics: Record<string, Topic> = {};
    let topicsPending = true;
    const gateRefs = { initialChatsSyncedRef: { current: false } };

    function Probe() {
      useProjectChatSync({
        projectPath: PROJECT,
        topics,
        topicsPending,
        initial: { nonChatPanes: [], openChatTopicIds: [], activeChatTopicId: undefined },
        panes: [term],
        groups: [group],
        focusedGroupId: group.id,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {},
        gateRefs,
        markChatSyncDone: () => {},
      });
      return null;
    }

    const h = mount(createElement(Probe));
    try {
      topics = { A: topic('A', 0), B: topic('B', 1) };
      topicsPending = false;
      h.rerender();
      expect(applied.flatMap(r => r.add.map(p => p.topicId))).toEqual([]);
      // Once the list is known a topic that genuinely arrives later still opens.
      topics = { ...topics, C: topic('C', 2) };
      h.rerender();
      expect(applied.flatMap(r => r.add.map(p => p.topicId))).toEqual(['C']);
    } finally {
      h.unmount();
    }
  });

  test('the chats a server snapshot named before the topics arrived open with them, and only those', () => {
    // A fresh browser: nothing in localStorage, so `initial` is null and the
    // layout holds no chat at all. The server snapshot lands first and names
    // the open chats, but their topics are unknown yet, so it can open none of
    // them. When the topics arrive, the first sync must restore THOSE chats -
    // not none (the project window stays empty), and not every topic of the
    // project (the closed ones included).
    const applied: ChatReconciliation[] = [];
    let topics: Record<string, Topic> = {};
    let topicsPending = true;
    const gateRefs = { initialChatsSyncedRef: { current: false } };
    const box: { hydrate: ((fresh: { nonChatPanes: Pane[]; openChatTopicIds?: string[] }) => void) | null } = { hydrate: null };

    function Probe() {
      const sync = useProjectChatSync({
        projectPath: PROJECT,
        topics,
        topicsPending,
        initial: null,
        panes: [],
        groups: [],
        focusedGroupId: null,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {},
        gateRefs,
        markChatSyncDone: () => {},
      });
      useEffect(() => { box.hydrate = sync.onServerHydrate; });
      return null;
    }

    const h = mount(createElement(Probe));
    try {
      if (!box.hydrate) throw new Error('useProjectChatSync did not mount');
      box.hydrate({ nonChatPanes: [], openChatTopicIds: ['A', 'B'] });
      expect(applied.flatMap(r => r.add.map(p => p.topicId))).toEqual([]);
      topics = { A: topic('A', 0), B: topic('B', 1), C: topic('C', 2) };
      topicsPending = false;
      h.rerender();
      expect(applied.flatMap(r => r.add.map(p => p.topicId))).toEqual(['A', 'B']);
    } finally {
      h.unmount();
    }
  });
});

// 10/11: the Jarvis project window had 47 tabs, 40 of them chats Jarvis's
// channels and scheduled jobs had opened on their own.
describe('useProjectChatSync, chats an agent opened', () => {
  const agentChat = (id: string): Topic => ({ ...topic(id, 5), parentId: 'jarvis-canali' } as Topic);

  test('an agent chat arriving later opens no tab; a chat of his still does', () => {
    const applied: ChatReconciliation[] = [];
    let topics: Record<string, Topic> = { A: topic('A', 0) };
    function Probe() {
      useProjectChatSync({
        projectPath: PROJECT, topics,
        initial: { nonChatPanes: [], openChatTopicIds: ['A'], activeChatTopicId: 'A' },
        panes: [], groups: [], focusedGroupId: null,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {}, gateRefs: { initialChatsSyncedRef: { current: false } }, markChatSyncDone: () => {},
      });
      return null;
    }
    const h = mount(createElement(Probe));
    try {
      h.rerender();
      topics = { ...topics, J1: agentChat('J1'), D: { ...topic('D', 3), mcpPolicy: 'bridge-only' } as Topic, C: topic('C', 2) };
      h.rerender();
      const added = applied.flatMap(r => r.add.map(p => p.topicId));
      expect(added).toContain('C');
      expect(added).not.toContain('J1');
      expect(added).not.toContain('D');
    } finally {
      h.unmount();
    }
  });

  test('agent tabs already open are parked once at load, the active one stays', () => {
    const mk = (id: string): Pane => ({ id: 'chat:' + id, type: 'chat', topicId: id, title: id, preview: false });
    const panes = [mk('A'), mk('J1'), mk('J2')];
    const group = { id: 'g1', type: 'chat', paneIds: panes.map(p => p.id), activePaneId: 'chat:J2' } as PaneGroup;
    const applied: ChatReconciliation[] = [];
    const topics: Record<string, Topic> = { A: topic('A', 0), J1: agentChat('J1'), J2: agentChat('J2') };
    function Probe() {
      useProjectChatSync({
        projectPath: PROJECT, topics,
        initial: { nonChatPanes: [], openChatTopicIds: ['A', 'J1', 'J2'], activeChatTopicId: 'J2' },
        panes, groups: [group], focusedGroupId: group.id,
        applyChatReconciliation: (r) => { applied.push(r); },
        reopenChatPane: () => {}, gateRefs: { initialChatsSyncedRef: { current: false } }, markChatSyncDone: () => {},
      });
      return null;
    }
    const h = mount(createElement(Probe));
    try {
      const removed = applied.flatMap(r => r.remove);
      expect(removed).toContain('chat:J1');
      expect(removed).not.toContain('chat:J2');
      expect(removed).not.toContain('chat:A');
    } finally {
      h.unmount();
    }
  });
});
