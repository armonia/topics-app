/**
 * @covers BROWSER-LOGIN-01
 */
import { describe, expect, it, mock } from 'bun:test';
import { handleLoginDone, handleLoginRequest, type LoginRequestEffects } from './loginRequestCore';

function effects(popped = true): LoginRequestEffects & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    focusTab: mock(() => { calls.push('focus'); }),
    raiseWindow: mock(() => { calls.push('raise'); }),
    popOut: mock(async () => { calls.push('popout'); return popped; }),
  };
}

const REQ = { contextId: 'task-560413f6-login', url: 'https://example.test/login', topicId: 't1' };

describe('handleLoginRequest', () => {
  it('does not pop out when the main window already shows the chat', async () => {
    const fx = { ...effects(), shownInMain: mock(() => true) };
    const out = await handleLoginRequest({ ...REQ, detached: true }, fx);
    expect(fx.popOut).not.toHaveBeenCalled();
    expect(out.detached).toBe(false);
  });

  it('focuses the new tab and raises the window', async () => {
    const fx = effects();
    const out = await handleLoginRequest({ ...REQ, detached: false }, fx);
    expect(fx.calls).toEqual(['focus', 'raise']);
    expect(out.detached).toBe(false);
  });

  it('pops the topic out into a detached window, after raising, when asked', async () => {
    const fx = effects();
    const out = await handleLoginRequest({ ...REQ, detached: true }, fx);
    expect(fx.calls).toEqual(['focus', 'raise', 'popout']);
    expect(fx.popOut).toHaveBeenCalledWith('t1');
    expect(out.detached).toBe(true);
  });

  it('reports a window that did not open and never pops out without a topic', async () => {
    const refused = await handleLoginRequest({ ...REQ, detached: true }, effects(false));
    expect(refused.detached).toBe(false);
    const fx = effects();
    await handleLoginRequest({ contextId: 'c', url: 'u', detached: true }, fx);
    expect(fx.popOut).not.toHaveBeenCalled();
  });

  it('pops out only from the main window: every other window just focuses (card 92de2897)', async () => {
    const other = { ...effects(), isMain: mock(() => false) };
    const out = await handleLoginRequest({ ...REQ, detached: true }, other);
    expect(other.popOut).not.toHaveBeenCalled();
    expect(other.calls).toEqual(['focus', 'raise']);
    expect(out.detached).toBe(false);
    const main = { ...effects(), isMain: mock(() => true) };
    expect((await handleLoginRequest({ ...REQ, detached: true }, main)).detached).toBe(true);
  });
});

describe('handleLoginDone', () => {
  const DONE = { contextId: 'login-1', topicId: 't1' };

  it('the window holding the topic brings it back to main, then lets go of it', async () => {
    const calls: string[] = [];
    const out = await handleLoginDone(DONE, {
      holdsTopic: () => true,
      reattach: mock(async (id: string) => { calls.push(`reattach ${id}`); return true; }),
      release: mock((id: string) => { calls.push(`release ${id}`); }),
    });
    expect(out.reattached).toBe(true);
    expect(calls).toEqual(['reattach t1', 'release t1']);
  });

  it('keeps the topic when main never showed it, and ignores windows that do not hold it', async () => {
    const release = mock(() => {});
    expect((await handleLoginDone(DONE, { holdsTopic: () => true, reattach: async () => false, release })).reattached).toBe(false);
    expect(release).not.toHaveBeenCalled();
    const reattach = mock(async () => true);
    await handleLoginDone(DONE, { holdsTopic: () => false, reattach, release });
    expect(reattach).not.toHaveBeenCalled();
  });
});
