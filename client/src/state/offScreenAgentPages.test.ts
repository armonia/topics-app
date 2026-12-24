/**
 * @covers TOPIC-BROWSER-06
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { registerTopicWindowDoor } from '../lib/topicWindowDoor';
import { publishTopicPages } from './topicBrowserPages';
import {
  getOffScreenPages, holdOffScreenPage, MAX_HELD_PAGES, releaseOffScreenPages,
} from './offScreenAgentPages';

const page = (contextId: string, topicId = 'chat') => ({ topicId, contextId, url: 'https://example.test/' });
const held = () => getOffScreenPages().map((p) => p.contextId);

afterEach(() => releaseOffScreenPages(() => true));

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

  it('keeps one per page and drops the oldest past the cap', () => {
    for (let i = 0; i <= MAX_HELD_PAGES; i++) holdOffScreenPage(page(`p${i}`));
    holdOffScreenPage(page('p3'));
    expect(held()).toHaveLength(MAX_HELD_PAGES);
    expect(held()).not.toContain('p0');
  });
});
