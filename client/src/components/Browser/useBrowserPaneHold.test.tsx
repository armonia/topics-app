/**
 * The wiring from the login watch to the residency hold (card 7a61541d): a
 * hidden native browser pane with a login typed halfway is HELD in the real
 * residency registry, and the hold ends when the pane is visible again, when
 * the bound expires and when the pane unmounts. `pendingLogin.test.ts` proves
 * the decision; this proves the panel's hook feeds it to `usePaneHold`.
 *
 * Driven through the real hooks with `reactHarness` (no DOM in this project).
 *
 * @covers LEAK-01
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../../test/reactHarness';
import { PaneKeysContext } from '../../state/pane/residency/holds';
import { __residencyDebug, __resetResidency } from '../../state/pane/residency/registry';
import { PENDING_LOGIN_JS } from '../../lib/shell/pendingLogin';
import { useBrowserPaneHold } from './useBrowserPaneHold';

const KEY = 'browser:ctx-1';
const KEYS = [KEY];
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const heldCount = () => __residencyDebug().holds[KEY] ?? 0;

function setup(answer: string) {
  const state = { agentActive: false, ready: true, isVisible: true };
  const asked: Array<{ id: string; js: string }> = [];
  const evaluate = async (id: string, js: string) => {
    asked.push({ id, js });
    return answer;
  };
  const seen: boolean[] = [];
  function Probe() {
    seen.push(useBrowserPaneHold('ctx-1', state, evaluate));
    return null;
  }
  const h = mount(createElement(PaneKeysContext.Provider, { value: KEYS }, createElement(Probe)));
  return { h, state, asked, held: () => seen[seen.length - 1] };
}

afterEach(() => __resetResidency());

describe('useBrowserPaneHold', () => {
  test('hidden with a login typed: the pane is held in the registry; visible again: released', async () => {
    const { h, state, asked, held } = setup('1');
    try {
      expect(heldCount()).toBe(0);
      state.isVisible = false;
      h.rerender();
      await flush();
      expect(asked).toEqual([{ id: 'ctx-1', js: PENDING_LOGIN_JS }]);
      expect(held()).toBe(true);
      expect(heldCount()).toBe(1);

      state.isVisible = true;
      h.rerender();
      expect(held()).toBe(false);
      expect(heldCount()).toBe(0);
    } finally {
      h.unmount();
    }
  });

  test('hidden with nothing typed: no hold', async () => {
    const { h, state, held } = setup('0');
    try {
      state.isVisible = false;
      h.rerender();
      await flush();
      expect(held()).toBe(false);
      expect(heldCount()).toBe(0);
    } finally {
      h.unmount();
    }
  });

  test('an agent driving the pane holds it, login or not', () => {
    const { h, state, held } = setup('0');
    try {
      state.agentActive = true;
      h.rerender();
      expect(held()).toBe(true);
      expect(heldCount()).toBe(1);
      state.agentActive = false;
      h.rerender();
      expect(heldCount()).toBe(0);
    } finally {
      h.unmount();
    }
  });

  test('unmounting a pane held for a login releases the hold', async () => {
    const { h, state } = setup('1');
    state.isVisible = false;
    h.rerender();
    await flush();
    expect(heldCount()).toBe(1);
    h.unmount();
    expect(heldCount()).toBe(0);
  });
});
