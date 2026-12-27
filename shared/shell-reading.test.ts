/**
 * @covers CHAT-DOING-01
 *
 * The commands have the shape of the ones agents really run (chains, loops,
 * heredocs, wrappers), with invented names: nothing of anybody's is here.
 */
import { describe, expect, test } from 'bun:test';
import { leanToolCallForHistory } from './lean-tool-call';
import { readShell } from './shell-reading';

const keyOf = (c: string) => { const r = readShell(c); return r && [r.key, r.what, r.where].filter(Boolean).join(' | '); };

describe('readShell: the act that counts', () => {
  test.each([
    ['cd /w/app && rg -n "HeatRow" client/src | head -20', 'searchIn | HeatRow | client/src'],
    ['cat docs/plan.md | grep -n "phase two"', 'searchIn | phase two | plan.md'],
    ["grep -rn 'one\\|two\\|three' server/lib", 'searchIn | one, two… | server/lib'],
    ['sed -n 1,80p client/src/components/Chat/GoalBar.tsx', 'read | GoalBar.tsx'],
    ["sed -i '' 's/a/b/' GoalBar.tsx", 'edit | GoalBar.tsx'],
    ['git add -A && git commit -q -m "Column: one row height"', 'commit | Column: one row height'],
    ['git push -u origin HEAD:topics/column 2>&1 | tail -2', 'push | topics/column'],
    ['gh pr view 5902 --repo o/r --json state', 'prView | 5902'],
    ['gh api repos/o/r/actions/jobs/12/logs | grep -n Error | head', 'ciLog'],
    ['npx playwright test tests/e2e/column.spec.ts --project=chromium', 'test | column.spec.ts'],
    ['bun test shared/a.test.ts shared/b.test.ts', 'testMore | a.test.ts'],
    ['cd client && node node_modules/typescript/bin/tsc -b', 'run | tsc'],
    ['bun run typecheck', 'types'],
    ['npm ci --no-audit', 'installSome'],
    ['sqlite3 -readonly data/app.db "select count(*) from messages"', 'dbRead | messages'],
    ['curl -s http://localhost:3000/api/health', 'requestLocal | 3000'],
    ['ps aux | grep node | head', 'processes'],
    ['sleep 30', 'wait'],
  ])('%s', (command, expected) => { expect(keyOf(command)).toBe(expected); });

  test('a loop that sleeps is a wait, whatever it polls with', () => {
    expect(keyOf('for i in $(seq 1 20); do s=$(gh run view 1 --json status); [ "$s" = done ] && break; sleep 10; done')).toBe('waitFor');
  });
  test('a wrapper and ssh are read through to what they run', () => {
    expect(keyOf('remote --gpu -- bun test shared/a.test.ts')).toBe('test | a.test.ts');
    expect(readShell("ssh -o BatchMode=yes me@build-1 'journalctl -u app -n 50'")).toEqual({ key: 'logs', host: 'build-1' });
  });
  test('a heredoc is data, and its code says which file it changes', () => {
    expect(keyOf("python3 - <<'EOF'\np='client/Home.tsx'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF")).toBe('edit | Home.tsx');
    expect(keyOf("cat > run.sh <<'E'\nrm -rf /tmp/x\nE")).toBe('write | run.sh');
  });
  test('a variable is read into the words that use it', () => {
    expect(keyOf('F=server/lib/tasks.ts; wc -l $F; sed -n 1,20p $F')).toBe('read | tasks.ts');
  });
  test('two acts are both said; the same file twice is one sentence', () => {
    expect(readShell('bun run build && git push origin main')).toMatchObject({ key: 'push', what: 'main', then: { key: 'build' } });
    expect(readShell('/tmp/poll.sh 200; gh pr view 5902')).toEqual({ key: 'prView', what: '5902', then: { key: 'run', what: 'poll.sh' } });
    expect(readShell('git add a && git commit -m "Column: one height" && git push origin topics/column')).toEqual({ key: 'commit', what: 'Column: one height', then: { key: 'push', what: 'topics/column' } });
    expect(readShell('git add a && git commit -m "Column: one height"')).toEqual({ key: 'commit', what: 'Column: one height' });
    expect(readShell('sqlite3 a.db "select 1 from tasks"; gh pr view 5902')).toMatchObject({ key: 'prView', then: { key: 'dbRead', what: 'tasks' } });
    expect(readShell('gh pr checks 5902; gh pr view 5902')).not.toHaveProperty('then');
    expect(readShell("git checkout -- a.json; grep -n 'x y' a.json")).not.toHaveProperty('then');
    expect(keyOf("cat > a.py <<'E'\nprint(1)\nE\npython3 a.py")).toBe('writeRun | a.py');
  });
  test('nothing to read, or nonsense, never throws', () => {
    for (const c of ['', 'cd /x', 'echo "a', '$(', '|||', '<<EOF', '`', '>', "x='", '&&&;;']) expect(() => readShell(c)).not.toThrow();
    expect(readShell('cd /x && echo done')).toBeNull();
  });
});

describe('a command cut for the history wire', () => {
  test('travels with what the whole of it does', () => {
    const command = `cd /w/app; ${'echo step; '.repeat(80)}git push origin topics/column`;
    const lean = leanToolCallForHistory({ name: 'bash', args: { command }, detail: { type: 'shell', command } }) as { reading?: unknown };
    expect(lean.reading).toEqual({ key: 'push', what: 'topics/column' });
    expect(leanToolCallForHistory({ name: 'bash', args: {}, detail: { type: 'shell', command: 'ls' } })).not.toHaveProperty('reading');
  });
});
