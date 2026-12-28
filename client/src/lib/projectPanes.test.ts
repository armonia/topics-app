/** @covers WINDOW-06, WINDOW-09 */
import { afterEach, describe, expect, test } from 'bun:test';
import { computeCascade } from '../../../server/services/pane-retirement-cascade';
import { askInFront, asStray, canLeaveStore, findProjectPane, isProjectTabOut, isStrayProjectPane, paneIdInProject, registerProjectPanes, takeAskedInFront } from './projectPanes';
import type { Pane } from '../types';

const terminal = { id: 'terminal:1', type: 'terminal', title: 'dev', preview: true } as Pane;
let stop = () => {};
afterEach(() => stop());

describe('findProjectPane', () => {
  test('a mounted project answers with the tab, stamped with its path', () => {
    stop = registerProjectPanes('/p/site', () => [terminal]);
    expect(findProjectPane('terminal:1', [])).toEqual(asStray(terminal, '/p/site'));
    expect(findProjectPane('terminal:2', [])).toBeNull();
  });

  test('a window that unmounts late does not silence the one that replaced it', () => {
    const first = registerProjectPanes('/p/site', () => []);
    stop = registerProjectPanes('/p/site', () => [terminal]);
    first();
    expect(findProjectPane('terminal:1', [])).not.toBeNull();
  });

  test('a chat is found by its topic, never here', () => {
    stop = registerProjectPanes('/p/site', () => [{ id: 'chat:1', type: 'chat', title: '' } as Pane]);
    expect(findProjectPane('chat:1', [])).toBeNull();
  });
});

test('only a tab that carries a project is a stray of it', () => {
  expect(isStrayProjectPane(asStray({ id: 'file:1', type: 'file', title: '' }, '/p'))).toBe(true);
  expect(isStrayProjectPane({ type: 'file', projectPath: '/p' })).toBe(false);
  expect(isStrayProjectPane({ type: 'project', projectPath: '/p' })).toBe(false);
  expect(isStrayProjectPane({ type: 'terminal' })).toBe(false);
  expect(isStrayProjectPane(undefined)).toBe(false);
});

test('a chat of a project that is out waits to be taken back, under its inner id', () => {
  const chat = asStray({ id: 't1', type: 'chat', title: '', topicId: 't1' } as Pane, '/p');
  expect(isProjectTabOut(chat)).toBe(true);
  expect(paneIdInProject(chat)).toBe('chat:t1');
  expect(paneIdInProject(terminal)).toBe('terminal:1');
  expect(isProjectTabOut({ type: 'chat', projectPath: '/p' })).toBe(false);
});

test('a tab asked back comes to the front once', () => {
  askInFront('chat:t1');
  expect(takeAskedInFront('chat:t1')).toBe(true);
  expect(takeAskedInFront('chat:t1')).toBe(false);
});

describe('going back to the project ends nothing', () => {
  const live = { id: 'terminal:s1', type: 'terminal', title: 'dev', terminalSessionId: 's1' } as Pane;
  const goneFrom = (pane: Pane) => computeCascade({
    prev: { panes: { [pane.id]: pane } },
    next: { panes: {}, tombstones: { [pane.id]: { at: 1, seq: 1 } } },
    alreadyRetired: new Set(),
  }).retire;

  test('the server retires what a tombstoned pane names, and a stray names nothing', () => {
    // The danger this shape exists for: the same tab, unbranded, ends its session.
    expect(goneFrom(live)[0]).toMatchObject({ terminalSessionId: 's1' });
    expect(goneFrom(asStray(live, '/p'))).toEqual([{ paneId: 'terminal:s1', closedAt: 1 }]);
    const chat = { id: 't1', type: 'chat', title: '', topicId: 't1' } as Pane;
    expect(goneFrom(asStray(chat, '/p'))).toEqual([{ paneId: 't1', closedAt: 1 }]);
  });

  test('an ordinary tab, or one that names its session, never leaves this way', () => {
    expect(canLeaveStore(asStray(live, '/p'))).toBe(true);
    expect(canLeaveStore(live)).toBe(false);
    expect(canLeaveStore({ ...asStray(live, '/p'), terminalSessionId: 's1' })).toBe(false);
    expect(canLeaveStore(undefined)).toBe(false);
  });
});
