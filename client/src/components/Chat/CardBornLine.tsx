/**
 * The service line for a request that became a card
 * (server/services/card-origin-notice.ts): the title and the link, no bubble.
 * It sits under the report of the turn that opened the card and must not read
 * as the chat's answer.
 */
import { SquareKanban } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { CardBornBlock } from './machineRow';

export function CardBornLine({ card }: { card: CardBornBlock }) {
  const tr = useT();
  return (
    <div data-testid="card-born-row" className="my-1 flex items-center justify-center gap-1.5 px-2 text-mini text-app-text-muted">
      <SquareKanban size={11} className="flex-shrink-0" />
      <span className="min-w-0 break-words text-center">
        {tr('chat.cardBorn.line', { title: card.title })}{' '}
        {/* The link opens the card in the board drawer (BootDeepLinkResolver: /task/<id>). */}
        <a href={`/task/${encodeURIComponent(card.taskId)}`} target="_blank" rel="noreferrer" className="text-primary hover:underline">
          {tr('chat.taskCard.open')}
        </a>
      </span>
    </div>
  );
}
