/**
 * An answer that lands between the first render and the subscription is seen.
 * In a process of its own: the store is a singleton, and its API is replaced.
 *
 * @covers SNAPSYNC-01
 */
import { expect, test } from 'bun:test';
import { resolve } from 'node:path';

test('a consumer drawn just before the answer does not stay on «loading»', () => {
  const at = (path: string) => JSON.stringify(resolve(import.meta.dir, path));
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { mock } from 'bun:test';
    import { createElement, useEffect } from 'react';
    mock.module(${at('../lib/api.ts')}, () => ({ providersApi: { snapshot: () => new Promise(() => {}) }, isProvidersSnapshot: () => true }));
    const { mount } = await import(${at('../test/reactHarness.ts')});
    const { dispatchFrame } = await import(${at('../lib/wsFrameBus.ts')});
    const { useProvidersSnapshot } = await import('./useProvidersSnapshot.ts');
    const seen = {};
    const Reader = ({ id }) => { seen[id] = useProvidersSnapshot().loading; return null; };
    // Effects run in order: the first reader is listening, the second not yet.
    const Answer = () => { useEffect(() => { dispatchFrame({ type: 'providers:snapshot', snapshot: { providers: [], generatedAt: 'now' } }); }, []); return null; };
    const harness = mount(createElement('div', null, createElement(Reader, { id: 'early' }), createElement(Answer), createElement(Reader, { id: 'late' })));
    await new Promise((done) => setTimeout(done, 20));
    process.stdout.write(JSON.stringify(seen));
    process.exit(0);
  `.replace("'./useProvidersSnapshot.ts'", at('useProvidersSnapshot.ts'))], { cwd: resolve(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'pipe' });
  expect(child.exitCode, new TextDecoder().decode(child.stderr)).toBe(0);
  expect(JSON.parse(new TextDecoder().decode(child.stdout))).toEqual({ early: false, late: false });
});
