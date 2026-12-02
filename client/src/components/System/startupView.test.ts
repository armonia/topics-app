/**
 * @covers CTX-START-01
 * @covers CTX-START-02
 */
import { describe, expect, test } from 'bun:test';
import type { Startup, StartupLayer } from '../../../../shared/harness-startup';
import { percentOf, ruleLabel, settingsFrom, skillState, startupView } from './startupView';

const layer = (group: StartupLayer['group'], kind: StartupLayer['kind'], id: string, tokens: number, extra: Partial<StartupLayer> = {}): StartupLayer =>
  ({ id, group, kind, label: id, chars: tokens * 3, tokens, ...extra });

const STARTUP: Startup = {
  harness: 'claude-code', session: 's1', at: '2026-12-02T18:00:00.000Z', cwd: '/work/app', version: '2.1.334', model: 'opus',
  total: 1000, estimated: false,
  layers: [
    layer('prompt', 'prompt', 'prompt', 10),
    layer('tools', 'tool-server', 'tools:docs', 100, { label: 'docs', deny: 'mcp__docs' }),
    layer('harness', 'harness', 'harness', 300),
    layer('tools', 'builtin-tools', 'tools:builtin', 250, { label: 'builtin', items: [{ name: 'Read', tokens: 50 }, { name: 'Bash', tokens: 200 }] }),
    layer('tools', 'tool-server', 'tools:mail', 40, { label: 'mail', deny: 'mcp__mail' }),
    layer('instructions', 'instruction-file', 'instructions:/home/u/.claude/CLAUDE.md', 120, { path: '/home/u/.claude/CLAUDE.md' }),
    layer('memory', 'memory-index', 'memory:/m/MEMORY.md', 80, { path: '/m/MEMORY.md' }),
    layer('listings', 'skills', 'listings:skills', 60, { items: [{ name: 'zeta', tokens: 30 }, { name: 'alpha', tokens: 20 }, { name: 'mid', tokens: 10 }] }),
    layer('hooks', 'hook', 'hooks:neighbours.py', 40),
  ],
};
const SETTINGS = { deny: [], skillOverrides: {} };
const toolsOf = (v: ReturnType<typeof startupView>) => v.groups.find((g) => g.group === 'tools')!;

describe('startupView: groups, shares and order', () => {
  test('groups in the fixed order, rows heaviest first, shares of the total', () => {
    const v = startupView(STARTUP, SETTINGS);
    expect(v.groups.map((g) => g.group)).toEqual(['harness', 'tools', 'instructions', 'memory', 'listings', 'hooks', 'prompt']);
    const tools = toolsOf(v);
    expect(tools.rows.map((r) => r.key)).toEqual(['tools:builtin', 'tools:docs', 'tools:mail']);
    expect(tools.tokens).toBe(390);
    expect(tools.percent).toBe(39);
    expect(tools.rows[1].percent).toBe(10);
    expect(v.groups.reduce((sum, g) => sum + g.tokens, 0)).toBe(1000);
    expect(v.estimated).toBe(false);
  });

  test('a share has one decimal, and nothing to share is zero', () => {
    expect(percentOf(1, 3)).toBe(33.3);
    expect(percentOf(5, 0)).toBe(0);
    expect(startupView({ ...STARTUP, total: 0 }, SETTINGS).groups.every((g) => g.percent === 0)).toBe(true);
  });
});

describe('startupView: tool switches from the deny list', () => {
  test('a loaded server is on; denied, it is off from the next session and keeps its tokens', () => {
    const tools = toolsOf(startupView(STARTUP, { ...SETTINGS, deny: ['mcp__mail'] }));
    expect(tools.rows.find((r) => r.key === 'tools:docs')).toMatchObject({ on: true, nextSession: false, deny: 'mcp__docs' });
    expect(tools.rows.find((r) => r.key === 'tools:mail')).toMatchObject({ on: false, nextSession: true, tokens: 40 });
    expect(tools.rows.find((r) => r.key === 'tools:builtin')!.on).toBeUndefined();
  });

  test('the built-in tools open into one switch per tool, heaviest first', () => {
    const baseTools = toolsOf(startupView(STARTUP, { ...SETTINGS, deny: ['Read'] })).rows.find((r) => r.key === 'tools:builtin')!;
    expect(baseTools.tools).toEqual([
      { name: 'Bash', tokens: 200, deny: 'Bash', on: true, nextSession: false },
      { name: 'Read', tokens: 50, deny: 'Read', on: false, nextSession: true },
    ]);
  });

  test('a tool switched off that the session never loaded stays listed, off; a rule that is no switch is not a row', () => {
    const tools = toolsOf(startupView(STARTUP, { ...SETTINGS, deny: ['mcp__old', 'WebSearch', 'Bash(rm:*)', 'mcp__docs__search', 'Read'] }));
    const extra = tools.rows.filter((r) => r.kind === 'switched');
    expect(extra.map((r) => [r.label, r.on, r.nextSession, r.tokens])).toEqual([
      ['docs / search', false, true, null],
      ['old', false, true, null],
      ['WebSearch', false, true, null],
    ]);
    expect(tools.rows.at(-1)!.tokens).toBeNull();
  });

  test('switched back on in this page, an unloaded server stays listed until the next measure', () => {
    const tools = toolsOf(startupView(STARTUP, SETTINGS, new Set(['mcp__old'])));
    expect(tools.rows.find((r) => r.deny === 'mcp__old')).toMatchObject({ on: true, nextSession: true, tokens: null });
  });

  test('only switched-off servers still make a tools group', () => {
    const v = startupView({ ...STARTUP, layers: [layer('harness', 'harness', 'harness', 1000)] }, { ...SETTINGS, deny: ['mcp__old'] });
    expect(v.groups.map((g) => g.group)).toEqual(['harness', 'tools']);
  });

  test('the label of a rule', () => {
    expect(ruleLabel('mcp__Claude_Browser')).toBe('Claude_Browser');
    expect(ruleLabel('Bash')).toBe('Bash');
  });

  test('a server known by an id reads its learned name, switched off or one of its tools', () => {
    const id = '1a59c906-04da-521d-bda7-7f71b9f9e01c';
    const names = { [id]: 'Claude Docs' };
    expect(ruleLabel(`mcp__${id}`, names)).toBe('Claude Docs');
    expect(ruleLabel(`mcp__${id}__read`, names)).toBe('Claude Docs / read');
    const tools = toolsOf(startupView(STARTUP, { ...SETTINGS, deny: [`mcp__${id}`] }, new Set(), names));
    expect(tools.rows.find((r) => r.deny === `mcp__${id}`)!.label).toBe('Claude Docs');
  });

  test('a measured server known by an id reads the name another session taught, its instructions too', () => {
    const id = '1a59c906-04da-521d-bda7-7f71b9f9e01c';
    const measured: Startup = {
      ...STARTUP,
      layers: [
        ...STARTUP.layers,
        layer('tools', 'tool-server', `tools:${id}`, 658, { label: id, deny: `mcp__${id}` }),
        layer('listings', 'mcp-instructions', `listings:mcp:${id}`, 90, { label: id }),
      ],
    };
    const v = startupView(measured, SETTINGS, new Set(), { [id]: 'Claude Docs' });
    expect(toolsOf(v).rows.find((r) => r.key === `tools:${id}`)!.label).toBe('Claude Docs');
    expect(v.groups.find((g) => g.group === 'listings')!.rows.find((r) => r.key === `listings:mcp:${id}`)!.label).toBe('Claude Docs');
    // Without a learned name the id stays: a name is never made up.
    expect(toolsOf(startupView(measured, SETTINGS)).rows.find((r) => r.key === `tools:${id}`)!.label).toBe(id);
  });
});

describe('startupView: skill states from skillOverrides', () => {
  test('three states; listed skills heaviest first, then the ones only an override names', () => {
    const overrides = { mid: 'name-only', gone: 'user-invocable-only', odd: 'off' };
    const row = startupView(STARTUP, { deny: [], skillOverrides: overrides }).groups.find((g) => g.group === 'listings')!.rows[0];
    expect(row.skills).toEqual([
      { name: 'zeta', tokens: 30, state: 'on' },
      { name: 'alpha', tokens: 20, state: 'on' },
      { name: 'mid', tokens: 10, state: 'name-only' },
      { name: 'gone', tokens: null, state: 'user-invocable-only' },
      { name: 'odd', tokens: null, state: null },
    ]);
  });

  test('no override is the whole skill, an explicit «on» too', () => {
    expect(skillState(undefined)).toBe('on');
    expect(skillState('on')).toBe('on');
    expect(skillState('name-only')).toBe('name-only');
  });
});

describe('settingsFrom', () => {
  test('reads the settings bare or wrapped, and refuses anything else', () => {
    const s = { deny: ['mcp__a'], skillOverrides: { b: 'name-only' } };
    expect(settingsFrom(s)).toEqual(s);
    expect(settingsFrom({ settings: s })).toEqual(s);
    expect(settingsFrom({ error: 'bad' })).toBeNull();
    expect(settingsFrom(null)).toBeNull();
  });
});
