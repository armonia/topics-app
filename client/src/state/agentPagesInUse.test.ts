/**
 * @covers IDLE-09
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { markBrowserViewDead, markBrowserViewLive, markBrowserViewUnattended } from '../lib/shell/nativeBrowserRoster';
import { AGENT_PAGES_HOLD, isAgentPageInUse } from './agentPagesInUse';
import { holdOffScreenPage, releaseOffScreenPages } from './offScreenAgentPages';
import { signalsActions, type SessionActivitySignal } from './signals';
import { publishTopicPages } from './topicBrowserPages';

afterEach(() => {
  signalsActions.setLiveStreamTopics(new Set());
  signalsActions.setSessionActivity(new Map());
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

  test('in a pane, a turn that is over and waits to be read does not use it, one that stands on a permission does', () => {
    markBrowserViewLive('page');
    const chatIs = (phase: SessionActivitySignal['phase'], tier: SessionActivitySignal['tier'], working = false) =>
      signalsActions.setSessionActivity(new Map([['chat', { phase, tier, working, since: 1 }]]));
    const held = () => {
      const inUse: boolean[] = [];
      chatIs('tool-running', null, true);
      inUse.push(isAgentPageInUse());
      chatIs('awaiting-approval', 'input');
      inUse.push(isAgentPageInUse());
      chatIs('awaiting-user', 'done');
      inUse.push(isAgentPageInUse());
      return inUse;
    };
    publishTopicPages('chat', [{ contextId: 'page', url: '', title: '' }]);
    expect(held()).toEqual([true, true, false]);
    // The chat's own page carries its id.
    publishTopicPages('chat', []);
    markBrowserViewLive('chat');
    expect(held()).toEqual([true, true, false]);
  });
});
