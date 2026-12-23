/**
 * The global profile maps onto the app settings: the delegation model is the
 * long-standing `taskSubagentModel`, and a patch only carries the fields it
 * names, so changing one row never resets another.
 *
 * @covers SESSDEF-03
 */
import { describe, test, expect } from 'bun:test';
import { fromApp, toApp } from './sessionDefaultsMapping';
import type { AppBehaviorSettings } from '../../lib/api';

describe('session defaults <-> app settings', () => {
  test('delegation reads and writes taskSubagentModel', () => {
    expect(toApp({ subagentModel: 'opus' })).toEqual({ taskSubagentModel: 'opus' });
    const settings = { taskSubagentModel: 'haiku', sessionDefaultProvider: 'codex', sessionDefaultModel: null, sessionDefaultEffort: 'high', sessionDefaultFast: true } as AppBehaviorSettings;
    expect(fromApp(settings)).toEqual({ provider: 'codex', model: null, effort: 'high', fast: true, subagentModel: 'haiku' });
  });

  test('a patch carries only the named fields, null included', () => {
    expect(toApp({ provider: 'codex', model: null })).toEqual({ sessionDefaultProvider: 'codex', sessionDefaultModel: null });
    expect(toApp({ fast: null })).toEqual({ sessionDefaultFast: null });
  });

  test('settings not loaded yet read as an empty profile', () => {
    expect(fromApp(null)).toEqual({ provider: null, model: null, effort: null, fast: null, subagentModel: null });
  });
});
