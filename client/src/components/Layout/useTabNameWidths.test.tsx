/**
 * A title that changes by itself moves no tab. The real hook and the real density
 * rule, over a strip that answers only what they read from it.
 * @covers LAYOUT-TABS-01
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mount, type Harness } from '../../test/reactHarness';
import { endInlineRename, startInlineRename, useInlineRename } from '../../state/inlineRename';
import { tabDensity } from './tabDensity';
import { holdsTitleWidth, useTabNameWidths } from './useTabNameWidths';

const CHROME = 40;
const WIDE = 2_000;
const TIGHT = 700;

/** Pane id to the width and the text of its label. */
let tabs: Map<string, { px: number; text: string }>;
let held: boolean;
/** The tab with an address beside its name: the label is only as wide as its words. */
let addressed: string | null = null;
/** What a tab draws around its label, at each read. */
let chromeAt: () => number;
let harness: Harness | null = null;
/** What the last render of the hook gave back. */
const bar = () => harness!.last().hosts[0]!.props.value as ReturnType<typeof useTabNameWidths>;
const widthOf = (id: string) => bar().widthOf(id, 150);
const realDocument = globalThis.document;

const strip = {
  querySelectorAll: () => [...tabs].map(([paneId, { px, text }]) => {
    const beside = paneId === addressed;
    const label = { clientWidth: beside ? 30 : 100, px, textContent: text, closest: () => (beside ? { clientWidth: 100 } : null) };
    return {
      dataset: { paneId, tabDensity: 'full' },
      offsetWidth: 100 + chromeAt(),
      querySelector: (selector: string) => (selector.includes('pane-tab-label') ? label : null),
    };
  }),
};

function Bar() {
  const result = useTabNameWidths({ current: strip as unknown as HTMLElement }, true, [...tabs.keys()].join(), () => held);
  return <input value={result as never} readOnly />;
}

/** The width of every tab in a strip this wide. */
const widths = (availablePx: number) =>
  tabDensity(availablePx, 0, 28, [...tabs.keys()].map((id, i) => ({ naturalPx: widthOf(id), active: i === 0 })), true).widths;

const changeTitle = (id: string, px: number, text = `${id} ${px}`) => {
  tabs.set(id, { px, text });
  harness!.rerender();
};

beforeEach(() => {
  held = true;
  addressed = null;
  chromeAt = () => CHROME;
  tabs = new Map([['a', 130], ['b', 260], ['c', 250], ['d', 100]].map(([id, px]) => [id as string, { px: px as number, text: id as string }]));
  (globalThis as { document: unknown }).document = {
    createRange: () => {
      let px = 0;
      return { selectNodeContents: (label: { px: number }) => { px = label.px; }, getBoundingClientRect: () => ({ width: px }) };
    },
  };
});

afterEach(() => {
  harness?.unmount();
  harness = null;
  (globalThis as { document: unknown }).document = realDocument;
});

for (const [name, px] of [['wide', WIDE], ['squeezed', TIGHT]] as const) {
  test(`a title that grows from 130 to 300 px moves nothing in a ${name} strip, until a tab is closed`, () => {
    harness = mount(<Bar />);
    const before = widths(px);
    changeTitle('a', 300);
    expect(widths(px)).toEqual(before);
    changeTitle('a', 20);
    expect(widths(px)).toEqual(before);

    changeTitle('a', 300);
    tabs.delete('d');
    harness.rerender();
    expect(widthOf('a')).toBe(320);
    expect(widths(px)).not.toEqual(before.slice(0, 3));
  });
}

test('an address beside the name asks for no room, so a change of tab moves nothing', () => {
  harness = mount(<Bar />);
  const before = widths(WIDE);
  addressed = 'a';
  harness.rerender();
  expect(widths(WIDE)).toEqual(before);
});

test('a new order and a new width of the strip read the titles again', () => {
  harness = mount(<Bar />);
  changeTitle('a', 200);
  expect(widthOf('a')).toBe(171);
  tabs = new Map([...tabs].reverse());
  harness.rerender();
  expect(widthOf('a')).toBe(241);

  changeTitle('a', 130);
  expect(widthOf('a')).toBe(241);
  bar().remeasure();
  expect(widthOf('a')).toBe(171);
});

test('a name the person gives is read at once, for that tab alone', () => {
  harness = mount(<Bar />);
  const Field = () => <input onChange={useInlineRename('tab:a') as never} />;
  startInlineRename('tab:a', () => {});
  const field = mount(<Field />);
  (field.last().hosts[0]!.props.onChange as (name: string) => void)('Rinominata');
  endInlineRename('tab:a');
  field.unmount();
  changeTitle('b', 90);
  changeTitle('a', 200, 'Rinominata');
  expect(widthOf('a')).toBe(241);
  expect(widthOf('b')).toBe(301);
});

test('two names given close together both reach their tab, once', () => {
  harness = mount(<Bar />);
  for (const [id, name] of [['tab:a', 'Dashboard'], ['tab:d', 'Listino']] as const) {
    const Field = () => <input onChange={useInlineRename(id) as never} />;
    startInlineRename(id, () => {});
    const field = mount(<Field />);
    (field.last().hosts[0]!.props.onChange as (name: string) => void)(name);
    endInlineRename(id);
    field.unmount();
  }
  // The server answers later, one after the other.
  changeTitle('a', 200, 'Dashboard');
  changeTitle('d', 180, 'Listino');
  expect([widthOf('a'), widthOf('d')]).toEqual([241, 221]);
  // The same words on another tab are not the person's any more.
  changeTitle('b', 90, 'Dashboard');
  expect(widthOf('b')).toBe(301);
});

test('a tab that is not held takes the width of every name it gets', () => {
  held = false;
  harness = mount(<Bar />);
  changeTitle('a', 200);
  expect(widthOf('a')).toBe(241);
  changeTitle('a', 130);
  expect(widthOf('a')).toBe(171);
});

test('a terminal is held from the first real name on', () => {
  held = false;
  harness = mount(<Bar />);
  held = true;
  changeTitle('a', 200);
  expect(widthOf('a')).toBe(241);
  changeTitle('a', 130);
  expect(widthOf('a')).toBe(241);
});

test('a tab already wearing the name just typed does not take it from the renamed one', () => {
  tabs.set('b', { px: 90, text: 'Build' });
  harness = mount(<Bar />);
  const Field = () => <input onChange={useInlineRename('tab:a') as never} />;
  startInlineRename('tab:a', () => {});
  const field = mount(<Field />);
  (field.last().hosts[0]!.props.onChange as (name: string) => void)('Build');
  endInlineRename('tab:a');
  field.unmount();
  // The strip draws again before the server answers.
  harness.rerender();
  changeTitle('a', 200, 'Build');
  expect(widthOf('a')).toBe(241);
});

test('a chat takes the room of every name it gets, a page and a terminal keep theirs', () => {
  const sessions = [{ id: 's1', name: 'zsh' }];
  const holds = (type: string, title: string, terminalSessionId?: string) => holdsTitleWidth({ id: `${type}:1`, type, title, terminalSessionId }, sessions);
  expect(holds('chat', 'New Chat')).toBe(false);
  expect(holds('chat', 'Listino stampa')).toBe(false);
  expect(holds('browser', 'Listino stampa')).toBe(true);
  expect(holds('terminal', 'zsh', 's1')).toBe(true);
  // Its session has not loaded: the title is a stand-in.
  expect(holds('terminal', 'Terminal', 's1')).toBe(false);
  expect(holds('terminal', 'zsh', 's2')).toBe(false);
});

test('two readings that alternate settle on the wider one instead of drawing forever', () => {
  let reads = 0;
  tabs = new Map([['a', { px: 130, text: 'a' }]]);
  chromeAt = () => (reads++ % 2 === 0 ? 60 : 40);
  // The bench throws after fifty draws in a row.
  harness = mount(<Bar />);
  const settled = widthOf('a');
  expect(settled).toBe(191);
  const drawn = harness.passes().length;
  for (let i = 0; i < 6; i += 1) harness.rerender();
  expect(widthOf('a')).toBe(settled);
  expect(harness.passes().length - drawn).toBeLessThanOrEqual(7);
  // New words are measured afresh.
  chromeAt = () => 40;
  held = false;
  changeTitle('a', 100);
  bar().remeasure();
  expect(widthOf('a')).toBe(141);
});
