/**
 * @covers CHAT-DEF-03, MSEL-04, SPROF-01
 *
 * The composer's session profile pill, closed: it names the model and
 * nothing else while the chat follows its default profile, and shows effort
 * and Fast only when the chat departs from it.
 *
 * Rendered in a child process with the snapshot and defaults hooks mocked
 * there, so the mocks cannot outlive this file (`mock.module` is not
 * retracted by `mock.restore`). No browser: `renderToStaticMarkup`.
 */
import { expect, test } from 'bun:test';
import { resolve } from 'node:path';

interface Drawn { label: string | null; routeMark: boolean; effort: string | null; fast: boolean }

function pill(props: Record<string, unknown>, defaults: Record<string, unknown> = {}): Drawn {
  const script = `
    import { mock } from 'bun:test';
    const at = '2026-10-02T00:00:00Z';
    const entry = (name, label, models) => ({ name, label, status: 'ready', isDefault: name === 'claude-code', models, capabilities: ['coding-tasks'], requirements: [], fetchedAt: at, effortTier: name === 'claude-code' ? 'xhigh' : undefined, fastMode: { state: 'off', reason: null, costMultiplier: 2 } });
    const snapshot = { providers: [entry('claude-code', 'Claude Code', ['claude-opus-5-5']), entry('topics', 'Topics', ['claude-opus-5-5'])], defaultProvider: 'claude-code', generatedAt: at };
    mock.module(${JSON.stringify(resolve(import.meta.dir, '../../hooks/useProvidersSnapshot.ts'))}, () => ({
      useProvidersSnapshot: () => ({ snapshot, loading: false, error: null, refresh: async () => {}, retry: async () => {} }),
    }));
    const empty = { provider: null, model: null, effort: null, fast: null, subagentModel: null };
    const defaults = { ...empty, ...${JSON.stringify(defaults)} };
    mock.module(${JSON.stringify(resolve(import.meta.dir, '../../hooks/useSessionDefaults.ts'))}, () => ({
      useSessionDefaults: () => ({ defaults, app: defaults, project: null }),
      primeSessionDefaults: () => {},
      invalidateSessionDefaults: () => {},
    }));
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { SessionProfilePill } = await import(${JSON.stringify(resolve(import.meta.dir, 'SessionProfilePill.tsx'))});
    const fast = { state: 'off', title: '', pressed: false, costMultiplier: 2 };
    const props = { override: { provider: 'claude-code', model: 'claude-opus-5-5' }, onChange: () => {}, onEffortChange: () => {}, onToggleFastMode: () => {}, fast, ...${JSON.stringify(props)} };
    if (props.fastMode) props.fast = { ...fast, pressed: true };
    const markup = renderToStaticMarkup(React.createElement(SessionProfilePill, props));
    const label = /data-testid="session-profile-pill-label"[^>]*>([^<]*)</.exec(markup)?.[1] ?? null;
    const effort = /data-testid="session-profile-pill-effort"[^>]*>([^<]*)</.exec(markup)?.[1] ?? null;
    process.stdout.write(JSON.stringify({ label, routeMark: markup.includes('data-testid="model-route-mark"'), effort, fast: markup.includes('data-testid="session-profile-pill-fast"') }));
  `;
  const child = Bun.spawnSync([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'pipe', cwd: resolve(import.meta.dir, '../../..') });
  expect(child.exitCode, new TextDecoder().decode(child.stderr)).toBe(0);
  return JSON.parse(new TextDecoder().decode(child.stdout)) as Drawn;
}

test('a chat on its default profile shows the model alone, through Topics or not', () => {
  expect(pill({ topicsRouting: true })).toEqual({ label: 'Opus 5.5', routeMark: true, effort: null, fast: false });
  expect(pill({ topicsRouting: false })).toEqual({ label: 'Opus 5.5', routeMark: false, effort: null, fast: false });
});

test('an effort of its own, or Fast against the default, shows on the pill', () => {
  expect(pill({ effort: 'low' })).toMatchObject({ label: 'Opus 5.5', effort: 'Basso', fast: false });
  expect(pill({ fastMode: true })).toMatchObject({ effort: null, fast: true });
});

test('the default is the session profile first, then the provider', () => {
  // xhigh is what the provider imposes: picking it is following the default.
  expect(pill({ effort: 'xhigh' }).effort).toBeNull();
  // A project that defaults to max and Fast on: the same values depart from nothing.
  expect(pill({ effort: 'max', fastMode: true }, { effort: 'max', fast: true })).toMatchObject({ effort: null, fast: false });
  // Against that profile the provider's tier is a departure.
  expect(pill({ effort: 'xhigh' }, { effort: 'max' }).effort).toBe('Molto alto');
});
