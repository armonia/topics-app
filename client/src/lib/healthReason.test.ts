/** @covers SETPAGE-13 */
import { describe, expect, test } from 'bun:test';
import { t } from './i18n';
import { healthReason } from './healthReason';

const it = (key: string, vars?: Record<string, string | number>) => t(key, 'it', vars);

describe('a service says how it is in words', () => {
  test('seconds become the largest unit that says it', () => {
    const up = (seconds: number) => healthReason({ reason: 'ready', params: { seconds } }, it);
    expect([20, 60, 5400, 7200, 86_400, 259_200].map(up)).toEqual([
      'Acceso da pochi secondi.', 'Acceso da 1 minuto.', 'Acceso da 1 ora.', 'Acceso da 2 ore.', 'Acceso da 1 giorno.', 'Acceso da 3 giorni.',
    ]);
  });
  test('kilobytes become megabytes, the other figures stay', () => {
    expect(healthReason({ reason: 'database-readable', params: { sizeKb: 2048 } }, it)).toBe('Si legge, pesa 2 MB.');
    expect(healthReason({ reason: 'watching', params: { projects: 4 } }, it)).toBe('Osserva 4 progetti.');
  });
});
