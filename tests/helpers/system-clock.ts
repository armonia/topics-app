/**
 * THE CLOCK THE OPERATING SYSTEM READS, for tests that prove a device time.
 *
 * Why it exists: a test that checks `deviceTimeZone()` or a wall-clock helper
 * against the same JavaScript library the code uses proves nothing when the
 * library's zone table is the wrong one. On 28/11/2026 the Mac had tzdata 2026f
 * (Casablanca at +00) while Node's bundled ICU answered +01: the first round of
 * tests agreed with the code and both were an hour off. So the expected value
 * comes from `date`, which reads the system table, the same one libc and the
 * browser's webview read.
 *
 * BSD `date -r <seconds>` (macOS) and GNU `date -d @<seconds>` (Linux CI) are
 * both tried. Tests should name zones with stable rules (Europe/Rome,
 * America/New_York, Asia/Kolkata): the CI's Linux ICU can differ from this Mac's.
 */
import { spawnSync } from "node:child_process";

function date(zone: string, ms: number, format: string): string {
  const seconds = String(Math.floor(ms / 1000));
  for (const args of [["-r", seconds, `+${format}`], ["-d", `@${seconds}`, `+${format}`]]) {
    const r = spawnSync("date", args, { env: { ...process.env, TZ: zone }, encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  throw new Error(`date could not read ${zone} at ${ms}`);
}

/** `HH:MM` on the wall clock of `zone` at `ms`, as the system says it. */
export function systemClock(zone: string, ms: number): string {
  return date(zone, ms, "%H:%M");
}

/** `YYYY-MM-DD` on the calendar of `zone` at `ms`, as the system says it. */
export function systemDay(zone: string, ms: number): string {
  return date(zone, ms, "%Y-%m-%d");
}

/** `dd/mm` on the calendar of `zone` at `ms`, as the system says it. */
export function systemShortDate(zone: string, ms: number): string {
  return date(zone, ms, "%d/%m");
}

/**
 * Puts `$TZ` back after a test changed it.
 *
 * `delete process.env.TZ` is NOT enough under Bun: the runtime keeps the zone of
 * the last assignment (measured: after `TZ=Europe/Rome` and a delete, `new Date`
 * still reads Rome), so the next test FILE of the same run inherits it. `bun test`
 * starts in UTC, so when there was no `$TZ` the zone is first set back to UTC
 * and only then the variable removed.
 */
export function restoreTimeZone(saved: string | undefined): void {
  if (saved === undefined) {
    process.env.TZ = "UTC";
    delete process.env.TZ;
  } else {
    process.env.TZ = saved;
  }
}
