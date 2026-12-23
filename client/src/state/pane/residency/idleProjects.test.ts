/**
 * HIDDEN PROJECT WINDOWS GO AFTER TEN MINUTES WITHOUT BEING LOOKED AT.
 *
 * The count cap keeps three of them mounted for as long as the window is open.
 * Here time alone unmounts all but the most recent, and whatever an unmount
 * would lose keeps its project in place. Real registry, fake clock.
 *
 * @covers LEAK-02
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement, useContext } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PaneKeepAlive } from '../../../components/Layout/PaneKeepAlive';
import { mount } from '../../../test/reactHarness';
import { PaneKeysContext, usePaneHold, usePaneIdleHold } from './holds';
import { HEAVY_IDLE_EVICT_MS, MIN_DWELL_MS, RESIDENCY_BUDGET, type ResidencyCandidate } from './policy';
import {
  __resetResidency, __residencyDebug, EVICT_DELAY_MS, getResidencySnapshot, holdKey, holdKeyWhileIdle, reportSurface,
  type ResidencyClock,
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

const KEYS = ['project:a', 'project:b', 'project:c', 'project:d'];
const PANES: ResidencyCandidate[] = KEYS.map((key) => ({ key, cls: 'heavy' }));
const show = (key: string) => reportSurface('main', PANES, [key]);
const mounted = () => [...getResidencySnapshot()].sort();
const MINUTE = 60_000;
const SETTLE = EVICT_DELAY_MS + 1;

/** Visit a, b, c, d a minute apart: d on screen, c the most recent hidden. */
function visitAll() {
  for (const key of KEYS) { show(key); advance(MINUTE); }
}

beforeEach(() => { now = 1_000_000; timers = []; __resetResidency(clock); });
afterEach(() => __resetResidency());

describe('time alone', () => {
  test('after ten minutes only the visible project and the most recent hidden one are mounted', () => {
    visitAll();
    expect(mounted()).toEqual(KEYS); // the cap of three hidden is not exceeded
    advance(HEAVY_IDLE_EVICT_MS + SETTLE); // nobody touches anything
    expect(mounted()).toEqual(['project:c', 'project:d']);
  });

  test('nothing goes before the ten minutes, and each one goes on its own time', () => {
    visitAll(); // `a` was hidden 3 minutes ago, `b` 2, `c` 1
    advance(7 * MINUTE - 1);
    expect(mounted()).toEqual(KEYS);
    advance(1 + SETTLE);
    expect(mounted()).toEqual(['project:b', 'project:c', 'project:d']);
    advance(MINUTE);
    expect(mounted()).toEqual(['project:c', 'project:d']);
  });

  test('the most recent hidden project stays however long it is idle, and no timer keeps running', () => {
    visitAll();
    advance(20 * HEAVY_IDLE_EVICT_MS);
    expect(mounted()).toEqual(['project:c', 'project:d']);
    expect(timers).toEqual([]);
  });

  test('the ten minutes start when it is hidden, not when it was opened', () => {
    show('project:a');
    advance(60 * MINUTE); // read for an hour without touching a tab
    show('project:b');
    advance(MIN_DWELL_MS + 1);
    show('project:c');
    advance(5 * MINUTE);
    expect(mounted()).toEqual(['project:a', 'project:b', 'project:c']);
  });

  test('going back to a project starts its ten minutes again', () => {
    visitAll();
    advance(5 * MINUTE);
    show('project:a');
    advance(1000);
    show('project:d');
    advance(6 * MINUTE); // `b` and `c` are past ten minutes, `a` is not
    expect(mounted()).toEqual(['project:a', 'project:d']);
  });

  test('a project on screen in another group never goes', () => {
    visitAll();
    reportSurface('split', PANES, ['project:a']);
    advance(2 * HEAVY_IDLE_EVICT_MS);
    expect(mounted()).toEqual(['project:a', 'project:c', 'project:d']);
  });

  test('chats keep their own rule: time does not unmount them', () => {
    const chats: ResidencyCandidate[] = ['x', 'y', 'z'].map((key) => ({ key, cls: 'light' }));
    for (const c of chats) { reportSurface('main', chats, [c.key]); advance(MINUTE); }
    advance(2 * HEAVY_IDLE_EVICT_MS);
    expect(mounted()).toEqual(['x', 'y', 'z']);
  });
});

describe('what keeps a project', () => {
  for (const [name, hold] of [['work an unmount would lose', holdKey], ['a turn, a draft, a terminal', holdKeyWhileIdle]] as const) {
    test(`${name}: it stays past the ten minutes, and goes once that ends`, () => {
      visitAll();
      const release = hold('project:a');
      advance(2 * HEAVY_IDLE_EVICT_MS);
      expect(mounted()).toEqual(['project:a', 'project:c', 'project:d']);
      release();
      advance(SETTLE);
      expect(mounted()).toEqual(['project:c', 'project:d']);
    });
  }

  test('a running turn does not lift the count cap, unsaved work does', () => {
    const many = Array.from({ length: 8 }, (_, i) => `project:${i}`);
    const panes: ResidencyCandidate[] = many.map((key) => ({ key, cls: 'heavy' }));
    for (const key of many) { reportSurface('main', panes, [key]); holdKeyWhileIdle(key); advance(MINUTE); }
    advance(SETTLE);
    expect(getResidencySnapshot().size).toBe(1 + RESIDENCY_BUDGET.heavy);
    __resetResidency(clock);
    for (const key of many) { reportSurface('main', panes, [key]); holdKey(key); advance(MINUTE); }
    advance(SETTLE);
    expect(getResidencySnapshot().size).toBe(many.length);
  });
});

describe('a hold inside a project reaches the project', () => {
  test('the shells publish the whole chain, a shell without a key adds nothing', () => {
    const seen: (readonly string[])[] = [];
    const Probe = () => { seen.push(useContext(PaneKeysContext)); return null; };
    const shell = (paneKey: string | undefined, children: React.ReactNode) =>
      createElement(PaneKeepAlive, { isVisible: false, className: '', paneKey, children });
    renderToStaticMarkup(shell('project:a', shell(undefined, shell('chat-1', createElement(Probe)))));
    expect(seen).toEqual([['project:a', 'chat-1']]);
  });

  for (const [name, useHold] of [['usePaneHold', usePaneHold], ['usePaneIdleHold', usePaneIdleHold]] as const) {
    test(`${name} in a chat of a hidden project keeps the project, until it ends`, () => {
      const state = { active: true };
      const Chat = () => { useHold(state.active); return null; };
      const chain = ['project:a', 'chat-1'];
      visitAll();
      const h = mount(createElement(PaneKeysContext.Provider, { value: chain }, createElement(Chat)));
      try {
        advance(2 * HEAVY_IDLE_EVICT_MS);
        expect(mounted()).toEqual(['project:a', 'project:c', 'project:d']);
        state.active = false;
        h.rerender();
        advance(SETTLE);
        expect(mounted()).toEqual(['project:c', 'project:d']);
      } finally {
        h.unmount();
      }
      expect(__residencyDebug().holds).toEqual({});
    });
  }
});
