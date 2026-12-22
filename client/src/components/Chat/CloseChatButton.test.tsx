/**
 * The last row of a chat at rest, in its four states (no verdict, at work, can
 * be closed, waiting), and the one line per wait it shares with the background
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

  test('at work, or with a turn open, no row', () => {
    expect(draw({ phase: 'working', waits: [], handoff: null }).hosts).toEqual([]);
    openTurn();
    expect(draw({ phase: 'closable', waits: [], handoff: null }).hosts).toEqual([]);
    expect(draw(waiting([wait({ kind: 'person', label: 'Ada' })])).hosts).toEqual([]);
  });

  test('can be closed: the button, and the click asks for a plain archive', () => {
    const { hosts, byId, text } = draw({ phase: 'closable', waits: [], handoff: null });
    expect(byId('close-chat-button')).toBeDefined();
    expect(byId('close-chat-waiting')).toBeUndefined();
    expect(text).toBe(t('chat.closeChat', 'it'));
    (hosts.find((h) => h.type === 'button')!.props.onClick as () => void)();
    expect(requested).toEqual([{ type: 'topic-archive-requested', detail: { topicId: TOPIC } }]);
  });

  test('can be closed with its end-of-chat work failed or not on record: said beside the button, which stays', () => {
    for (const followUp of ['failed', 'missing'] as const) {
      const { byId, hosts } = draw({ phase: 'closable', waits: [], handoff: null, followUp });
      expect(byId('close-chat-follow-up')!.props.title).toBe(t(`chat.closeFollowUp.${followUp}`, 'it'));
      expect(hosts.some((h) => h.type === 'button')).toBe(true);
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
