/**
 * The fseventsd recorder's alarm, read by the dispatcher.
 *
 * An external recorder appends one JSON line per round to a log; a line that
 * carries an `allarme` field means the macOS file-events daemon is holding
 * memory it never gives back, and only a restart of it cures that. While the
 * LAST row of the log is an alarm and fresh, the agent seats the brake hands
 * out are halved (never below 1), and the person is told ONCE per episode that
 * the daemon needs a restart. The path comes from `TOPICS_FSEVENTSD_LOG`; empty
 * means off, so an install without the recorder pays nothing.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** A row older than this no longer says anything about now (the recorder beats every 5 minutes). */
export const FSEVENTSD_ALARM_FRESH_MS = 15 * 60_000;

const TAIL_BYTES = 8192;

/** True when the last non-empty line of the log is a fresh row with an `allarme` field. */
export function fseventsdAlarmActive(path: string | undefined, now: number = Date.now()): boolean {
  if (!path) return false;
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const chunk = Buffer.alloc(len);
    readSync(fd, chunk, 0, len, size - len);
    const lines = chunk.toString("utf8").split("\n").filter((l) => l.trim());
    const last = lines[lines.length - 1];
    if (!last) return false;
    const row = JSON.parse(last) as { ts?: number; allarme?: unknown };
    if (typeof row.ts !== "number" || now - row.ts * 1000 > FSEVENTSD_ALARM_FRESH_MS) return false;
    return typeof row.allarme === "string" && row.allarme.length > 0;
  } catch {
    return false;
  } finally {
    if (fd != null) { try { closeSync(fd); } catch { /* nothing to release */ } }
  }
}

/** Half the seats while the alarm holds, never below 1. */
export function reduceSeatsForAlarm(recommended: number, alarm: boolean): number {
  return alarm ? Math.max(1, Math.floor(recommended / 2)) : recommended;
}

/** Wraps a seat reader: reduces it under alarm and calls `notify` once per episode. */
export function createFseventsdSeatBrake(opts: {
  path: () => string | undefined;
  notify: (text: string) => void;
  now?: () => number;
}): (recommended: number) => number {
  let announced = false;
  return (recommended) => {
    const alarm = fseventsdAlarmActive(opts.path(), opts.now?.());
    if (alarm && !announced) {
      announced = true;
      opts.notify("fseventsd trattiene memoria: posti agenti dimezzati, serve riavviare fseventsd (con i permessi di amministratore)");
    } else if (!alarm) {
      announced = false;
    }
    return reduceSeatsForAlarm(recommended, alarm);
  };
}
