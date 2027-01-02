/**
 * The shape of the tab sheet, without a DOM: the icon row, what sits on the first
 * level, in which order, and what a level with one row or none becomes.
 *
 * @covers TABSHEET-02 @covers TABSHEET-03 @covers SPLIT-05
 */
import { describe, expect, test } from 'bun:test';
import {
  buildTabSheetEntries, shapeLevels, type SheetEntry, type TabSheetModel,
} from './tabSheetEntries';

const t = (key: string, vars?: Record<string, string>) => (vars?.n ? `${key}:${vars.n}` : key);
const noop = () => {};

/** A browser tab of a top-level bar with everything on offer. */
function fullBrowser(over: Partial<TabSheetModel> = {}): TabSheetModel {
  return {
    kind: 'browser', focused: true, t, hints: { find: 'F', close: 'W' },
    contextual: { returnToChat: noop, openInProject: noop, backToSpawner: noop },
    find: noop,
    browser: { back: noop, forward: noop, reload: noop, copyAddress: noop, share: noop, openExternal: noop, page: true },
    tools: { console: true, downloads: true, devTools: noop, engine: true, render: true, forgetSite: noop },
    devices: { share: true, layout: true, tail: 'shared' },
    tab: { rename: noop, pins: [{ scope: 'single', pinned: false, toggle: noop }], copyLink: noop, copyLinkIsTabOfPage: true, keepSeparate: noop },
    layout: {
      zoom: { zoomed: false, toggle: noop }, splitRight: noop, splitDown: noop, resetLayout: noop,
      moveToGroup: { groups: [{ id: 'a', name: 'Main', current: true }, { id: 'b', name: 'Two', current: false }], move: noop, newGroup: noop },
      detach: noop, popOutGroup: noop,
    },
    close: noop, closeOthers: noop,
    ...over,
  };
}

const ids = (entries: SheetEntry[]) => entries.filter((e) => e.kind !== 'divider').map((e) => e.id);

/** Every id reachable at any depth, the icons of the strips included. */
function reachable(entries: SheetEntry[]): string[] {
  return entries.flatMap((e) => {
    if (e.kind === 'level') return [e.id, ...reachable(e.children)];
    if (e.kind === 'strip') return [...e.start, ...e.end].map((g) => g.id);
    return e.kind === 'divider' ? [] : [e.id];
  });
}

const stripOf = (entries: SheetEntry[]) => {
  const strip = entries.find((e) => e.kind === 'strip' && e.id === 'gestures');
  return strip?.kind === 'strip' ? [strip.start.map((g) => g.id), strip.end.map((g) => g.id)] : [[], []];
};

describe('one shape for every kind of tab (TABSHEET-02)', () => {
  test('a browser tab: icons, zoom and device, then the rows, «This tab» and Close', () => {
    const entries = buildTabSheetEntries(fullBrowser({ contextual: {} }));
    expect(ids(entries)).toEqual(['gestures', 'page', 'find', 'console', 'downloads', 'devices', 'tools', 'this-tab', 'close']);
    expect(stripOf(entries)).toEqual([['back', 'forward', 'reload'], ['copy-address', 'share-address', 'open-external']]);
  });

  test('the history arrows with nowhere to go stay, unlit; what a shell cannot do is not drawn', () => {
    const entries = buildTabSheetEntries(fullBrowser({ browser: { reload: noop, copyAddress: noop, page: false } }));
    expect(stripOf(entries)).toEqual([['back', 'forward', 'reload'], ['copy-address']]);
    const strip = entries[0];
    expect(strip.kind === 'strip' && strip.start.map((g) => !!g.disabled)).toEqual([true, true, false]);
    expect(ids(entries)).not.toContain('page');
  });

  test('a chat: stop, rename, pin and the link are icons, and are not rows as well', () => {
    const chat = (stop?: () => void): TabSheetModel => ({
      kind: 'chat', focused: false, t, stopTurn: stop, find: noop, chatSettings: noop,
      tab: { rename: noop, pins: [{ scope: 'single', pinned: true, toggle: noop }], copyLink: noop, copyLinkIsTabOfPage: false },
      close: noop, closeOthers: noop, deleteChat: noop,
    });
    const working = buildTabSheetEntries(chat(noop));
    expect(stripOf(working)).toEqual([['stop-turn', 'rename', 'pin-single'], ['copy-link']]);
    expect(stripOf(buildTabSheetEntries(chat()))).toEqual([['rename', 'pin-single'], ['copy-link']]);
    expect(ids(working)).toEqual(['gestures', 'find', 'chat-settings', 'this-tab', 'close']);
    const thisTab = working.find((e) => e.id === 'this-tab');
    expect(thisTab?.kind === 'level' && ids(thisTab.children)).toEqual(['close-others', 'delete-chat']);
  });

  test('a kind hands in its own icons and rows', () => {
    const entries = buildTabSheetEntries({
      kind: 'file', focused: false, t, find: noop,
      kindStart: [{ id: 'save', label: 'save', icon: () => null, onSelect: noop }],
      kindEnd: [{ id: 'copy-path', label: 'path', icon: () => null, onSelect: noop }],
      kindRows: [{ kind: 'action', id: 'trash', label: 'trash', onSelect: noop }],
      close: noop,
    });
    expect(ids(entries)).toEqual(['gestures', 'find', 'trash', 'close']);
    expect(stripOf(entries)).toEqual([['save'], ['copy-path']]);
  });
});

describe('the rule of the levels', () => {
  test('a level with one row does not exist: the row takes its place', () => {
    const entries = buildTabSheetEntries(fullBrowser({
      tab: { pins: [], copyLink: noop, copyLinkIsTabOfPage: true }, layout: undefined, closeOthers: undefined,
    }));
    expect(ids(entries)).toContain('copy-link');
    expect(ids(entries)).not.toContain('this-tab');
  });

  test('except a row that destroys: forgetting a site is never on the first level', () => {
    const entries = buildTabSheetEntries(fullBrowser({
      tools: { console: false, downloads: false, engine: false, render: false, forgetSite: noop },
    }));
    expect(ids(entries)).toContain('tools');
    expect(ids(entries)).not.toContain('forget-site');
  });

  test('a level with no rows is not drawn', () => {
    const entries = buildTabSheetEntries(fullBrowser({
      tab: { pins: [], copyLinkIsTabOfPage: true }, layout: undefined, closeOthers: undefined,
    }));
    expect(ids(entries)).not.toContain('this-tab');
  });

  test('at every depth, and no divider opens, closes or doubles a list', () => {
    const shaped = shapeLevels([
      { kind: 'divider', id: 'd0' },
      { kind: 'level', id: 'tools', label: 'L', children: [
        { kind: 'level', id: 'move-to-group', label: 'G', children: [{ kind: 'action', id: 'only', label: 'only', onSelect: noop }] },
        { kind: 'divider', id: 'd1' },
        { kind: 'divider', id: 'd2' },
        { kind: 'action', id: 'second', label: 'second', onSelect: noop },
      ] },
      { kind: 'divider', id: 'd3' },
    ]);
    expect(shaped).toHaveLength(1);
    const layout = shaped[0];
    expect(layout.kind).toBe('level');
    expect(layout.kind === 'level' && layout.children.map((c) => c.id)).toEqual(['only', 'd1', 'second']);
  });
});

describe('every command has one place (TABSHEET-03)', () => {
  test('a browser tab reaches every command, each once', () => {
    const all = reachable(buildTabSheetEntries(fullBrowser()));
    for (const id of [
      'back', 'forward', 'reload', 'copy-address', 'share-address', 'open-external', 'page', 'find', 'console', 'downloads',
      'share', 'mirror-layout', 'engine', 'render', 'devtools', 'forget-site', 'rename', 'pin-single', 'copy-link',
      'keep-separate', 'split-right', 'split-down', 'reset-layout', 'zoom-pane', 'zoom-cell', 'move-to-group', 'detach',
      'pop-out-group', 'close-others', 'close',
    ]) expect(all).toContain(id);
    expect(new Set(all).size).toBe(all.length);
  });

  test('the first level stays short: at most eleven rows', () => {
    const rows = buildTabSheetEntries(fullBrowser({ contextual: { takeControl: noop } })).filter((e) => e.kind !== 'divider');
    expect(rows.length).toBeLessThanOrEqual(11);
  });

  test('no close with a countdown, and no Close on a tab that cannot close', () => {
    const open = reachable(buildTabSheetEntries(fullBrowser()));
    expect(open.filter((id) => id.startsWith('close'))).toEqual(['close-others', 'close']);
    const structural = reachable(buildTabSheetEntries(fullBrowser({ close: undefined })));
    expect(structural).not.toContain('close');
  });

  test('inside a project the two pins are named apart, as rows', () => {
    const entries = buildTabSheetEntries({
      kind: 'utility', focused: false, t,
      tab: {
        pins: [{ scope: 'project', pinned: false, toggle: noop }, { scope: 'tab', pinned: true, toggle: noop }],
        copyLinkIsTabOfPage: false,
      },
    });
    const tab = entries.find((e) => e.id === 'this-tab');
    expect(tab?.kind === 'level' && tab.children.map((c) => c.kind === 'action' ? c.label : c.id))
      .toEqual(['tab.menu.pinProject', 'tab.menu.unpinTab']);
  });
});

describe('the sides of a split are one strip (SPLIT-05)', () => {
  test('left, right, up, down as four icons, then even out, then reset', () => {
    const entries = buildTabSheetEntries(fullBrowser({
      layout: { splitRight: noop, splitLeft: noop, splitDown: noop, splitUp: noop, equalize: noop, resetLayout: noop },
    }));
    const order = ['split-left', 'split-right', 'split-up', 'split-down', 'equalize', 'reset-layout'];
    expect(reachable(entries).filter((id) => order.includes(id))).toEqual(order);
  });

  test('a surface that cannot split offers no side and no even out', () => {
    const all = reachable(buildTabSheetEntries(fullBrowser({ layout: { detach: noop } })));
    expect(all.filter((id) => id.startsWith('split') || id === 'equalize')).toEqual([]);
  });
});
