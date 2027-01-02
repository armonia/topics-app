/**
 * EQUAL DATA, NO RECOMPUTE.
 *
 * Measured on an idle page: 12 project badges listed their board's lit cards 135
 * times a minute and got the same answer 815 times out of 816; the sidebar was
 * rebuilt 10 times a minute, 78% of them into the same tree. What woke them was
 * the background work of rows that are not lit, and polls that brought back the
 * same answer in a new object.
 *
 * @covers ATTN-COST-01
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../test/reactHarness';
import { attentionOf, litAttentionRows, type AttentionRows } from './attention';
import { boardLitCards } from './attentionRollups';
import { useNeedsYou } from './needsYou';
import { useBrowserContexts } from '../hooks/useBrowserContexts';
import { buildSidebarItems } from '../lib/buildSidebarItems';
import { inboxModel } from '../lib/inboxModel';
import type { AttentionSnapshot } from '../../../shared/attention';
import type { Topic, TerminalSessionInfo, WSMessage } from '../types';

function snap(subject: string, over: Partial<AttentionSnapshot> = {}): AttentionSnapshot {
  return {
    subject, state: 'idle', reason: null, outcome: null, detail: null, since: '2026-10-03T10:00:00.000Z',
    epoch: 1, seenEpoch: 0, lit: false, unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
  };
}
const rowsOf = (...rows: AttentionSnapshot[]): AttentionRows => new Map(rows.map((r) => [r.subject, r]));
const withRow = (rows: AttentionRows, row: AttentionSnapshot): AttentionRows => new Map(rows).set(row.subject, row);
const job = { id: 'b1', kind: 'shell', label: 'build', startedAt: '2026-10-03T10:00:00.000Z' } as AttentionSnapshot['background'][number];

describe('the lit rows', () => {
  const lit = snap('topic:a', { state: 'needs-you', lit: true });
  const rows = rowsOf(lit, snap('topic:b', { state: 'working' }));

  test('are the same map when only a row that is not lit moved', () => {
    const before = litAttentionRows(rows);
    expect([...before.keys()]).toEqual(['topic:a']);
    expect(litAttentionRows(withRow(rows, snap('topic:b', { state: 'working', background: [job] })))).toBe(before);
  });

  test('are a new map when a row lights up, goes out or changes', () => {
    const before = litAttentionRows(rows);
    const more = litAttentionRows(withRow(rows, snap('topic:b', { state: 'finished', outcome: 'done', lit: true })));
    expect([...more.keys()]).toEqual(['topic:a', 'topic:b']);
    expect(litAttentionRows(withRow(rows, snap('topic:a')))).not.toBe(before);
    expect(litAttentionRows(withRow(rows, { ...lit, unread: 4 })).get('topic:a')?.unread).toBe(4);
  });
});

describe('lit rows answer like all the rows', () => {
  let seed = 11;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(random() * a.length)]!;
  const PATHS = ['/w/app', '/w/app/sub', '/w/site'] as const;

  test('300 random worlds: whole sidebar and whole board counts', () => {
    let litSeen = 0;
    for (let i = 0; i < 300; i++) {
      const topics: Record<string, Topic> = {};
      const rows: AttentionSnapshot[] = [];
      const row = (subject: string, over: Partial<AttentionSnapshot> = {}) => rows.push(snap(subject, {
        state: pick(['idle', 'working', 'needs-you', 'finished'] as const), lit: random() < 0.6, outcome: pick([null, 'done', 'error'] as const),
        unread: Math.floor(random() * 4), background: random() < 0.3 ? [job] : [], ...over,
      }));
      for (let n = 0; n < 12; n++) {
        const id = `t${n}`;
        topics[id] = {
          id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: '', icon: '',
          createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T10:00:00.000Z',
          archived: random() < 0.3, projectPath: pick(PATHS), ...(random() < 0.2 ? { standalone: true } : {}),
        } as Topic;
        if (random() < 0.8) row(`topic:${id}`);
      }
      const terminalSessions = ['s1', 's2', 's3'].map((id) => ({
        id, name: id, createdAt: new Date(0).toISOString(), cwd: pick(PATHS), command: 'claude', clients: 1, type: pick(['claude-code', 'shell'] as const),
      })) as TerminalSessionInfo[];
      for (const s of terminalSessions) if (random() < 0.8) row(`terminal:${s.id}`);
      const cards = Array.from({ length: 6 }, (_, n) => ({ id: `c${n}`, projectId: pick(['p1', 'p2']), text: `Card ${n}` }));
      for (const c of cards) row(`task:${c.id}`, { reason: 'review', projectId: random() < 0.5 ? c.projectId : null, cardTitle: random() < 0.5 ? 'Own title' : null });

      const all = rowsOf(...rows);
      const lit = litAttentionRows(all);
      litSeen += lit.size;
      expect([...lit.keys()]).toEqual([...all.keys()].filter((k) => attentionOf(all, k).lit));
      const sidebar = (attention: AttentionRows) => buildSidebarItems({ topics, terminalSessions, attention, showArchived: i % 2 === 0, workspaceProjects: ['/w/app'] });
      expect(sidebar(lit)).toEqual(sidebar(all));
      for (const project of [null, 'p1', ['p1', 'p2']]) expect(boardLitCards(lit, cards, project)).toEqual(boardLitCards(all, cards, project));
    }
    expect(litSeen).toBeGreaterThan(1_000);
  });
});

describe('the cards are indexed once per list', () => {
  test('12 badges and the inbox read each card once', () => {
    let reads = 0;
    const cards = Array.from({ length: 50 }, (_, i) => ({ get id() { reads++; return `c${i}`; }, projectId: 'p1', text: `Card ${i}` }));
    const rows = rowsOf(snap('task:c3', { state: 'needs-you', reason: 'review', lit: true }));
    for (let i = 0; i < 12; i++) expect(boardLitCards(rows, cards, 'p1').map((c) => c.title)).toEqual(['Card 3']);
    expect(inboxModel(rows, {}, [], cards).waiting.map((c) => c.title)).toEqual(['Card 3']);
    expect(reads).toBeLessThanOrEqual(cards.length);
  });

  test('the inbox does not look up the project of a row at work', () => {
    let reads = 0;
    const busy = { id: 'a', name: 'Chat a', get projectPath() { reads++; return '/w/app'; } } as unknown as Topic;
    expect(inboxModel(rowsOf(snap('topic:a', { state: 'working' })), { a: busy }, [], []).working.map((w) => w.title)).toEqual(['Chat a']);
    expect(reads).toBe(0);
  });
});

describe('a poll that brings back the same answer', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const answer = (of: (url: string) => unknown) => {
    globalThis.fetch = (async (url: unknown) => new Response(JSON.stringify(of(String(url))), { headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
  };

  test('keeps the list of open browsers, and a changed one replaces it', async () => {
    let url = 'https://one.test';
    answer(() => ({ details: [{ id: 'b1', url }] }));
    let frame: (msg: WSMessage) => void = () => {};
    const onMessage = (h: (msg: WSMessage) => void) => { frame = h; return () => {}; };
    const seen: unknown[] = [];
    const Probe = () => { seen.push(useBrowserContexts(true, onMessage).contexts); return null; };
    const m = mount(createElement(Probe));
    await settle();
    const first = seen.at(-1);
    expect(first).toEqual([{ id: 'b1', url: 'https://one.test' }]);
    frame({ type: 'browser:navigate' } as WSMessage);
    await settle();
    expect(seen.at(-1)).toBe(first);
    url = 'https://two.test';
    frame({ type: 'browser:navigate' } as WSMessage);
    await settle();
    expect(seen.at(-1)).toEqual([{ id: 'b1', url: 'https://two.test' }]);
    m.unmount();
  });

  test('keeps the needs-you list, and a changed one replaces it', async () => {
    const realInterval = globalThis.setInterval;
    let tick: () => void = () => {};
    globalThis.setInterval = ((cb: () => void) => { tick = cb; return 0; }) as unknown as typeof setInterval;
    try {
      let title = 'One';
      answer((url) => (url.includes('/app-settings') ? { settings: { dockCount: 'needs-you' } } : [{ key: 'task:c1', title }]));
      const seen: unknown[] = [];
      const Probe = () => { seen.push(useNeedsYou()); return null; };
      const m = mount(createElement(Probe));
      await settle();
      const first = seen.at(-1);
      expect(first).toEqual({ mode: 'needs-you', rows: [{ key: 'task:c1', title: 'One' }] });
      tick();
      await settle();
      expect(seen.at(-1)).toBe(first);
      title = 'Two';
      tick();
      await settle();
      expect(seen.at(-1)).toEqual({ mode: 'needs-you', rows: [{ key: 'task:c1', title: 'Two' }] });
      m.unmount();
    } finally { globalThis.setInterval = realInterval; }
  });
});
