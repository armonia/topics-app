/** The late wake of a provider hold: its results are already above, written when they came. A service line, not a message. */
import { useT } from '../../hooks/useT';
import type { SubagentResultBlock } from './machineRow';

export function ShownResultsLine({ messageId, block }: { messageId?: string; block: SubagentResultBlock }) {
  const tr = useT();
  return (
    <div data-testid="subagent-results-shown" data-message-id={messageId} className="my-1 px-2 text-mini text-app-text-tertiary">
      {tr('chat.subagent.shownAfterHold', { names: block.results.map((r) => r.name).join(', ') })}
    </div>
  );
}
