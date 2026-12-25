/**
 * @covers TOPIC-BROWSER-06
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { registerTopicWindowDoor } from '../lib/topicWindowDoor';
import { releaseNativeViewHolder, retainNativeView } from '../lib/shell/nativeBrowserViews';
import { LOGIN_HOLD_MAX_MS } from '../lib/shell/pendingLogin';
import { signalsActions } from './signals';
import { publishTopicPages } from './topicBrowserPages';
import { windowPresenceActions } from './windowPresence';
import {
  endTurnOfPage, getOffScreenPages, holdOffScreenPage, IDLE_UNMOUNT_MS, markPageMirrored, MAX_HELD_PAGES,
  releaseOffScreenPages, sweepOffScreenPages, touchOffScreenPage,
} from './offScreenAgentPages';

const page = (contextId: string, topicId = 'chat') => ({ topicId, contextId, url: 'https://example.test/' });
const held = () => getOffScreenPages().map((p) => p.contextId);

const noLogin = async () => false;

/** Lets the pages asked for typed text answer. */
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/** The desktop shell, running the page's script against the fields each page shows. */
function withFields(fields: Record<string, { type: string; value: string }>): () => void {
  const g = globalThis as { window?: unknown };
  const had = g.window;
  const invoke = async (_cmd: string, args: { id: string; js: string }) => {
    const field = fields[args.id];
    const matches = (sel: string) => sel === 'input' || sel === `input[type="${field?.type}"]`;
    const querySelectorAll = (sel: string) => (field && sel.split(',').some(matches) ? [field] : []);
    return new Function('document', `return ${args.js}`)({ querySelectorAll }) as string;
  };
  g.window = Object.assign(Object.create((had ?? null) as object | null), { __TAURI_INTERNALS__: { invoke } });
  return () => { if (had === undefined) delete g.window; else g.window = had; };
}

afterEach(() => {
  releaseOffScreenPages(() => true);
  signalsActions.setLiveStreamTopics(new Set());
  signalsActions.setBrowserBusy('browser:p0', false);
  signalsActions.setBrowserBusy('browser:a', false);
  markPageMirrored('b', false);
  windowPresenceActions.setWindows([]);
});

describe('the native view of a page whose chat is not on screen', () => {
  it('is let go when the chat comes on screen, and only that chat', () => {
    holdOffScreenPage(page('a'));
    holdOffScreenPage(page('b', 'other'));
    const close = registerTopicWindowDoor('chat', () => true);
    expect(held()).toEqual(['b']);
    close();
  });

  it('is let go when its sheet leaves the window', () => {
    publishTopicPages('chat', [{ contextId: 'a', url: '', title: '' }, { contextId: 'b', url: '', title: '' }]);
    holdOffScreenPage(page('a'));
    holdOffScreenPage(page('b'));
    publishTopicPages('chat', [{ contextId: 'b', url: '', title: '' }]);
    expect(held()).toEqual(['b']);
    publishTopicPages('chat', []);
    expect(held()).toEqual([]);
  });

  it('keeps one per page, and past the cap drops the oldest idle one, never one in use', async () => {
    holdOffScreenPage(page('p0'));
    signalsActions.setBrowserBusy('browser:p0', true);
    for (let i = 1; i <= MAX_HELD_PAGES; i++) holdOffScreenPage(page(`p${i}`));
    holdOffScreenPage(page('p3'));
    await settle();
    expect(held()).toHaveLength(MAX_HELD_PAGES);
    expect(held()).toContain('p0');
    expect(held()).not.toContain('p1');
  });

  it('counts the tabs of cards and the pages of chats under one cap', async () => {
    holdOffScreenPage({ ...page('task-1', 'task-1'), card: { agentTopicId: 'worker' } });
    for (let i = 1; i <= MAX_HELD_PAGES; i++) holdOffScreenPage(page(`p${i}`));
    await settle();
    expect(held()).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  });

  it("keeps a card's tab while its agent works, then forgets it: the server asks again", async () => {
    signalsActions.setLiveStreamTopics(new Set(['worker']));
    holdOffScreenPage({ ...page('task-1', 'task-1'), card: { agentTopicId: 'worker' } });
    await sweepOffScreenPages(0, noLogin);
    await sweepOffScreenPages(IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual(['task-1']);
    signalsActions.setLiveStreamTopics(new Set());
    await sweepOffScreenPages(IDLE_UNMOUNT_MS, noLogin);
    await sweepOffScreenPages(2 * IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual([]);
    signalsActions.setLiveStreamTopics(new Set(['worker']));
    expect(held()).toEqual([]);
  });

  describe("at the end of the turn of a card's agent", () => {
    const typed = async () => true;
    const cardAtWork = () => {
      signalsActions.setLiveStreamTopics(new Set(['worker']));
      holdOffScreenPage({ ...page('task-1', 'task-1'), card: { agentTopicId: 'worker' } });
    };

    it('a form left halfway stays, waiting, for ten minutes', async () => {
      cardAtWork();
      expect(await endTurnOfPage('task-1', false, 0, typed)).toBe(true);
      await sweepOffScreenPages(LOGIN_HOLD_MAX_MS - 1, typed);
      expect(held()).toEqual(['task-1']);
      await sweepOffScreenPages(LOGIN_HOLD_MAX_MS, typed);
      expect(held()).toEqual([]);
    });

    it('a page with nothing typed closes at once, even before the signal goes off here', async () => {
      cardAtWork();
      expect(await endTurnOfPage('task-1', false, 0, noLogin)).toBe(false);
      expect(held()).toEqual([]);
    });

    it('the server says when the wait is over, typed text or not', async () => {
      cardAtWork();
      await endTurnOfPage('task-1', false, 0, typed);
      expect(await endTurnOfPage('task-1', true, 1, typed)).toBe(false);
      expect(held()).toEqual([]);
    });

    it('a turn that starts again has the page back, whether it calls it or not', async () => {
      cardAtWork();
      await endTurnOfPage('task-1', false, 0, typed);
      signalsActions.setLiveStreamTopics(new Set());
      signalsActions.setLiveStreamTopics(new Set(['worker']));
      await sweepOffScreenPages(LOGIN_HOLD_MAX_MS, noLogin);
      expect(held()).toEqual(['task-1']);
      // Called while the page was still answering about its text.
      const asked = endTurnOfPage('task-1', false, 0, async () => { touchOffScreenPage('task-1'); return false; });
      expect(await asked).toBe(false);
      expect(held()).toEqual(['task-1']);
    });
  });

  it('a call on the page starts the wait over, and a pane that mounts it stops it', async () => {
    holdOffScreenPage(page('a'));
    await sweepOffScreenPages(0, noLogin);
    touchOffScreenPage('a');
    await sweepOffScreenPages(IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual(['a']);
    retainNativeView('a');
    retainNativeView('a');
    await sweepOffScreenPages(3 * IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual(['a']);
    releaseNativeViewHolder('a');
    releaseNativeViewHolder('a');
    await sweepOffScreenPages(4 * IDLE_UNMOUNT_MS, noLogin);
    await sweepOffScreenPages(5 * IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual([]);
  });

  it('goes over the cap when every page is in use', async () => {
    signalsActions.setLiveStreamTopics(new Set(['chat']));
    for (let i = 0; i <= MAX_HELD_PAGES; i++) holdOffScreenPage(page(`p${i}`));
    await settle();
    expect(held()).toHaveLength(MAX_HELD_PAGES + 1);
  });

  it('keeps a login typed halfway when a seventh page arrives, and drops the oldest empty one', async () => {
    const restore = withFields({ login: { type: 'password', value: 'hunter2' } });
    try {
      holdOffScreenPage(page('login'));
      for (let i = 1; i <= MAX_HELD_PAGES; i++) holdOffScreenPage(page(`p${i}`));
      await settle();
      expect(held()).toEqual(['login', 'p2', 'p3', 'p4', 'p5', 'p6']);
    } finally { restore(); }
  });

  it('keeps text typed in any form for ten minutes, not one', async () => {
    const restore = withFields({ form: { type: 'text', value: 'a long answer' } });
    try {
      holdOffScreenPage(page('form'));
      holdOffScreenPage(page('empty'));
      await sweepOffScreenPages(0);
      await sweepOffScreenPages(LOGIN_HOLD_MAX_MS - 1);
      expect(held()).toEqual(['form']);
      await sweepOffScreenPages(LOGIN_HOLD_MAX_MS);
      expect(held()).toEqual([]);
    } finally { restore(); }
  });

  it('comes back on the address its sheet has now, not the one it was opened on', async () => {
    const sheet = (url: string) => publishTopicPages('chat', [{ contextId: 'a', url, title: '' }]);
    sheet('https://example.test/');
    holdOffScreenPage(page('a'));
    sheet('https://example.test/b');
    await sweepOffScreenPages(0, noLogin);
    await sweepOffScreenPages(IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual([]);
    signalsActions.setLiveStreamTopics(new Set(['chat']));
    expect(getOffScreenPages().map((p) => p.url)).toEqual(['https://example.test/b']);
  });

  it('is let go when a signal stays on for four hours, and only a new turn brings it back', async () => {
    const fourHours = 4 * 60 * 60_000;
    signalsActions.setLiveStreamTopics(new Set(['chat']));
    holdOffScreenPage(page('a'));
    await sweepOffScreenPages(0, noLogin);
    await sweepOffScreenPages(fourHours - 1, noLogin);
    await sweepOffScreenPages(fourHours - 1 + IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual(['a']);
    signalsActions.setBrowserBusy('browser:other', true);
    signalsActions.setBrowserBusy('browser:other', false);
    await sweepOffScreenPages(fourHours - 1 + 2 * IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual([]);
    signalsActions.setBrowserBusy('browser:other', true);
    signalsActions.setBrowserBusy('browser:other', false);
    expect(held()).toEqual([]);
    signalsActions.setLiveStreamTopics(new Set());
    signalsActions.setLiveStreamTopics(new Set(['chat']));
    expect(held()).toEqual(['a']);
  });

  it('is let go once the agent is done and the page is still, and comes back when it works again', async () => {
    signalsActions.setLiveStreamTopics(new Set(['chat']));
    holdOffScreenPage(page('a'));
    await sweepOffScreenPages(0, noLogin);
    await sweepOffScreenPages(IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual(['a']);
    signalsActions.setLiveStreamTopics(new Set());
    await sweepOffScreenPages(IDLE_UNMOUNT_MS, noLogin);
    await sweepOffScreenPages(2 * IDLE_UNMOUNT_MS, noLogin);
    expect(held()).toEqual([]);
    signalsActions.setLiveStreamTopics(new Set(['chat']));
    expect(held()).toEqual(['a']);
  });

  it('stays while it is loading, mirrored to another device or holding a typed login', async () => {
    holdOffScreenPage(page('a'));
    holdOffScreenPage(page('b'));
    holdOffScreenPage(page('c'));
    signalsActions.setBrowserBusy('browser:a', true);
    markPageMirrored('b', true);
    const typed = async (id: string) => id === 'c';
    await sweepOffScreenPages(0, typed);
    await sweepOffScreenPages(IDLE_UNMOUNT_MS, typed);
    expect(held()).toEqual(['a', 'b', 'c']);
    await sweepOffScreenPages(LOGIN_HOLD_MAX_MS, typed);
    expect(held()).toEqual(['a', 'b']);
  });

  it('is let go when its chat is shown in another window, which now drives it', () => {
    holdOffScreenPage(page('a'));
    holdOffScreenPage(page('b', 'other'));
    windowPresenceActions.setWindows([{ windowId: 'w2', clientId: 'c2', detached: true, topicIds: ['chat'] }]);
    expect(held()).toEqual(['b']);
  });
});
