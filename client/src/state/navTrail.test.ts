/**
 * @covers NAV-TRAIL-01, NAV-TRAIL-02
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import type { BrowserPaneChrome } from './browserPaneChrome';

Object.defineProperty(globalThis, 'sessionStorage', { value: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, configurable: true, writable: true });
const { go, goToPlace, noteVisit, provideNavApp } = await import('./navTrail');
const { __resetBrowserPaneChrome, publishBrowserPaneChrome } = await import('./browserPaneChrome');

let shown: string[] = [];
const PAGE = 'browser:page';
const page = (over: Partial<BrowserPaneChrome>) => publishBrowserPaneChrome(PAGE, {
  canGoBack: false, canGoForward: false,
  commands: { back: () => { shown.push('page back'); }, forward: () => { shown.push('page forward'); } },
  ...over,
} as BrowserPaneChrome);

beforeEach(() => {
  shown = [];
  __resetBrowserPaneChrome();
  provideNavApp({ isOpen: () => true, show: (p) => { shown.push(p.inner ?? p.paneId); noteVisit(p); }, describe: () => ({ type: 'chat', name: '' }) });
});

describe('back, with a web page in front', () => {
  test('the page while it has somewhere to go, then the tab before', () => {
    noteVisit({ paneId: 'a' });
    noteVisit({ paneId: PAGE });
    page({ canGoBack: true, historyKnown: true });
    go('back');
    page({ canGoBack: false, historyKnown: true });
    go('back');
    expect(shown).toEqual(['page back', 'a']);
  });
  test('a page that does not say does not keep the key', () => {
    noteVisit({ paneId: 'b' });
    noteVisit({ paneId: PAGE });
    page({ canGoBack: true });
    go('back');
    expect(shown).toEqual(['b']);
  });
});

test('on the way to a tab of a project, the one it was left on is not a visit', () => {
  noteVisit({ paneId: 'project:x', inner: 'chat:left-on' });
  noteVisit({ paneId: 'project:x', inner: 'chat:1' });
  noteVisit({ paneId: 'project:x', inner: 'chat:2' });
  noteVisit({ paneId: 'c' });
  provideNavApp({
    isOpen: () => true, describe: () => ({ type: 'chat', name: '' }),
    show: (p) => { shown.push(p.inner ?? p.paneId); noteVisit({ paneId: p.paneId, ...(p.inner ? { inner: 'chat:9' } : {}) }); noteVisit(p); },
  });
  go('back');
  go('back');
  go('forward');
  go('forward');
  expect(shown).toEqual(['chat:2', 'chat:1', 'chat:2', 'c']);
  goToPlace(999);
  expect(shown).toHaveLength(4);
});
