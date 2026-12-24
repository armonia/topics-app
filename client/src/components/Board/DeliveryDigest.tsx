import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { stripMarkdown } from '../../lib/stripMarkdown';

/**
 * The part of a delivery that stays in view: what changes, and the decision.
 * With a question open, or a choice written, the risk stays in view too: nobody answers it unread.
 */
export function DeliveryChange({ summary, asked }: { summary: { change: string; risk: string | null; decision: string | null }; asked: boolean }) {
  const tr = useT();
  return (
    <div data-testid="task-delivery-change" className="space-y-1 break-words text-body-lg leading-5 text-app-text-heading">
      <p>{stripMarkdown(summary.change)}</p>
      {(asked || summary.decision) && summary.risk && (
        <p data-testid="task-delivery-risk"><span className="text-app-text-muted">{tr('board.task.deliveryRisk')}: </span>{stripMarkdown(summary.risk)}</p>
      )}
      {summary.decision && <p data-testid="task-delivery-decision">{stripMarkdown(summary.decision)}</p>}
    </div>
  );
}

/** «Details», closed: the whole delivery and the notes between agents. Nothing is cut, only folded. */
export function DeliveryDetails({ children }: { children: ReactNode }) {
  const tr = useT();
  return (
    <details data-testid="task-delivery-details" className="group rounded border border-app-border-subtle">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2 py-1 text-compact leading-4 text-app-text-muted hover:text-app-text coarse:min-h-11">
        <ChevronRight className="h-3 w-3 shrink-0 group-open:rotate-90" />
        {tr('board.task.deliveryDetails')}
      </summary>
      <div className="space-y-2 px-2 pb-2">{children}</div>
    </details>
  );
}
