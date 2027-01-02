/**
 * @covers CHANGELOG-04
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';

/** «What's new» reads the four sections without asking whether they are there: a version written by hand with three broke the window on the very version it was about. */
test('every version of the changelog has its four sections', () => {
  const versions = JSON.parse(readFileSync(join(import.meta.dir, '../../public/changelog.json'), 'utf8')) as { version: string; sections: Record<string, unknown> }[];
  const odd = versions.filter((v) => ['new', 'fixes', 'perf', 'internal'].some((name) => !Array.isArray(v.sections[name])));
  expect(odd.map((v) => v.version)).toEqual([]);
});
