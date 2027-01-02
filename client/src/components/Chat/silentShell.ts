// What a running shell row says while its command prints nothing (CHAT-TOOL-13).
//
// Many commands cannot print while they run: `sleep N`, a pipe into
// tail/head/grep, a python that buffers its output into a pipe. Measured on
// 04/10 over three days of native shells longer than 20 s: 143 of 222 had a
// `sleep`, 93 a pipe into one of those filters; on the CLI runtime no Bash has
// a live source at all. The row showed `$ command` and a spinner, and a 30 s
// `sleep` looked frozen. It now says how long the command has been running and
// that nothing came out yet; for a command that opens with `sleep N`, also how
// much of that wait is left.

import { durationText } from '../../../../shared/duration';
import type { HeldCommand } from '../../../../shared/held-command';

/**
 * What an open command row says in words when its output says nothing:
 * `queued` behind the calls before it, `line` in the machine's line of heavy
 * commands, `frozen` by the load, `silent` or `waiting` while it runs. `silent`
 * is the native engine, which shows output as it is printed; of the others the
 * row only knows that none has arrived.
 */
export type ShellPhase = 'queued' | 'line' | 'frozen' | 'silent' | 'waiting';

export function shellPhaseOf(row: {
  isQueued: boolean; isRunning: boolean; isWriting: boolean; hasOutput: boolean; toolName: string; held?: HeldCommand;
}): ShellPhase | undefined {
  // The command itself is what grows on screen (CHAT-TOOL-17).
  if (row.isWriting) return undefined;
  if (row.isQueued) return 'queued';
  if (!row.isRunning) return undefined;
  // Said under the output too: a tail that stands still looks like a stuck command.
  if (row.held) return row.held.state === 'frozen' ? 'frozen' : 'line';
  if (row.hasOutput) return undefined;
  return row.toolName === 'bash' ? 'silent' : 'waiting';
}

const SLEEP_UNIT_MS: Record<string, number> = { '': 1000, s: 1000, m: 60_000, h: 3_600_000 };

/**
 * How long the `sleep` a command OPENS with lasts, in ms; undefined when it
 * opens with anything else. Only the first statement counts: in
 * `sleep 30; echo done` the wait is the command, in `make && sleep 5` it is not
 * where the time goes.
 */

export function leadingSleepMs(command: string | undefined): number | undefined {
  if (!command) return undefined;
  const m = /^\s*sleep\s+(\d+(?:\.\d+)?)([smh]?)(?=\s*(?:$|;|&&|\|\||\n))/.exec(command);
  if (!m) return undefined;
  const ms = Number(m[1]) * SLEEP_UNIT_MS[m[2] ?? '']!;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The time left in whole seconds, rounded up, as a countdown reads: `18 s`, `2 min 05 s`. */
export function formatTimeLeft(ms: number): string {
  return durationText(Math.ceil(ms / 1000) * 1000, { seconds: true });
}

/** What is left of the opening `sleep` after `elapsedMs`; undefined when there is none, or it is over. */
export function sleepLeftMs(command: string | undefined, elapsedMs: number): number | undefined {
  const total = leadingSleepMs(command);
  if (total === undefined) return undefined;
  const left = total - elapsedMs;
  return left > 0 ? left : undefined;
}
