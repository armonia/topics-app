/** @covers TURN-CEILING-05 */
import { describe, expect, test } from 'bun:test';
import BRAKES_IT from '../../lib/i18n-brakes-it';
import { CALM_HEAT } from '../../../../shared/machine-heat';
import { heatView } from './heatText';

const tr = (key: string, vars: Record<string, string | number> = {}) =>
  (BRAKES_IT[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`));
const NOW = new Date(2026, 11, 25, 12, 0).getTime();
const hot = { ...CALM_HEAT, level: 3 as const, machine: 'Mac' as const, cause: { name: 'swift-build', project: 'arm-tracker', sessionKey: null } };

describe('heatView', () => {
  test('a time when past runs give one', () => {
    expect(heatView({ ...hot, resumeAt: NOW + 14 * 60_000 }, NOW, tr, 'it')).toEqual({
      why: 'il Mac è molto carico: pesa swift-build di arm-tracker', when: 'riprende verso le 12:14',
    });
  });

  test('without history, what has to end first', () => {
    expect(heatView(hot, NOW, tr, 'it').when).toBe('riprende quando finisce swift-build di arm-tracker');
    expect(heatView({ ...hot, cause: null }, NOW, tr, 'it').when).toBe('riprende quando il carico scende');
  });
});
