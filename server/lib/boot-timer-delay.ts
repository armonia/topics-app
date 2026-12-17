/**
 * Test-only: `TOPICS_TEST_BOOT_TIMER_MS` caps the FIRST delay of the boot timers whose start sits behind
 * `quietSkip`, so `tests/integration/quiet-copy-boot.test.ts` sees them fire in seconds instead of minutes.
 * Unset (production) returns `ms` untouched; later intervals never change.
 */
export const BOOT_TIMER_ENV = "TOPICS_TEST_BOOT_TIMER_MS";

export function bootTimerDelay(ms: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[BOOT_TIMER_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return ms;
  const cap = Number(raw);
  return cap > 0 ? Math.min(ms, cap) : ms;
}
