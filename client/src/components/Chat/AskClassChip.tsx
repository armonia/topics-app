/**
 * Why a question is the person's call, next to the question itself: the class
 * the agent declared when it asked. Nothing for a question with none (rows
 * written before the class, the built-in SDK tool, permission panels).
 */
import { useT } from '../../hooks/useT';
import { Chip } from '../../ui/primitives/Chip';
import type { PersonAskClass } from '../../../../shared/ask-class';

export function AskClassChip({ askClass, className }: { askClass?: PersonAskClass; className?: string }) {
  const tr = useT();
  if (!askClass) return null;
  return (
    <span data-testid="ask-class" data-ask-class={askClass} className="inline-flex shrink-0">
      <Chip className={className} title={tr('askClass.title')}>{tr(`askClass.${askClass}`)}</Chip>
    </span>
  );
}
