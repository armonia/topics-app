import { useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import { formatDurationMs } from './toolGrouping';
import { formatTimeLeft, sleepLeftMs, type ShellPhase } from './silentShell';
import { startVisibleInterval } from '../../state/documentVisibility';

/** The sentence of each phase, with its time and before there is one. */
const WORDS = {
  queued: ['tool.shell.queued', 'tool.shell.queued'],
  line: ['tool.shell.line', 'tool.shell.lineNow'],
  frozen: ['tool.shell.frozen', 'tool.shell.frozenNow'],
  silent: ['tool.shell.silent', 'tool.shell.silentNow'],
  waiting: ['tool.shell.waiting', 'tool.shell.waitingNow'],
} as const;

/**
 * An open command row with nothing to show says what is happening, in words and
 * with how long it has lasted (CHAT-TOOL-13, CHAT-TOOL-16), and for a command
 * that opens with `sleep N` how much of the wait is left. There from the first
 * frame, without the time until there is a whole second to say: the box is never
 * empty, and a row that carries no start time still says its state.
 */
export function SilentShellStatus({ phase, since, command }: { phase: ShellPhase; since?: number; command: string }) {
  const tr = useT();
  // Elapsed lives in state and is advanced by the interval: render stays pure.
  const [ms, setMs] = useState(0);
  useEffect(() => {
    if (since === undefined) return;
    const update = () => setMs(Date.now() - since);
    update();
    return startVisibleInterval(update, 1000);
  }, [since]);
  const [timed, untimed] = WORDS[phase];
  const running = phase === 'silent' || phase === 'waiting';
  const left = running && since !== undefined ? sleepLeftMs(command, ms) : undefined;
  return (
    <div data-testid="shell-silent-status" data-phase={phase} className="mt-1 text-mini text-app-text-muted tabular-nums">
      {since !== undefined && ms >= 1000 ? tr(timed, { elapsed: formatDurationMs(ms) }) : tr(untimed)}
      {left !== undefined && (
        <span data-testid="shell-sleep-countdown">{tr('tool.shell.sleepLeft', { left: formatTimeLeft(left) })}</span>
      )}
    </div>
  );
}
