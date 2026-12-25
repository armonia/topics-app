/**
 * @covers TOPIC-BROWSER-06
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { registerTopicWindowDoor } from '../lib/topicWindowDoor';
import { LOGIN_HOLD_MAX_MS } from '../lib/shell/pendingLogin';
import { signalsActions } from './signals';
import { publishTopicPages } from './topicBrowserPages';
import { windowPresenceActions } from './windowPresence';
import {
  getOffScreenPages, holdOffScreenPage, IDLE_UNMOUNT_MS, markPageMirrored, MAX_HELD_PAGES,
  releaseOffScreenPages, sweepOffScreenPages,
} from './offScreenAgentPages';

const page = (contextId: string, topicId = 'chat') => ({ topicId, contextId, url: 'https://example.test/' });
const held = () => getOffScreenPages().map((p) => p.contextId);

const noLogin = async () => false;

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

  it('keeps one per page, and past the cap drops the oldest idle one, never one in use', () => {
    holdOffScreenPage(page('p0'));
    signalsActions.setBrowserBusy('browser:p0', true);
    for (let i = 1; i <= MAX_HELD_PAGES; i++) holdOffScreenPage(page(`p${i}`));
    holdOffScreenPage(page('p3'));
    expect(held()).toHaveLength(MAX_HELD_PAGES);
    expect(held()).toContain('p0');
    expect(held()).not.toContain('p1');
  });

  it('goes over the cap when every page is in use', () => {
    signalsActions.setLiveStreamTopics(new Set(['chat']));
    for (let i = 0; i <= MAX_HELD_PAGES; i++) holdOffScreenPage(page(`p${i}`));
    expect(held()).toHaveLength(MAX_HELD_PAGES + 1);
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
