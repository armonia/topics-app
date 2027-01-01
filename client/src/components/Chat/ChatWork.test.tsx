/**
 * The one row over the composer: what is going on or what is needed, from the
 * server's verdict, and the one action that goes with it.
 *
 * @covers CHAT-WORK-02, CHAT-CLOSE-02
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount, type Harness } from '../../test/reactHarness';
import { CLOSE_WAIT_KINDS, type CloseState, type CloseWait } from '../../../../shared/close-state';
import { setCloseState } from '../../state/closeStates';
import type { OwnWait } from '../../state/chatOwnWaits';
import { useSignalsStore } from '../../state/signals';
import { ChatWorkRow, type WorkCounts } from './ChatWork';

const g = globalThis as unknown as Record<string, unknown>;
const savedWindow = g.window;
const TOPIC = 'work-topic';
let requested: unknown[] = [];
let harness: Harness | null = null;

beforeEach(() => {
  requested = [];
  g.window = {
    location: { origin: 'http://localhost', href: 'http://localhost/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (e: Event) => { requested.push({ type: e.type, detail: (e as CustomEvent).detail }); return true; },
  };
});

afterEach(() => {
  harness?.unmount();
  harness = null;
  setCloseState(TOPIC, null);
  useSignalsStore.setState({ liveStreamTopics: new Set() });
  if (savedWindow === undefined) delete g.window; else g.window = savedWindow;
});

const wait = (over: Partial<CloseWait> & Pick<CloseWait, 'kind'>): CloseWait => ({ key: `${over.kind}:${over.label ?? ''}`, label: '', ...over });
const waiting = (waits: CloseWait[], handoff: CloseState['handoff'] = null): CloseState => ({ phase: 'waiting', waits, handoff });
const openTurn = () => useSignalsStore.setState({ liveStreamTopics: new Set([TOPIC]) });

const NONE: WorkCounts = { agents: 0, atWork: 0, commands: 0, servers: 0, waits: [], own: [], done: 0, steps: 0, files: 0, questions: 0, questionInView: false, resuming: false, silentMs: 0 };
let resumed = 0;

function draw(state: CloseState | null, counts: Partial<WorkCounts> = {}, open = false, inFlow = false) {
  setCloseState(TOPIC, state);
  harness?.unmount();
  harness = mount(createElement(ChatWorkRow, {
    topicId: TOPIC, counts: { ...NONE, ...counts }, hasContent: !!(counts.steps || counts.agents || counts.files), open, inFlow, mode: 'panel', onToggle: () => {}, onAnswer: () => {}, onResume: () => { resumed++; },
  }));
  const { hosts } = harness.last();
  const byId = (id: string) => hosts.find((h) => h.props['data-testid'] === id);
  return { hosts, byId, says: () => harness!.last().text };
}

describe('the row of a chat', () => {
  test('nothing to say keeps its place, empty', () => {
    expect(draw(null).byId('chat-work-row')?.props['data-empty']).toBe('');
  });
  test('a chat that said nothing about being over has no row, and no way into an empty panel', () => {
    const quiet: CloseState = { phase: 'undeclared', waits: [], handoff: null };
    expect(draw(quiet).byId('chat-work-row')?.props['data-empty']).toBe('');
    const withFiles = draw(quiet, { files: 3 });
    expect(withFiles.byId('chat-work-files')).toBeDefined();
    expect(withFiles.byId('chat-standing-archive')).toBeUndefined();
    expect(withFiles.says()).not.toContain('finito');
  });
  test('a question whole on screen is not asked again by the row', () => {
    const state: CloseState = { phase: 'waiting', waits: [wait({ kind: 'question' })], handoff: null };
    const row = draw(state, { agents: 5, atWork: 5, questions: 2, questionInView: true });
    expect(row.says()).toContain('5 agenti al lavoro');
    expect(row.byId('chat-standing-answer')).toBeUndefined();
    expect(draw(state, { questions: 2, questionInView: true }).byId('chat-work-row')?.props['data-empty']).toBe('');
  });
  test('the work left running is named, says when it went silent and when it is about to come back', () => {
    const row = draw({ phase: 'working', waits: [], handoff: null }, { waits: [{ key: 'b', kind: 'monitor', label: 'build', count: 1 }, { key: 'c', kind: 'pr', label: 'PR #12', count: 3 }], silentMs: 25 * 60_000 });
    expect(row.says()).toContain('Aspetta: build, PR #12');
    expect(row.byId('chat-work-silent')).toBeDefined();
    openTurn();
    expect(draw(null, { resuming: true }).says()).toContain('Sta per riprendere');
  });
  test('in a chat with no message yet it takes no place, and a goal set there is reachable', () => {
    expect(draw(null, {}, false, true).byId('chat-work-row')).toBeUndefined();
    expect(draw(null, { steps: 2 }, false, true).byId('chat-work-toggle')).toBeDefined();
  });
  test('what the person has to do comes before who is at work', () => {
    const row = draw({ phase: 'working', waits: [wait({ kind: 'question' })], handoff: null }, { agents: 6, atWork: 5, questions: 2 });
    expect(row.says()).toContain('Aspetta 2 tue risposte');
    expect(row.byId('chat-standing-answer')).toBeDefined();
  });
  test('agents at work are said, never that the chat stopped', () => {
    const row = draw(waiting([wait({ kind: 'goal', label: 'Ship the beta' })]), { agents: 4, atWork: 4 });
    expect(row.says()).toContain('4 agenti al lavoro');
    expect(row.says()).not.toContain('Ship the beta');
  });
  test('stopped says why in words, with the way to go on and never the title of the goal', () => {
    const row = draw(waiting([wait({ kind: 'goal', label: 'Ship the beta' })]));
    expect(row.says()).toContain('Ferma: nessuno al lavoro');
    expect(row.says()).not.toContain('Ship the beta');
    (row.byId('chat-standing-resume')?.props.onClick as () => void)();
    expect(resumed).toBe(1);
    expect(draw(waiting([wait({ kind: 'unfinished' })])).says()).toContain('Ferma: turno interrotto a metà');
  });
  test('a mail it waits for is named with its hour, shut panel', () => {
    const own: OwnWait = { key: 'mail:1', kind: 'mail', text: 'Aspetta una mail da chi@example.com', until: 'scade 23:10', expired: false };
    // The background list knows the same wait: told once, by the banner's reading.
    const row = draw({ phase: 'working', waits: [], handoff: null }, { own: [own], waits: [{ key: 'chi@example.com', kind: 'mail', label: 'chi@example.com', count: 1 }] });
    expect(row.says()).toContain('Aspetta una mail da chi@example.com');
    expect(row.says()).toContain('scade 23:10');
    expect(row.byId('chat-work-waits')).toBeUndefined();
  });

  test('with agents at work the wait is counted, not lost', () => {
    const own: OwnWait = { key: 'local:1', kind: 'local', text: 'Aspetta che esista il file a.txt', until: 'scade 23:10', expired: false };
    const state: CloseState = { phase: 'working', waits: [], handoff: null };
    setCloseState(TOPIC, state);
    harness = mount(createElement(ChatWorkRow, { topicId: TOPIC, counts: { ...NONE, agents: 3, atWork: 3, own: [own] }, hasContent: true, open: false, mode: 'panel', onToggle: () => {}, onAnswer: () => {}, onResume: () => {} }));
    const { hosts, text } = harness.last();
    expect(text).toContain('3 agenti al lavoro');
    expect(hosts.find((h) => h.props['data-testid'] === 'chat-work-waits')).toBeDefined();
  });

  test('a mail that ran out is said when there is nothing else to say', () => {
    const own: OwnWait = { key: 'mail:1', kind: 'mail', text: 'Aspettava una mail da chi@example.com', until: 'scaduta 09:00', expired: true };
    const row = draw(null, { own: [own] });
    expect(row.says()).toContain('Aspettava una mail da chi@example.com');
    expect(row.byId('chat-work-waits')).toBeUndefined();
  });

  test('a pull request it waits for is a link', () => {
    const row = draw(waiting([wait({ kind: 'pr', repo: 'acme/shop', prNumber: 12 })]));
    expect(row.hosts.find((h) => h.props.href)?.props.href).toBe('https://github.com/acme/shop/pull/12');
  });
  test('finished archives, and a chat somebody else follows hands its waits over', () => {
    (draw({ phase: 'closable', waits: [], handoff: null }).byId('chat-standing-archive')?.props.onClick as () => void)();
    const to = { topicId: 'other', name: 'Regia' };
    (draw(waiting([wait({ kind: 'pr' })], to)).byId('chat-standing-handoff')?.props.onClick as () => void)();
    expect(requested.map((r) => (r as { detail: unknown }).detail)).toEqual([{ topicId: TOPIC }, { topicId: TOPIC, handoffTo: to }]);
  });
  test('open, the counts are in the panel and not on the row', () => {
    expect(draw(null, { steps: 41, done: 11 }).byId('chat-work-plan')).toBeDefined();
    expect(draw(null, { steps: 41, done: 11 }, true).byId('chat-work-plan')).toBeUndefined();
  });
  test('with a turn open the row does not speak for the chat', () => {
    openTurn();
    expect(draw(waiting([wait({ kind: 'pr' })])).byId('chat-work-row')?.props['data-empty']).toBe('');
  });
  test('an hour it waits for is written as one, with the day when it is not today', () => {
    const today = new Date();
    today.setHours(18, 5, 0, 0);
    expect(draw(waiting([wait({ kind: 'time', at: today.toISOString() })])).says()).toContain('Aspetta: 18:05');
    const later = new Date(today.getTime() + 3 * 86_400_000);
    expect(draw(waiting([wait({ kind: 'time', at: later.toISOString() })])).says()).toMatch(new RegExp(`Aspetta: ${later.getDate()} \\S+.*18:05`));
  });
  test('a chat run by another one names it, and asks the person nothing', () => {
    const row = draw(waiting([wait({ kind: 'parent', label: 'The game' })]));
    expect(row.says()).toContain('Non aspetta te: la segue The game');
    expect(row.byId('chat-work-row')?.props['data-standing']).toBe('onItsOwn');
    expect(row.byId('chat-standing-answer')).toBeUndefined();
  });
  test('no kind of wait prints a key or nothing', () => {
    for (const kind of CLOSE_WAIT_KINDS) {
      const said = draw(waiting([wait({ kind })])).says();
      expect(said).not.toMatch(/chat\.|closeWait|: *$/);
    }
  });
});
