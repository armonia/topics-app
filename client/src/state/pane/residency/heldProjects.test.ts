/**
 * THE CAP NEVER UNMOUNTS A PROJECT THAT HOLDS UNSAVED WORK.
 *
 * The work lives in a pane INSIDE the project window, and unmounting the window
 * takes that pane with it: a hold that stops at the inner pane holds nothing.
 * Real registry, real shells, fake clock.
 *
 * @covers LEAK-02
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement, useContext } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PaneKeepAlive } from '../../../components/Layout/PaneKeepAlive';
import { mount } from '../../../test/reactHarness';
import { PaneKeysContext, usePaneHold } from './holds';
import { MIN_DWELL_MS, RESIDENCY_BUDGET, type ResidencyCandidate } from './policy';
import {
  __resetResidency, __residencyDebug, EVICT_DELAY_MS, getResidencySnapshot, reportSurface, type ResidencyClock,
} from './registry';

let now = 0;
let timers: { at: number; fn: () => void }[] = [];
const clock: ResidencyClock = {
  now: () => now,
  setTimeout: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
  clearTimeout: (h) => { timers = timers.filter((t) => t !== h); },
};
function advance(ms: number) {
  const end = now + ms;
  for (;;) {
    const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    timers = timers.filter((t) => t !== due);
    now = due.at;
    due.fn();
  }
  now = end;
}

/** One on screen, the hidden ones the cap allows, and two too many. */
const KEYS = Array.from({ length: RESIDENCY_BUDGET.heavy + 3 }, (_, i) => `project:${i}`);
const PANES: ResidencyCandidate[] = KEYS.map((key) => ({ key, cls: 'heavy' }));
const mounted = () => [...getResidencySnapshot()].sort();
const STEP = MIN_DWELL_MS + EVICT_DELAY_MS + 1;

function visitAll() {
  for (const key of KEYS) { reportSurface('main', PANES, [key]); advance(STEP); }
}

beforeEach(() => { now = 1_000_000; timers = []; __resetResidency(clock); });
afterEach(() => __resetResidency());

describe('a hold inside a project reaches the project', () => {
  test('the shells publish the whole chain, a shell without a key adds nothing', () => {
    const seen: (readonly string[])[] = [];
    const Probe = () => { seen.push(useContext(PaneKeysContext)); return null; };
    const shell = (paneKey: string | undefined, children: React.ReactNode) =>
      createElement(PaneKeepAlive, { isVisible: false, className: '', paneKey, children });
    renderToStaticMarkup(shell('project:0', shell(undefined, shell('chat-1', createElement(Probe)))));
    expect(seen).toEqual([['project:0', 'chat-1']]);
  });

  test('with nothing to lose the cap unmounts the oldest two', () => {
    visitAll();
    expect(mounted()).toEqual(KEYS.slice(2));
  });

  test('unsaved work in a pane of the first project keeps it, the second goes, and it goes too once saved', () => {
    const state = { unsaved: true };
    const Editor = () => { usePaneHold(state.unsaved); return null; };
    const chain = ['project:0', 'file:notes'];
    const h = mount(createElement(PaneKeysContext.Provider, { value: chain }, createElement(Editor)));
    try {
      visitAll();
      expect(mounted()).toEqual(['project:0', ...KEYS.slice(2)]);
      state.unsaved = false;
      h.rerender();
      advance(STEP);
      expect(mounted()).toEqual(KEYS.slice(2));
    } finally {
      h.unmount();
    }
    expect(__residencyDebug().holds).toEqual({});
  });
});
