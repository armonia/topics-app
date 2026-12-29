import { useT } from '../../hooks/useT';
import { formatTurnElapsed } from '../../state/turnClock';
import { formatTimeLeft, sleepLeftMs, type ShellPhase } from './silentShell';
import { useElapsedMs } from './useElapsedMs';
import '../../lib/i18n-live-words';

/** The sentence of each phase, with its time and before there is one. How long a command has been running is on the row, once. */
const WORDS = {
  queued: ['tool.shell.queued', 'tool.shell.queued'],
  line: ['tool.shell.line', 'tool.shell.lineNow'],
  frozen: ['tool.shell.frozen', 'tool.shell.frozenNow'],
  silent: ['tool.shell.silent', 'tool.shell.silent'],
  waiting: ['tool.shell.waiting', 'tool.shell.waiting'],
} as const;

/**
 * An open command row with nothing to show says what is happening, in words, a
 * stop with how long it has lasted (CHAT-TOOL-13, CHAT-TOOL-16), and for a command
 * that opens with `sleep N` how much of the wait is left. There from the first
 * frame, without the time until there is a whole second to say: the box is never
 * empty, and a row that carries no start time still says its state.
 */
export function SilentShellStatus({ phase, since, command }: { phase: ShellPhase; since?: number; command: string }) {
  const tr = useT();
  const ms = useElapsedMs(since);
  const [timed, untimed] = WORDS[phase];
  const running = phase === 'silent' || phase === 'waiting';
  const left = running && since !== undefined ? sleepLeftMs(command, ms) : undefined;
  return (
    <div data-testid="shell-silent-status" data-phase={phase} className="mt-1 text-mini text-app-text-muted tabular-nums">
      {since !== undefined && ms >= 1000 ? tr(timed, { elapsed: formatTurnElapsed(ms) }) : tr(untimed)}
      {left !== undefined && (
        <span data-testid="shell-sleep-countdown">{tr('tool.shell.sleepLeft', { left: formatTimeLeft(left) })}</span>
      )}
    </div>
  );
}
