/**
 * The file tree is revalidated, and only while somebody is looking at it.
 *
 * `GET /api/files` is a ~1 MB listing, re-read up to six times a minute on the
 * watcher's pushes, almost always to learn that nothing changed. A 304 must
 * leave the store exactly as it was (no parse, no new snapshot, no render), and
 * a hidden window or a project tab in the background must not ask at all: the
 * debt is remembered and paid with one read on the way back.
 *
 * @covers FILE-WATCH-01
 * @covers FILE-01
 */
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { createElement, useEffect } from 'react';
import { mount } from '../test/reactHarness';
import { dispatchLifecycle } from '../lib/wsFrameBus';
import { PaneAliveContext } from '../state/paneLiveness';
import type { FileNode, WSMessage } from '../types';
import { applyWSMessage, getStore, useProjectFiles, WATCH_RELOAD_GAP_MS } from './useProjectFiles';

let hidden = false;
let listeners: Array<() => void> = [];
const fakeDocument = {
  get hidden() { return hidden; },
  addEventListener: (type: string, fn: () => void) => { if (type === 'visibilitychange') listeners.push(fn); },
  removeEventListener: (_type: string, fn: () => void) => { listeners = listeners.filter((l) => l !== fn); },
};
const scope = globalThis as { document?: unknown };
const realDocument = scope.document;
const realFetch = globalThis.fetch;

let sent: Array<{ tag: string | null; cache: string | undefined }> = [];
let parses = 0;
let tag = '"v1"';
let listing: FileNode[] = [];
let count = 0;
let path = '';
let mounted: { unmount: () => void } | null = null;

function setHidden(next: boolean): void {
  hidden = next;
  for (const fn of [...listeners]) fn();
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const push = () => applyWSMessage({ type: 'files:changed', projectPath: path } as WSMessage);

beforeEach(() => {
  jest.useFakeTimers();
  hidden = false;
  listeners = [];
  sent = [];
  parses = 0;
  tag = '"v1"';
  path = `/tmp/revalidated-${++count}`;
  listing = [{ name: 'src', type: 'dir', path: `${path}/src` } as FileNode];
  scope.document = fakeDocument;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const asked = new Headers(init?.headers).get('If-None-Match');
    sent.push({ tag: asked, cache: init?.cache });
    const response = asked === tag
      ? new Response(null, { status: 304 })
      : new Response(JSON.stringify(listing), { headers: { ETag: tag } });
    const json = response.json.bind(response);
    response.json = () => { parses++; return json(); };
    return response;
  }) as typeof fetch;
});

afterEach(() => {
  mounted?.unmount();
  mounted = null;
  jest.useRealTimers();
  globalThis.fetch = realFetch;
  if (realDocument === undefined) delete scope.document;
  else scope.document = realDocument;
});

/** A socket channel, as the real panel has: it puts the safety-net poll at 120 s. */
const channel = () => () => {};

async function open() {
  const box = { alive: true, renders: 0, api: null as ReturnType<typeof useProjectFiles> | null };
  const Panel = () => {
    const api = useProjectFiles({ projectPath: path, onMessage: channel });
    useEffect(() => { box.renders++; box.api = api; });
    return null;
  };
  const Root = () => createElement(PaneAliveContext.Provider, { value: box.alive }, createElement(Panel));
  const h = mount(createElement(Root));
  mounted = h;
  await settle();
  return { box, rerender: () => h.rerender() };
}

test('a 304 leaves the snapshot untouched and parses nothing', async () => {
  const { box } = await open();
  expect(sent).toEqual([{ tag: null, cache: 'no-store' }]);
  expect(parses).toBe(1);
  const before = getStore(path).snapshot;
  const renders = box.renders;

  push();
  await settle();
  expect(sent[1]).toEqual({ tag: '"v1"', cache: 'no-store' });
  expect(getStore(path).snapshot).toBe(before);
  expect(parses).toBe(1);
  expect(box.renders).toBe(renders);
});

test('a changed tree replaces the listing and its ETag', async () => {
  await open();
  tag = '"v2"';
  listing = [...listing, { name: 'new.ts', type: 'file', path: `${path}/new.ts` } as FileNode];
  push();
  await settle();
  expect(getStore(path).snapshot.tree).toHaveLength(2);
  jest.advanceTimersByTime(WATCH_RELOAD_GAP_MS);
  push();
  await settle();
  expect(sent[2]!.tag).toBe('"v2"');
});

test('after a lazily opened folder the next read is a full one', async () => {
  const { box } = await open();
  box.api!.graft(`${path}/src`, []);
  void box.api!.reload();
  await settle();
  expect(sent[1]!.tag).toBeNull();
});

test('a hidden window reads nothing, and exactly once when it comes back', async () => {
  await open();
  setHidden(true);
  for (let i = 0; i < 5; i++) { push(); jest.advanceTimersByTime(WATCH_RELOAD_GAP_MS); }
  await settle();
  expect(sent).toHaveLength(1);

  setHidden(false);
  await settle();
  jest.advanceTimersByTime(WATCH_RELOAD_GAP_MS);
  await settle();
  expect(sent).toHaveLength(2);
});

test('hiding with a trailing read pending drops it; the return pays one', async () => {
  await open();
  push();
  await settle();
  push();
  setHidden(true);
  jest.advanceTimersByTime(WATCH_RELOAD_GAP_MS);
  await settle();
  expect(sent).toHaveLength(2);
  setHidden(false);
  await settle();
  expect(sent).toHaveLength(3);
});

test('coming back with nothing changed reads nothing', async () => {
  await open();
  setHidden(true);
  setHidden(false);
  await settle();
  expect(sent).toHaveLength(1);
});

test('a project tab in the background reads nothing, and once when shown again', async () => {
  const { box, rerender } = await open();
  box.alive = false;
  rerender();
  push();
  push();
  await settle();
  expect(sent).toHaveLength(1);
  box.alive = true;
  rerender();
  await settle();
  expect(sent).toHaveLength(2);
});

/** A file appears on disk and no push announces it. */
function changeSilently(): void {
  tag = '"v2"';
  listing = [...listing, { name: 'new.ts', type: 'file', path: `${path}/new.ts` } as FileNode];
}

function dropSocket(): void {
  dispatchLifecycle('close');
  dispatchLifecycle('open');
}

for (const kind of ['hidden window', 'background tab'] as const) {
  const leave = (p: Awaited<ReturnType<typeof open>>, away: boolean) => {
    if (kind === 'hidden window') { setHidden(away); return; }
    p.box.alive = !away;
    p.rerender();
  };

  // The watcher can die without the socket noticing (eviction, cap reached).
  test(`${kind}: a change no push announced is there at the return, with one read`, async () => {
    const panel = await open();
    leave(panel, true);
    changeSilently();
    jest.advanceTimersByTime(10 * 60_000);
    await settle();
    expect(sent, 'nobody is looking').toHaveLength(1);

    leave(panel, false);
    await settle();
    expect(getStore(path).snapshot.tree).toHaveLength(2);
    jest.advanceTimersByTime(WATCH_RELOAD_GAP_MS);
    await settle();
    expect(sent).toHaveLength(2);
  });

  // Shorter than the safety-net poll: only the reconnect can tell.
  test(`${kind}: a push lost with the socket down is there at the return, with one read`, async () => {
    dispatchLifecycle('open');
    const panel = await open();
    leave(panel, true);
    changeSilently();
    dropSocket();
    await settle();
    expect(sent, 'nobody is looking').toHaveLength(1);

    leave(panel, false);
    await settle();
    expect(getStore(path).snapshot.tree).toHaveLength(2);
    jest.advanceTimersByTime(WATCH_RELOAD_GAP_MS);
    await settle();
    expect(sent).toHaveLength(2);
  });
}

test('a reconnect in front of the person reads once; a closed panel asks nothing', async () => {
  dispatchLifecycle('open');
  await open();
  changeSilently();
  dropSocket();
  await settle();
  expect(getStore(path).snapshot.tree).toHaveLength(2);
  expect(sent).toHaveLength(2);

  mounted!.unmount();
  mounted = null;
  dropSocket();
  await settle();
  expect(sent).toHaveLength(2);
});

test('the return does not wait for the gap between pushed reads', async () => {
  await open();
  push();
  await settle();
  setHidden(true);
  push();
  setHidden(false);
  await settle();
  expect(sent).toHaveLength(3);
  jest.advanceTimersByTime(WATCH_RELOAD_GAP_MS);
  await settle();
  expect(sent).toHaveLength(3);
});
