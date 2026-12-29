/**
 * The files of a project window this page never mounted, read from its record.
 *
 * @covers LAYOUT-TABS-02
 */
import { afterAll, expect, test } from 'bun:test';
import { createElement } from 'react';
import { projectPanesKey } from '../../../shared/project-keys';
import { mount } from '../test/reactHarness';
import { useProjectOpenFiles } from './projectOpenFiles';

const store = new Map<string, string>();
const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } },
});
afterAll(() => {
  if (real) Object.defineProperty(globalThis, 'localStorage', real);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

test('counts the recorded file tabs, one per path, and nothing without a record', () => {
  localStorage.setItem(projectPanesKey('/srv/recorded'), JSON.stringify({ nonChatPanes: [
    { id: 'a', type: 'file', filePath: '/srv/recorded/a.md' },
    { id: 'b', type: 'file', filePath: '/srv/recorded/a.md' },
    { id: 'c', type: 'file', filePath: '/srv/recorded/c.md' },
    { id: 'd', type: 'terminal' },
  ] }));
  const seen: number[] = [];
  const Probe = ({ path }: { path: string }) => { seen.push(useProjectOpenFiles(path)); return null; };
  const ui = mount(createElement('div', null, createElement(Probe, { path: '/srv/recorded' }), createElement(Probe, { path: '/srv/never' })));
  ui.unmount();
  expect(seen).toEqual([2, 0]);
});
