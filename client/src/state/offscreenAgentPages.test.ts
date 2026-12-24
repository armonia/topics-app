/**
 * @covers TOPIC-BROWSER-06
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { registerTopicWindowDoor } from '../lib/topicWindowDoor';
import { publishTopicPages } from './topicBrowserPages';
import {
  getOffscreenPages, holdOffscreenPage, MAX_HELD_PAGES, releaseOffscreenPages,
} from './offscreenAgentPages';

const page = (contextId: string, topicId = 'chat') => ({ topicId, contextId, url: 'https://example.test/' });
const held = () => getOffscreenPages().map((p) => p.contextId);

afterEach(() => releaseOffscreenPages(() => true));

describe('the native view of a page whose chat is not on screen', () => {
  it('is let go when the chat comes on screen, and only that chat', () => {
    holdOffscreenPage(page('a'));
    holdOffscreenPage(page('b', 'other'));
    const close = registerTopicWindowDoor('chat', () => true);
    expect(held()).toEqual(['b']);
    close();
  });

  it('is let go when its sheet leaves the window', () => {
    publishTopicPages('chat', [{ contextId: 'a', url: '', title: '' }, { contextId: 'b', url: '', title: '' }]);
    holdOffscreenPage(page('a'));
    holdOffscreenPage(page('b'));
    publishTopicPages('chat', [{ contextId: 'b', url: '', title: '' }]);
    expect(held()).toEqual(['b']);
    publishTopicPages('chat', []);
    expect(held()).toEqual([]);
  });

  it('keeps one per page and drops the oldest past the cap', () => {
    for (let i = 0; i <= MAX_HELD_PAGES; i++) holdOffscreenPage(page(`p${i}`));
    holdOffscreenPage(page('p3'));
    expect(held()).toHaveLength(MAX_HELD_PAGES);
    expect(held()).not.toContain('p0');
  });
});
