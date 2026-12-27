import type { CardWait } from './board';
import type { useT } from '../hooks/useT';

type Translate = ReturnType<typeof useT>;

const PERSON_WHY = ['review', 'question', 'parked', 'attempts', 'failed', 'stopped', 'assignee', 'elsewhere', 'no_project', 'auto_dispatch_off'] as const;

/** One sentence for what a still card waits for. */
export function cardWaitLine(wait: CardWait, tr: Translate, locale: string): string {
  if (wait.kind === 'time') {
    const when = wait.until ? new Date(wait.until).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) : wait.detail ?? '';
    return wait.why === 'ci' ? tr('board.chain.waits.ci', { when }) : tr('board.chain.waits.time', { when });
  }
  if (wait.kind === 'proposal') {
    if (wait.why === 'delivery') return tr('board.chain.waits.delivery');
    return wait.detail ? tr('board.chain.waits.proposal', { ref: wait.detail }) : tr('board.chain.waits.landing');
  }
  if (wait.kind === 'cards') {
    return wait.why === 'step' ? tr('board.chain.waits.step') : tr('board.chain.waits.cards', { n: wait.cards?.length ?? 0 });
  }
  if (wait.kind === 'work') return tr('board.chain.waits.work');
  const why = PERSON_WHY.find((known) => known === wait.why) ?? 'question';
  return tr(`board.chain.waits.${why}`);
}
