/**
 * The line written after an answer tells apart what can cover the chat, fits what the server keeps of it, and is
 * written for an answer from the chat and from the bell alike.
 *
 * No DOM in unit tests: the page is a list of boxes, and the selectors asked of it are the ones the trace uses.
 *
 * @covers CHAT-SCROLL-02
 */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { formatClientTraceLines } from '../../../scripts/lib/client-trace-lines';
import type { OpenQuestion } from '../types';
import { describeChatView, traceViewAfterAnswer } from './answerViewTrace';
import { answerOpenQuestion } from './openQuestionAnswer';
import { __queuedPaneAttachTraceForTests, __setPaneAttachTraceSendForTests, type TraceEvent } from './paneAttachTrace';
import { forgetNativeView, noteNativeViewAsk } from './shell/nativeBrowserViews';

const TOPIC = '1f3c9a52-7d1e-4b60-9f0e-2a5d8c417b36';
type Box = [left: number, top: number, width: number, height: number];
interface Part { testid?: string; attrs?: Record<string, string>; box: Box; inside?: Part }

const rect = ([left, top, width, height]: Box) => ({ left, top, width, height, right: left + width, bottom: top + height });
const real = { document: globalThis.document, window: globalThis.window, getComputedStyle: globalThis.getComputedStyle };

/** An element of the page: enough of one for the trace. */
function element(part: Part): Record<string, unknown> {
  const attrs: Record<string, string> = { ...part.attrs, ...(part.testid ? { 'data-testid': part.testid } : {}) };
  return {
    isConnected: true, tagName: 'DIV', className: '', parentElement: null,
    scrollTop: 11_345, scrollHeight: 12_800, clientHeight: 900,
    style: { getPropertyValue: () => '555px' },
    children: [element1([280, 300, 1160, 45])],
    getBoundingClientRect: () => rect(part.box),
    getAttribute: (name: string) => attrs[name] ?? null,
    closest: (selector: string) => {
      for (let p: Part | undefined = part; p; p = p.inside) if (p.testid && (selector === '[data-testid]' || selector === `[data-testid="${p.testid}"]`)) return element(p);
      return null;
    },
    querySelector: (selector: string) => {
      const found = page.find((p) => selector === `[data-testid="${p.testid}"]`);
      return found ? element(found) : null;
    },
  };
}
const element1 = (box: Box) => ({ getBoundingClientRect: () => rect(box) });

let page: Part[] = [];
let reopen = false;
const PANE: Part = { attrs: { 'data-chat-topic-id': TOPIC }, box: [280, 0, 1160, 900] };
const chat = (): Part[] => [
  PANE,
  { testid: 'chat-message-list', box: [280, 0, 1160, 900] },
  { testid: 'virtuoso-item-list', box: [280, 0, 1160, 345] },
  { testid: 'chat-end-strips', box: [280, 345, 1160, 64] },
  { testid: 'chat-input-area', box: [280, 700, 1160, 200] },
];
const windowAt = (box: Box, mode = 'min'): Part => ({ testid: 'topic-browser-window', attrs: { 'data-mode': mode }, box });

const at = (x: number, y: number) => page.findLast((p) => { const r = rect(p.box); return x >= r.left && x < r.right && y >= r.top && y < r.bottom; });
const sent: TraceEvent[] = [];
/** Every line written, sent already or still waiting to leave. */
const written = () => [...sent, ...__queuedPaneAttachTraceForTests()].map((e) => e.fields ?? {});
let quiet: ReturnType<typeof spyOn>;

beforeEach(() => {
  page = chat();
  reopen = false;
  sent.length = 0;
  Object.assign(globalThis, {
    window: { innerWidth: 1440, innerHeight: 900 },
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: {
      getElementById: () => ({ childElementCount: 1 }),
      elementFromPoint: (x: number, y: number) => { const p = at(x, y); return p ? element(p) : null; },
      querySelector: (selector: string) => (reopen && selector === `[data-chat-topic-id="${TOPIC}"] > [data-browser-reopen]` ? {} : null),
      querySelectorAll: (selector: string) => page
        .filter((p) => selector === `[data-testid="${p.testid}"]` || selector === `[data-chat-topic-id="${p.attrs?.['data-chat-topic-id']}"]`).map(element),
    },
  });
  quiet = spyOn(console, 'info').mockImplementation(() => {});
  jest.useFakeTimers();
  __setPaneAttachTraceSendForTests(async (events) => { sent.push(...events); return true; });
});
afterEach(() => {
  __setPaneAttachTraceSendForTests(null);
  jest.useRealTimers();
  quiet.mockRestore();
  forgetNativeView('b1');
  Object.assign(globalThis, real);
});

const look = () => describeChatView(element(PANE) as unknown as HTMLElement);
/** The line as the server log keeps it. */
const line = (fields: Record<string, unknown>) => formatClientTraceLines(
  { events: [{ at: Date.UTC(2026, 11, 29), event: 'view after answer', fields: { contextId: TOPIC, ms: 1500, ...fields } }] }, 'tab')![0]!;

describe('what covers the chat', () => {
  test('a floating window, a window put away and a native slot left alone write three different lines', () => {
    const slot = (inside?: Part): Part => ({ testid: 'browser-native-placeholder', box: [900, 456, 500, 264], inside });
    const floating = windowAt([900, 420, 500, 300]);
    page = [...chat(), floating, slot(floating)];
    const min = look();
    // A parked window is `display: none`: no box, for it and for its slot.
    const parked = windowAt([0, 0, 0, 0]);
    page = [...chat(), parked, { ...slot(parked), box: [0, 0, 0, 0] }];
    reopen = true;
    const hidden = look();
    page = [...chat(), slot()];
    reopen = false;
    const orphan = look();

    expect([min.cover, hidden.cover, orphan.cover]).toEqual([
      ['min 900,420,500,300'], ['hidden'], ['placeholder without window 900,456,500,264'],
    ]);
    const lines = [min, hidden, orphan].map(line);
    expect(new Set(lines).size).toBe(3);
    for (const l of lines) expect(l).not.toEndWith('...');
  });

  test('a browser beside the chat covers nothing', () => {
    page = [...chat(), windowAt([0, 0, 280, 900]), { testid: 'browser-native-placeholder', box: [0, 0, 280, 900] }];
    expect(look().cover).toEqual([]);
  });

  test('a native view is listed while it is asked over the chat, not parked, hidden or closed', () => {
    const place = (x: number) => noteNativeViewAsk('browser_set_bounds', { id: 'b1', x, y: 456, width: 500, height: 264 });
    place(900);
    expect(look().native).toEqual([[900, 456, 500, 264]]);
    noteNativeViewAsk('browser_set_visible', { id: 'b1', visible: false });
    expect(look().native).toEqual([]);
    noteNativeViewAsk('browser_set_visible', { id: 'b1', visible: true });
    place(-100_000);
    expect(look().native).toEqual([]);
    place(900);
    forgetNativeView('b1');
    expect(look().native).toEqual([]);
  });
});

describe('the line', () => {
  test('says what is drawn at nine points and how tall the bottom is', () => {
    expect(look()).toMatchObject({ grid: '000/111/222', ids: ['virtuoso-item-list', 'chat-message-list', 'chat-input-area'], strips: 64, input: 200, slack: '555px' });
  });

  test('is kept whole by the server with nine different parts under the grid', () => {
    const cells: Part[] = Array.from({ length: 9 }, (_, i) => ({ testid: `${i}-a-part-with-a-very-long-name`, box: [280 + (i % 3) * 387, Math.floor(i / 3) * 300, 387, 300] }));
    page = [...chat(), windowAt([900, 420, 500, 300], 'loaned'), ...cells];
    noteNativeViewAsk('browser_set_bounds', { id: 'b1', x: 900, y: 456, width: 500, height: 264 });
    const fields = look();
    expect(fields.grid).toBe('012/345/678');
    expect(line(fields)).not.toEndWith('...');
  });
});

describe('when it looks', () => {
  test('twice, and the second time only if the person is still in that chat', () => {
    traceViewAfterAnswer(TOPIC);
    jest.advanceTimersByTime(6_000);
    expect(written().map((f) => f.ms)).toEqual([1_500, 6_000]);

    traceViewAfterAnswer(TOPIC);
    jest.advanceTimersByTime(1_500);
    page = [{ ...PANE, box: [0, 0, 0, 0] }];
    jest.advanceTimersByTime(4_500);
    expect(written().map((f) => f.ms)).toEqual([1_500, 6_000, 1_500]);
  });

  test('looks at the chat, not at its open work panel, which carries the same chat id', () => {
    const panel: Part = { testid: 'chat-work-panel', box: [1120, 12, 318, 876] };
    page = [...chat(), panel, { attrs: { 'data-chat-topic-id': TOPIC }, box: [1120, 40, 318, 848], inside: panel }];
    traceViewAfterAnswer(TOPIC);
    jest.advanceTimersByTime(1_500);
    expect(written()[0]!.pane).toEqual([280, 0, 1160, 900]);
  });

  test('a pane that went away after the answer is said', () => {
    traceViewAfterAnswer(TOPIC);
    page = [];
    jest.advanceTimersByTime(6_000);
    expect(written()).toEqual([{ contextId: TOPIC, ms: 1_500, pane: 'gone', root: 1 }]);
  });

  test('an answer from the bell is followed when its chat is on screen, and only then', async () => {
    const question: OpenQuestion = { id: 'q1', topicId: TOPIC, question: 'Which?', options: [], createdAt: '' };
    expect(await answerOpenQuestion(question, 'sk', 'this', async () => true)).toBe(true);
    jest.advanceTimersByTime(1_500);
    expect(written()).toHaveLength(1);
    expect(JSON.stringify(written())).not.toContain('Which');

    page = [];
    await answerOpenQuestion(question, 'sk', 'this', async () => true);
    jest.advanceTimersByTime(6_000);
    expect(written()).toHaveLength(1);
  });
});
