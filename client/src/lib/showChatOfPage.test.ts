/**
 * @covers TOPIC-BROWSER-06
 */
import { describe, expect, it } from 'bun:test';
import { showChatOfPage, type ShowChatEffects } from './showChatOfPage';
import { handleLoginRequest } from './loginRequestCore';

function effects(over: Partial<ShowChatEffects> = {}): ShowChatEffects & { opened: string[] } {
  const opened: string[] = [];
  let door: (id: string) => void = () => {};
  return {
    opened,
    refresh: async () => {},
    owner: () => 'parent',
    onScreen: () => false,
    elsewhere: () => false,
    open: (id) => { opened.push(id); queueMicrotask(() => door(id)); },
    onDoor: (listener) => { door = listener; return () => {}; },
    ...over,
  };
}

describe('a login wall on a page whose chat is not on screen', () => {
  it('opens the chat that holds the page and waits for it to mount', async () => {
    const fx = effects();
    await showChatOfPage('child', 'child', fx);
    expect(fx.opened).toEqual(['parent']);
  });

  it('opens nothing for a chat already on screen, shown elsewhere, or a page no chat holds', async () => {
    for (const over of [{ onScreen: () => true }, { elsewhere: () => true }, { owner: () => null }]) {
      const fx = effects(over);
      await showChatOfPage('p', undefined, fx);
      expect(fx.opened).toEqual([]);
    }
  });

  it('opens the chat before focusing the tab, and leaves it to the pop-out when detached', async () => {
    const calls: string[] = [];
    const fx = {
      showChat: async () => { calls.push('show'); },
      focusTab: () => { calls.push('focus'); },
      popOut: async () => true,
      raiseWindow: () => {},
    };
    await handleLoginRequest({ contextId: 'p', url: '', detached: false }, fx);
    expect(calls).toEqual(['show', 'focus']);
    calls.length = 0;
    await handleLoginRequest({ contextId: 'p', url: '', detached: true, topicId: 't' }, fx);
    expect(calls).toEqual(['focus']);
  });
});
