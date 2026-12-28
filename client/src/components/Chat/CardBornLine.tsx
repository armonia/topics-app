/**
 * The service line for a request that became a card
 * (server/services/card-origin-notice.ts): the title and the link, no bubble.
 * It sits under the report of the turn that opened the card and must not read
 * as the chat's answer.
 */
import { SquareKanban } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { DeepLinkAnchor } from '../ChatMarkdown';
import type { CardBornBlock } from './machineRow';

export function CardBornLine({ card }: { card: CardBornBlock }) {
  const tr = useT();
  return (
    <div data-testid="card-born-row" className="my-1 flex items-center justify-center gap-1.5 px-2 text-mini text-app-text-muted">
      <SquareKanban size={11} className="flex-shrink-0" />
      <span className="min-w-0 break-words text-center">
        {tr('chat.cardBorn.line', { title: card.title })}{' '}
        {/* The app's own link: a bare `target="_blank"` does nothing in the Mac app, this one opens the card in the board drawer. */}
        <DeepLinkAnchor href={`/task/${encodeURIComponent(card.taskId)}`}>{tr('chat.taskCard.open')}</DeepLinkAnchor>
      </span>
    </div>
  );
}
