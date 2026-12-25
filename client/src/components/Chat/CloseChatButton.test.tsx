/**
 * The last row of a chat at rest, in its five states (no verdict, at work, can
 * be closed, undeclared, waiting), and the one line per wait it shares with the background
 * work line.
 *
 * @covers CHAT-CLOSE-02
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount, type Harness } from '../../test/reactHarness';
import { CLOSE_WAIT_KINDS, type CloseState, type CloseWait } from '../../../../shared/close-state';
import { t } from '../../lib/i18n';
import { setCloseState } from '../../state/closeStates';
import { useAttentionStore } from '../../state/attention';
import { useSignalsStore } from '../../state/signals';
import { BackgroundWorkLine } from './BackgroundWorkLine';
import { CloseChatButton } from './CloseChatButton';

const g = globalThis as unknown as Record<string, unknown>;
const savedWindow = g.window;
const TOPIC = 'close-topic';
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

function draw(state: CloseState | null) {
  setCloseState(TOPIC, state);
  harness?.unmount();
  harness = mount(createElement(CloseChatButton, { topicId: TOPIC, isMobile: false }));
  const { hosts, text } = harness.last();
  return { hosts, text, byId: (id: string) => hosts.find((h) => h.props['data-testid'] === id) };
}

describe('the last row of a chat at rest', () => {
  test('no verdict, no row', () => {
    expect(draw(null).hosts).toEqual([]);
  });

  test('at work, or with a turn open, nothing said but the place kept, as tall as the row', () => {
    const rowHeight = (hosts: ReturnType<typeof draw>['hosts']) =>
      hosts.map((h) => String(h.props.className ?? '')).find((c) => c.includes('h-6.5'));
    const drawn = rowHeight(draw({ phase: 'undeclared', waits: [], handoff: null }).hosts);
    expect(drawn).toBeDefined();
    const place = (state: CloseState) => {
      const { hosts, byId, text } = draw(state);
      expect(byId('close-chat-place')!.props['aria-hidden']).toBe('true');
      expect(hosts.some((h) => h.type === 'button')).toBe(false);
      expect(text).toBe('');
      expect(rowHeight(hosts)).toBe(drawn);
    };
    place({ phase: 'working', waits: [], handoff: null });
    openTurn();
    place({ phase: 'closable', waits: [], handoff: null });
    place(waiting([wait({ kind: 'person', label: 'Ada' })]));
  });

  test('a turn open in a chat with no verdict keeps no place: no row would take it', () => {
    openTurn();
    expect(draw(null).hosts).toEqual([]);
  });

  test('can be closed: the button, and the click asks for a plain archive', () => {
    const { hosts, byId, text } = draw({ phase: 'closable', waits: [], handoff: null });
    expect(byId('close-chat-button')).toBeDefined();
    expect(byId('close-chat-waiting')).toBeUndefined();
    expect(text).toBe(t('chat.closeChat', 'it'));
    (hosts.find((h) => h.type === 'button')!.props.onClick as () => void)();
    expect(requested).toEqual([{ type: 'topic-archive-requested', detail: { topicId: TOPIC } }]);
  });

  test('can be closed with its end-of-chat work not on record: said beside the button, which stays', () => {
    const { byId, hosts } = draw({ phase: 'closable', waits: [], handoff: null, followUp: 'missing' });
    expect(byId('close-chat-follow-up')!.props.title).toBe(t('chat.closeFollowUp.missing', 'it'));
    expect(hosts.some((h) => h.type === 'button')).toBe(true);
  });

  test('undeclared: says so, with the same archive in its secondary form', () => {
    const classOfButton = () => String(harness!.last().hosts.find((h) => h.type === 'button')!.props.className);
    draw({ phase: 'closable', waits: [], handoff: null });
    expect(classOfButton()).toContain('border-app-border-light');
    const { hosts, byId, text } = draw({ phase: 'undeclared', waits: [], handoff: null });
    expect(byId('close-chat-undeclared')).toBeDefined();
    expect(byId('close-chat-button')).toBeUndefined();
    expect(byId('close-chat-waiting')).toBeUndefined();
    expect(text).toBe(`${t('chat.closeUndeclared', 'it')}${t('chat.closeChat', 'it')}`);
    expect(classOfButton()).not.toContain('border-app-border-light');
    // The text gives up room, never the button.
    expect(String(hosts.find((h) => h.type === 'span')!.props.className)).toContain('truncate');
    expect(classOfButton()).toContain('shrink-0');
    (hosts.find((h) => h.type === 'button')!.props.onClick as () => void)();
    expect(requested).toEqual([{ type: 'topic-archive-requested', detail: { topicId: TOPIC } }]);
  });

  test('under a finger every button is 44 by 44 and every state is as tall as the button', () => {
    const states: CloseState[] = [
      { phase: 'closable', waits: [], handoff: null },
      { phase: 'undeclared', waits: [], handoff: null },
      waiting([wait({ kind: 'card', label: 'Fix the login' })]),
      waiting([wait({ kind: 'card', label: 'Fix the login' })], { topicId: 'other', name: 'Release' }),
    ];
    for (const state of states) {
      const { hosts } = draw(state);
      const classes = hosts.map((h) => String(h.props.className ?? ''));
      expect(classes.some((c) => c.includes('h-6.5') && c.includes('coarse:h-11'))).toBe(true);
      for (const b of hosts.filter((h) => h.type === 'button')) {
        expect(String(b.props.className)).toContain('coarse:min-h-11 coarse:min-w-11');
      }
    }
  });

  test('waiting: the reasons on one line, no button', () => {
    const { hosts, byId, text } = draw(waiting([
      wait({ kind: 'pr', repo: 'acme/site', prNumber: 12 }),
      wait({ kind: 'card', label: 'Fix the login' }),
    ]));
    expect(byId('close-chat-waiting')).toBeDefined();
    expect(byId('close-chat-button')).toBeUndefined();
    expect(hosts.some((h) => h.type === 'button')).toBe(false);
    expect(text).toBe('Aspetta: PR #12, Fix the login');
    expect(hosts.find((h) => h.type === 'a')!.props.href).toBe('https://github.com/acme/site/pull/12');
  });

  test('past two reasons the row counts the others and the tooltip names them all', () => {
    const waits = ['one', 'two', 'three', 'four'].map((label) => wait({ kind: 'card', label }));
    const { hosts, text } = draw(waiting(waits));
    expect(text).toBe('Aspetta: one, two e altri 2');
    expect(hosts.some((h) => h.props.title === 'Aspetta: one, two, three, four')).toBe(true);
    expect(draw(waiting(waits.slice(0, 3))).text).toBe('Aspetta: one, two e un altro');
  });

  test('each kind in the words of the person', () => {
    const words = (w: CloseWait) => draw(waiting([w])).text.replace('Aspetta: ', '');
    expect(words(wait({ kind: 'question' }))).toBe('una tua risposta');
    expect(words(wait({ kind: 'unfinished' }))).toBe("la ripresa dell'ultimo turno, fermo a metà");
    expect(words(wait({ kind: 'goal', label: 'Ship the beta' }))).toBe('obiettivo: Ship the beta');
    for (const kind of ['card', 'person', 'mail', 'job', 'other'] as const) {
      expect(words(wait({ kind, label: 'As written' }))).toBe('As written');
    }
    // The label can be empty: whatever the kind, the row never prints a key or nothing at all.
    for (const kind of CLOSE_WAIT_KINDS) {
      const said = words(wait({ kind }));
      expect(said).not.toBe('');
      expect(said).not.toContain('closeWait');
    }
    const today = new Date();
    today.setHours(18, 5, 0, 0);
    expect(words(wait({ kind: 'time', at: today.toISOString() }))).toBe('18:05');
    const later = new Date(today.getTime() + 3 * 86_400_000);
    expect(words(wait({ kind: 'time', at: later.toISOString() }))).toMatch(new RegExp(`^${later.getDate()} \\S+.*18:05$`));
  });

  test('with a chat that follows the same waits, the click asks to hand over and archive', () => {
    const handoff = { topicId: 'other', name: 'Release' };
    const { byId, text } = draw(waiting([wait({ kind: 'card', label: 'Fix the login' })], handoff));
    expect(text).toContain('Passa a «Release» e archivia');
    (byId('close-chat-handoff')!.props.onClick as () => void)();
    expect(requested).toEqual([{ type: 'topic-archive-requested', detail: { topicId: TOPIC, handoffTo: handoff } }]);
  });
});

describe('one line for one wait', () => {
  const lineDrawn = () => {
    harness?.unmount();
    harness = mount(createElement(BackgroundWorkLine, { topicId: TOPIC, isMobile: false }));
    return harness.last().hosts.some((h) => h.props['data-testid'] === 'background-work-line');
  };

  test('the background line leaves the wait to the row that names it, unless a turn is open', () => {
    const rows = useAttentionStore.getState().rows;
    const task = { id: 'j1', kind: 'monitor', label: 'Watch the build', startedAt: '2026-12-20T10:00:00.000Z' };
    useAttentionStore.setState({ rows: new Map([[`topic:${TOPIC}`, { state: 'working', background: [task] }]]) as never });
    try {
      setCloseState(TOPIC, { phase: 'working', waits: [], handoff: null });
      expect(lineDrawn()).toBe(true);
      setCloseState(TOPIC, waiting([wait({ kind: 'card', label: 'Fix the login' })]));
      expect(lineDrawn()).toBe(false);
      openTurn();
      expect(lineDrawn()).toBe(true);
    } finally {
      useAttentionStore.setState({ rows });
    }
  });
});
