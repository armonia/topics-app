/**
 * @covers IDLE-09
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { markBrowserViewDead, markBrowserViewLive, markBrowserViewUnattended } from '../lib/shell/nativeBrowserRoster';
import { AGENT_PAGES_HOLD, isAgentPageInUse } from './agentPagesInUse';
import { holdOffScreenPage, releaseOffScreenPages } from './offScreenAgentPages';
import { signalsActions } from './signals';
import { publishTopicPages } from './topicBrowserPages';

afterEach(() => {
  signalsActions.setLiveStreamTopics(new Set());
  publishTopicPages('chat', []);
  releaseOffScreenPages(() => true);
  for (const id of ['page', 'chat']) markBrowserViewDead(id);
});

describe('a page an agent is using', () => {
  test('off screen it is in use for as long as it is kept', () => {
    expect(isAgentPageInUse()).toBe(false);
    holdOffScreenPage({ topicId: 'chat', contextId: 'page', url: 'https://example.test/' });
    expect(isAgentPageInUse()).toBe(true);
    releaseOffScreenPages(() => true);
    expect(isAgentPageInUse()).toBe(false);
    markBrowserViewUnattended('page', true);
    expect(isAgentPageInUse()).toBe(true);
  });

  test('in a pane it is in use until the turn of its chat ends, also between two commands', () => {
    publishTopicPages('chat', [{ contextId: 'page', url: '', title: '' }]);
    markBrowserViewLive('page');
    expect(isAgentPageInUse()).toBe(false);
    signalsActions.setLiveStreamTopics(new Set(['someone-else']));
    expect(isAgentPageInUse()).toBe(false);
    signalsActions.setLiveStreamTopics(new Set(['chat']));
    expect(isAgentPageInUse()).toBe(true);
    let told = 0;
    const stop = AGENT_PAGES_HOLD.subscribe(() => { told += 1; });
    signalsActions.setLiveStreamTopics(new Set());
    stop();
    expect(told).toBeGreaterThan(0);
    expect(isAgentPageInUse()).toBe(false);
  });
});
