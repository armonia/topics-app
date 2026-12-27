/**
 * The static guard that keeps free-text fields from losing what a person wrote.
 *
 * @covers TDRAFT-02
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import exceptions from '../../scripts/text-draft-exceptions.json';
import { findings, scanFrom, scanSource } from '../../scripts/check-text-drafts';

const ROOT = resolve(import.meta.dir, '../..');
const BARE = `export function Probe() {
  const [note, setNote] = useState('');
  return <textarea value={note} onChange={(e) => setNote(e.target.value)} />;
}`;

describe('check:text-drafts', () => {
  test('a field kept only in useState is named', () => {
    const { bare } = findings(scanSource('probe.tsx', BARE), {});
    expect(bare.map((f) => [f.file, f.field])).toEqual([['probe.tsx', 'note']]);
  });

  test('the same field passes with a draft, or with a declared reason', () => {
    const drafted = BARE.replace("useState('')", "useTextDraft('probe')");
    expect(findings(scanSource('probe.tsx', drafted), {}).bare).toEqual([]);
    expect(findings(scanSource('probe.tsx', BARE), { 'probe.tsx': { note: 'why' } }).bare).toEqual([]);
  });

  test('a drafted name in another component of the file does not cover a bare field', () => {
    const twin = `${BARE}
export function Other() {
  const [note, setNote] = useTextDraft('other');
  return <textarea value={note} onChange={(e) => setNote(e.target.value)} />;
}`;
    expect(findings(scanSource('probe.tsx', twin), {}).bare.map((f) => f.line)).toEqual([3]);
  });

  test('one declared reason does not cover a second field with the same value', () => {
    const two = `${BARE}
${BARE.replace('Probe', 'Other')}`;
    const fields = scanSource('probe.tsx', two);
    expect(findings(fields, { 'probe.tsx': { note: 'why' } }).bare).toHaveLength(2);
    expect(findings(fields, { 'probe.tsx': { note: { reason: 'why', count: 2 } } }).bare).toEqual([]);
  });

  test('a field that is read only for a while still needs a draft', () => {
    const later = BARE.replace('<textarea ', '<textarea readOnly={!loaded} ');
    expect(findings(scanSource('probe.tsx', later), {}).bare).toHaveLength(1);
  });

  test('the script exits 1 on an entry that mounts a field without a draft', () => {
    const dir = mkdtempSync(join(tmpdir(), 'text-drafts-'));
    try {
      const probe = join(dir, 'probe.tsx');
      writeFileSync(probe, BARE);
      const run = Bun.spawnSync([process.execPath, 'run', 'scripts/check-text-drafts.ts', probe], { cwd: ROOT, stderr: 'pipe' });
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toContain('no draft: note');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the app as it is has no undeclared field and no stale exception', () => {
    expect(findings(scanFrom('client/src/main.tsx'), exceptions)).toEqual({ bare: [], stale: [] });
  });
});
