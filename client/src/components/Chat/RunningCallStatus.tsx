/**
 * What the open card of a call still working says in words when it is not a
 * command (CHAT-TOOL-20): for how long it has been running, and either that no
 * answer has come yet or how much of a page has. One line that keeps its place;
 * what the tool itself says of its progress is above it.
 */
import { useT } from '../../hooks/useT';
import { formatBytes } from './clampBody';
import { formatDurationMs } from './toolGrouping';
import { useElapsedMs } from './useElapsedMs';
import '../../lib/i18n-live-words';

export function RunningCallStatus({ since, received, hasProgress }: { since?: number; received?: number; hasProgress: boolean }) {
  const tr = useT();
  const ms = useElapsedMs(since);
  const running = ms >= 1000 ? tr('tool.call.running', { elapsed: formatDurationMs(ms) }) : tr('tool.call.runningNow');
  const said = received !== undefined ? tr('tool.call.received', { size: formatBytes(received) }) : hasProgress ? null : tr('tool.call.noAnswer');
  return (
    <div data-testid="call-running-status" className="mt-1 text-mini text-app-text-muted tabular-nums">
      {said ? `${running}, ${said}` : running}
    </div>
  );
}
