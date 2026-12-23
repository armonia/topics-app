/**
 * The git status is read again when the socket comes back.
 *
 * The server broadcasts `git:status` only when it differs from the last one it
 * broadcast, so a frame sent while this window was disconnected is not repeated
 * by the next change. Without the re-read the panel would stay on the old state
 * until the 60 s poll.
 *
 * @covers FILE-02
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createElement, useEffect } from 'react';
import { mount } from '../test/reactHarness';
import { dispatchLifecycle } from '../lib/wsFrameBus';
import { gitApi } from '../lib/api';
import type { GitStatus } from '../types';
import { useGitStatus } from './useGitStatus';

const scope = globalThis as { window?: unknown };
const realWindow = scope.window;
const realStatus = gitApi.status;
let reads = 0;
let branch = 'before';

beforeEach(() => {
  reads = 0;
  branch = 'before';
  if (realWindow === undefined) scope.window = new EventTarget();
  gitApi.status = (async () => {
    reads++;
    return { branch, files: [], ahead: 0, behind: 0 } as unknown as GitStatus;
  }) as typeof gitApi.status;
});

afterEach(() => {
  gitApi.status = realStatus;
  if (realWindow === undefined) delete scope.window;
});

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

test('a reconnect reads the state missed while the socket was down', async () => {
  let shown: string | undefined;
  const Panel = () => {
    const branchNow = useGitStatus({ projectPath: '/tmp/git-reconnect' }).gitStatus?.branch;
    useEffect(() => { shown = branchNow; });
    return null;
  };
  dispatchLifecycle('open');
  const h = mount(createElement(Panel));
  await settle();
  expect(shown).toBe('before');
  expect(reads).toBe(1);

  dispatchLifecycle('close');
  branch = 'after';
  dispatchLifecycle('open');
  await settle();
  expect(reads).toBe(2);
  expect(shown).toBe('after');

  h.unmount();
  dispatchLifecycle('close');
  dispatchLifecycle('open');
  await settle();
  expect(reads, 'a closed panel asks nothing').toBe(2);
});
