/**
 * @covers READABLE-02
 * @covers CHAT-DOING-01
 */
import { describe, expect, test } from 'bun:test';
import surface from '../server/mcp/tool-surface.golden.json';
import EN from '../client/src/lib/i18n-doing-en';
import IT from '../client/src/lib/i18n-doing-it';
import { toolPhrase } from './tool-phrase';

describe('toolPhrase: what a call does, as a catalogue key', () => {
  test('one tool, however the provider spells it', () => {
    for (const name of ['mcp__topics__list_tasks', 'list_tasks', 'tool.list_tasks', 'ListTasks']) expect(toolPhrase(name, {})).toEqual({ key: 'card.list', category: 'read' });
  });
  test('every tool of Topics has words of its own, in both languages', () => {
    const names = [...JSON.stringify(surface).matchAll(/"name":"([a-z]+(?:_[a-z]+)+)"/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(70);
    for (const name of names) {
      const { key, guessed } = toolPhrase(name, {});
      expect({ name, guessed: !!guessed, it: `doing.${key}` in IT, en: `doing.${key}` in EN }).toEqual({ name, guessed: false, it: true, en: true });
    }
    expect(IT[`doing.${toolPhrase('update_goal_steps', {}).key}`]).toBe('Aggiorna il piano');
  });
  test('a card travels as a card, for the client to name by its title', () => {
    expect(toolPhrase('comment_task', { task_id: '458c16a6-d9d5' })).toEqual({ key: 'card.comment', category: 'write', card: '458c16a6-d9d5' });
    expect(toolPhrase('create_task', { text: 'Rows of the column' })).toMatchObject({ key: 'card.create', what: 'Rows of the column' });
  });
  test('the object is the name of the file, the step in progress, the host', () => {
    expect(toolPhrase('read_file', { path: 'client/src/App.tsx' })).toMatchObject({ key: 'read', what: 'App.tsx' });
    expect(toolPhrase('update_goal_steps', { steps: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] })).toMatchObject({ key: 'goal.step', what: 'b' });
    expect(toolPhrase('web_fetch', { url: 'https://www.example.org/x/y' })).toMatchObject({ key: 'web.read', what: 'example.org' });
    expect(toolPhrase('spawn_agent', {})).toMatchObject({ key: 'agent.startSome' });
  });
  test('a command is read; one left running says so; the words the model wrote come first', () => {
    expect(toolPhrase('bash', { command: 'bun test a.test.ts' })).toMatchObject({ key: 'test', what: 'a.test.ts', category: 'shell' });
    expect(toolPhrase('run_command', { command: 'bun run build' })).toMatchObject({ key: 'build', background: true });
    expect(toolPhrase('Bash', { command: 'x', description: 'Run the unit tests' })).toMatchObject({ text: 'Run the unit tests' });
  });
  test('a tool nobody knows gets readable words and may be asked about once', () => {
    expect(toolPhrase('mcp__acme__resolve_library_id', {})).toEqual({ key: 'tool', text: 'Resolve library id', category: 'search', guessed: true });
    expect(toolPhrase('mcp__acme__doSomethingWeird', {})).toEqual({ key: 'tool', text: 'Do something weird', category: 'other', guessed: true });
    expect(toolPhrase('mcp__ops__get_status', {}).category).toBe('read');
    expect(toolPhrase('mcp__shop__fetch_order', {}, { text: 'Legge un ordine', category: 'read' })).toEqual({ key: 'tool', text: 'Legge un ordine', category: 'read' });
  });
});
