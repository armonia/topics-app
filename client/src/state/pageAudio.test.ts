/**
 * Whose page may be heard, and until when.
 *
 * @covers MEDIA-07
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { dispatchFrame } from '../lib/wsFrameBus';
import {
  __resetPageAudio, asAgent, isAgentPage, isPageBornMuted, isPageMuted, noteAgentActing, noteAgentPage, noteAgentReportLost, noteMirrorShows,
  notePageBorn, notePagePlace, notePersonPage, togglePageAudio,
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

  test("a terminal's agent, and a page filed under another chat: muted like the others", () => {
    dispatchFrame({ type: 'browser:open-near-pane', paneId: 'terminal:9', contextId: 'term-9', url: 'https://one.test/' });
    dispatchFrame({ type: 'browser:file-sheet', contextId: 'child', url: 'https://one.test/', hostTopicId: 't' });
    expect([isPageBornMuted('term-9'), isPageBornMuted('child')]).toEqual([true, true]);
  });

  test('a page the window was never told about, known by its name alone', () => {
    // A card's tab saved while the app was closed, its copy in the project, a terminal's page.
    const agents = ['task-1a2b3c4d-a9f8e7d6c', 'task-1a2b3c4d-nreport-2', 'task-1a2b3c4d-nreport-2_ws', 'term-9'];
    expect(agents.map(isPageBornMuted)).toEqual(agents.map(() => true));
    // The person's own tab in the card, and the page a card with no tab opens.
    const persons = ['task-1a2b3c4d-2', 'task-1a2b3c4d-2_ws', 'task-1a2b3c4d-a111-4bcd-8000-112233445566'];
    expect(persons.map(isPageBornMuted)).toEqual(persons.map(() => false));
    togglePageAudio('term-9');
    expect(isPageMuted('term-9')).toBe(false);
  });

  test('an agent that clicks its way to another site: muted again', async () => {
    noteAgentPage('a', 'https://one.test/');
    togglePageAudio('a');
    await asAgent('a', 'browser_act', { ref: 'e1' }, async () => {});
    notePagePlace('a', 'https://one.test/next');
    expect(isPageMuted('a')).toBe(false);
    notePagePlace('a', 'https://two.test/');
    expect(isPageMuted('a')).toBe(true);
  });

  test('however long the command takes, and never for one that only looks', async () => {
    noteAgentPage('a', 'https://one.test/');
    togglePageAudio('a');
    await asAgent('a', 'browser_screenshot', {}, async () => {});
    notePagePlace('a', 'https://two.test/');
    expect(isPageMuted('a')).toBe(false);
    await asAgent('a', 'browser_eval', {}, async () => { notePagePlace('a', 'https://three.test/', Date.now() + 60_000); });
    expect(isPageMuted('a')).toBe(true);
  });

  test('the person who walks to another site keeps the sound on', async () => {
    noteAgentPage('a', 'https://one.test/');
    await asAgent('a', 'browser_act', { ref: 'e1' }, async () => {});
    togglePageAudio('a');
    notePagePlace('a', 'https://two.test/', Date.now() + 60_000);
    expect(isPageMuted('a')).toBe(false);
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

  test("the person asks for a page where an agent had one: the agent's stays muted until theirs is there", () => {
    noteAgentPage('a', 'https://one.test/');
    noteMirrorShows('a', 'https://one.test/');
    notePersonPage('a', 'https://two.test');
    noteMirrorShows('a', 'https://one.test/');
    expect([isAgentPage('a'), isPageMuted('a')]).toEqual([true, true]);
    noteMirrorShows('a', 'https://two.test/');
    expect([isAgentPage('a'), isPageMuted('a')]).toEqual([false, false]);
  });

  test('theirs has arrived also when the address answers from elsewhere', () => {
    noteAgentPage('a', 'https://one.test/');
    notePersonPage('a', 'https://two.test');
    noteMirrorShows('a', 'https://www.two.test/home');
    expect(isAgentPage('a')).toBe(false);
  });

  test("an agent that acts before theirs arrives keeps the page its own", async () => {
    noteAgentPage('a', 'https://one.test/');
    notePersonPage('a', 'https://two.test');
    await asAgent('a', 'browser_act', { ref: 'e1' }, async () => {});
    noteMirrorShows('a', 'https://two.test/');
    expect([isAgentPage('a'), isPageMuted('a')]).toEqual([true, true]);
  });

  test('a page of the server: muted again when the server says the agent moved it', () => {
    noteAgentPage('a', 'https://one.test/');
    togglePageAudio('a');
    noteAgentActing('a', true);
    noteAgentActing('a', false);
    notePagePlace('a', 'https://two.test/');
    expect(isPageMuted('a')).toBe(true);
  });

  test('a page of the server: the agent that acts takes back the page the person was waiting for', () => {
    noteAgentPage('a', 'https://one.test/');
    notePersonPage('a', 'https://two.test');
    noteAgentActing('a', true);
    noteMirrorShows('a', 'https://three.test/');
    expect([isAgentPage('a'), isPageMuted('a')]).toEqual([true, true]);
  });

  test('the socket dies while the agent acts: later moves are the person\'s, and keep the sound on', () => {
    noteAgentPage('a', 'https://one.test/');
    noteAgentActing('a', true);
    togglePageAudio('a');
    noteAgentReportLost('a');
    notePagePlace('a', 'https://two.test/', Date.now() + 60_000);
    expect(isPageMuted('a')).toBe(false);
  });

  test('the socket dies with no agent acting: the person\'s next move is still theirs', () => {
    noteAgentPage('a', 'https://one.test/');
    togglePageAudio('a');
    noteAgentReportLost('a');
    notePagePlace('a', 'https://two.test/');
    expect(isPageMuted('a')).toBe(false);
  });
});
