/**
 * The end of a text still arriving: at most `RUNNING_TAIL_LINES` rows, one line
 * each. Past that the box keeps its height, so what grows never moves what the
 * person is reading (CHAT-TOOL-08). One shape for a command's output and for a
 * file being written (CHAT-TOOL-19).
 *
 * `reserve` holds the room of all the rows from the start; with no text yet it is
 * only room, with no box drawn around nothing.
 */
import { useT } from '../../hooks/useT';
import { liveShellTail, RUNNING_TAIL_LINES } from './runningShellTail';

export function RunningTail({ text, testId = 'shell-running-tail', moreAbove = true, reserve = false }: { text: string; testId?: string; moreAbove?: boolean; reserve?: boolean }) {
  const tr = useT();
  const { lines, hiddenAbove } = text ? liveShellTail(text) : { lines: [], hiddenAbove: false };
  const spare = reserve ? RUNNING_TAIL_LINES - lines.length : 0;
  return (
    <div data-testid={testId}>
      {moreAbove && hiddenAbove && <div className="text-mini text-app-text-muted mb-0.5">{tr('tool.runningTail.more')}</div>}
      <div className={`text-mini font-mono text-app-text-secondary bg-app-hover/40 rounded px-2 py-1.5 ${lines.length ? '' : 'invisible'}`}>
        {lines.map((line, i) => (
          <div key={i} data-testid={`${testId}-line`} className="overflow-hidden text-ellipsis whitespace-pre">{line || '\u00a0'}</div>
        ))}
        {Array.from({ length: spare }, (_, i) => <div key={`spare-${i}`} aria-hidden>{'\u00a0'}</div>)}
      </div>
    </div>
  );
}
