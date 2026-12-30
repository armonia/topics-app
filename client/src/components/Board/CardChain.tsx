import { Check, CirclePause, Link2, Timer } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { ChipButton } from '../../ui/primitives/Chip';
import type { BoardTask, ChainCard } from '../../lib/board';
import { cardWaitLine } from '../../lib/card-chain';
import type { OpenTask } from './constants';
import { ChainEditor } from './ChainEditor';
import '../../lib/i18n-card-words';

/**
 * The chain of one card: what comes before it, what comes after, and the link
 * that holds it. Silent for a card with no chain and nothing to wait for, and
 * for an answer from a server that sends none of it.
 */
export function CardChain({ task, onOpen, editor = true, wait = true }: {
  task: BoardTask; onOpen: OpenTask;
  /** Off where the edit already has a fixed place (the open card's identity row). */
  editor?: boolean;
  /** Off where the card already says where it has got to (its place in Review). */
  wait?: boolean;
}) {
  const tr = useT();
  const locale = useLocale();
  const { blockers = [], blocking = [], waitsOn } = task;
  const linked = blockers.length > 0 || blocking.length > 0;
  if (!linked && !(waitsOn && (wait || waitsOn.holding))) return null;
  // Cards it waits for are already the «before» row: no sentence repeats them.
  const line = wait && waitsOn && waitsOn.kind !== 'cards' ? cardWaitLine(waitsOn, tr, locale) : null;
  const holding = waitsOn?.holding;
  const WaitIcon = waitsOn?.kind === 'time' ? Timer : CirclePause;
  return (
    <div data-testid="card-chain" className="mt-1.5 flex min-w-0 flex-col gap-1 text-compact leading-4 md:text-mini">
      {line && (
        <p data-testid="card-waits-on" data-kind={waitsOn!.kind} className="flex items-start gap-1 text-app-text-muted">
          <WaitIcon className="mt-0.5 h-3 w-3 shrink-0" /> <span className="min-w-0 break-words">{line}</span>
        </p>
      )}
      <ChainRow label={tr('board.chain.before')} testid="card-chain-before" cards={blockers} onOpen={onOpen} />
      <ChainRow label={tr('board.chain.after')} testid="card-chain-after" cards={blocking} onOpen={onOpen} />
      {holding && (
        <ChipButton
          data-testid="card-chain-holding"
          onClick={(e) => { e.stopPropagation(); onOpen(holding.id); }}
          className="flex min-w-0 items-start gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-left text-amber-800 dark:text-amber-300"
        >
          <Link2 className="mt-0.5 h-3 w-3 shrink-0" />
          <span className="min-w-0 break-words">{tr('board.chain.holding', { what: holding.text, why: cardWaitLine(holding, tr, locale) })}</span>
        </ChipButton>
      )}
      {editor && linked && <div><ChainEditor task={task} /></div>}
    </div>
  );
}

function ChainRow({ label, testid, cards, onOpen }: { label: string; testid: string; cards: ChainCard[]; onOpen: OpenTask }) {
  if (!cards.length) return null;
  return (
    <div data-testid={testid} className="flex min-w-0 flex-wrap items-center gap-1">
      <span className="text-app-text-muted">{label}</span>
      {cards.map((card) => (
        <ChipButton
          key={card.id}
          data-done={card.done || undefined}
          title={card.text}
          onClick={(e) => { e.stopPropagation(); onOpen(card.id); }}
          className={`flex min-w-0 max-w-44 items-center gap-1 rounded px-1.5 py-0.5 ${card.done ? 'bg-black/5 text-app-text-muted dark:bg-white/10' : 'bg-black/10 text-app-text-heading dark:bg-white/15'}`}
        >
          {card.done && <Check className="h-3 w-3 shrink-0" />}
          <span className="truncate">{card.text}</span>
        </ChipButton>
      ))}
    </div>
  );
}
