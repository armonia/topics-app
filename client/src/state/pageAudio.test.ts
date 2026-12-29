/**
 * Whose page may be heard, and until when.
 *
 * @covers MEDIA-07
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { dispatchFrame } from '../lib/wsFrameBus';
import {
  __resetPageAudio, isAgentPage, isPageBornMuted, isPageMuted, noteAgentPage, notePageBorn, notePersonPage, togglePageAudio,
} from './pageAudio';

const stored = new Map<string, string>();
const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
beforeAll(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); } },
  });
});
afterAll(() => {
  if (real) Object.defineProperty(globalThis, 'localStorage', real);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

beforeEach(() => { stored.clear(); __resetPageAudio(); });

describe('the sound of a page', () => {
  test('an agent opens a page: muted before anything draws it, and after a reload of the app', () => {
    dispatchFrame({ type: 'browser:navigate', topicId: 't', contextId: 'a', url: 'https://one.test/' });
    dispatchFrame({ type: 'browser:open-task-tab', taskId: 'k', contextId: 'b', url: 'https://one.test/' });
    __resetPageAudio();
    expect([isPageBornMuted('a'), isPageMuted('a'), isPageMuted('b')]).toEqual([true, true, true]);
  });

  test("the person's page plays, and stays muted once they mute it", () => {
    expect([isPageBornMuted('p'), isPageMuted('p')]).toEqual([false, false]);
    togglePageAudio('p');
    notePageBorn('p');
    expect([isPageBornMuted('p'), isPageMuted('p')]).toEqual([true, true]);
  });

  test('the choice is of that tab, and survives the agent on the same site', () => {
    noteAgentPage('a', 'https://one.test/v1');
    noteAgentPage('b', 'https://one.test/v1');
    togglePageAudio('a');
    noteAgentPage('a', 'https://one.test/v2');
    expect([isPageMuted('a'), isPageMuted('b')]).toEqual([false, true]);
  });

  test('another site, or the page made again: muted again', () => {
    noteAgentPage('a', 'https://one.test/');
    togglePageAudio('a');
    noteAgentPage('a', 'https://two.test/');
    expect(isPageMuted('a')).toBe(true);
    togglePageAudio('a');
    expect(isPageBornMuted('a')).toBe(true);
    notePageBorn('a');
    expect(isPageMuted('a')).toBe(true);
  });

  test('the person opens a page where an agent had one', () => {
    noteAgentPage('a', 'https://one.test/');
    notePersonPage('a');
    expect([isAgentPage('a'), isPageMuted('a')]).toEqual([false, false]);
  });
});
