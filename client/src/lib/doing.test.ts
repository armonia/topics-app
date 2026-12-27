/** @covers CHAT-DOING-01 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import DOING_EN from './i18n-doing-en';
import DOING_IT from './i18n-doing-it';
import { sayCall, sayLine, sayToolLine } from './doing';
import { interpolate } from './i18n';
import { loadToolWords } from './toolWords';

await loadToolWords();

const tr = (dict: Record<string, string>) => (key: string, vars?: Record<string, string>) => interpolate(dict[key] ?? key, vars);
const it = tr(DOING_IT), en = tr(DOING_EN);

describe('what an agent is doing, in words', () => {
  test('the two languages have the same entries, and no entry shows a name with underscores', () => {
    expect(Object.keys(DOING_EN)).toEqual(Object.keys(DOING_IT));
    for (const text of [...Object.values(DOING_IT), ...Object.values(DOING_EN)]) expect(text).not.toContain('_');
  });
  test('every key the reader can give has its words', () => {
    const src = ['shell-programs', 'shell-reading', 'tool-phrase'].map((f) => readFileSync(join(import.meta.dir, `../../../shared/${f}.ts`), 'utf8')).join('\n');
    const keys = new Set([...src.matchAll(/key: '([\w.]+)'/g), ...src.matchAll(/: \['([\w.]+)', '\w+'/g)].map((m) => m[1]!));
    for (const m of src.matchAll(/onFiles\('(\w+)'/g)) for (const s of ['', 'More', 'Some']) keys.add(m[1]! + s);
    for (const m of src.matchAll(/named\('(\w+)'/g)) for (const s of ['', 'Some']) keys.add(m[1]! + s);
    keys.delete('none');
    expect([...keys].filter((k) => !DOING_IT[`doing.${k}`] && !DOING_IT[`doing.${k}Some`])).toEqual(['tool'].filter((k) => !DOING_IT[`doing.${k}`]));
  });
  test('the sentences read as a person would write them', () => {
    expect(sayCall(it, 'bash', { command: 'cd client && rg -n "HeatRow" src' })).toBe('Cerca «HeatRow» in src');
    expect(sayCall(it, 'bash', { command: 'bun run build && git push origin main' })).toBe('Pubblica il ramo main e costruisce il progetto');
    expect(sayCall(it, 'run_command', { command: 'bun test a.test.ts' })).toBe('In background: prova a.test.ts');
    expect(sayCall(it, 'run_command', { command: 'x', description: 'API di prova' })).toBe('In background: API di prova');
    expect(sayCall(it, 'spawn_agent', { name: 'Righe della colonna' })).toBe('Avvia un agente: Righe della colonna');
    expect(sayCall(it, 'comment_task', { task_id: 'x1' }, () => 'Righe della colonna')).toBe('Commenta la card Righe della colonna');
    expect(sayCall(it, 'comment_task', { task_id: 'x1' }, () => undefined)).toBe('Commenta una card');
    expect(sayCall(en, 'read_file', { path: '/w/App.tsx' })).toBe('Reads App.tsx');
  });
  test('until the words land a call says only that something runs', () => {
    // In a process of its own: here they have landed, and for every other test of the shard too.
    const script = "import { sayLine } from './doing'; import { loadToolWords } from './toolWords';"
      + "const say = () => sayLine((key) => key, 'Bash', 'npm test'); const before = say(); await loadToolWords(); console.log(before, say());";
    const run = Bun.spawnSync([process.execPath, '-e', script], { cwd: import.meta.dir });
    expect(run.stdout.toString().trim()).toBe('doing.any doing.testSome');
  });
  test('the one line the server keeps is read too, and plain words are left alone', () => {
    expect(sayLine(it, 'Edit', '/w/client/Card.tsx')).toBe('Modifica Card.tsx');
    expect(sayLine(it, 'Read', null)).toBe('Legge dei file');
    expect(sayToolLine(it, 'Bash: npm test')).toBe('Lancia i test');
    expect(sayToolLine(it, 'Nota: ho finito la prima parte')).toBe('Nota: ho finito la prima parte');
  });
});
