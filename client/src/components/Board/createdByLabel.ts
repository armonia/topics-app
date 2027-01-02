import type { BoardTask } from '../../lib/board';
import '../../lib/i18n-card-words';

/** The translator the card already has: key plus params in, a sentence out. */
type Translate = (key: string, params?: Record<string, string | number>) => string;

/** What a card still open lacks to finish by itself, said on the card: a finger has no tooltip. */
export function incompleteChip(
  task: Pick<BoardTask, 'createdMissing' | 'status'>,
  tr: Translate,
): { label: string; title: string } | null {
  if (task.status === 'done' || !task.createdMissing?.length) return null;
  const names = task.createdMissing.map((g) => tr(`board.card.missing.${g}`)).join(', ');
  return { label: tr('board.card.missing', { missing: names }), title: tr('board.card.incompleteTitle', { missing: names }) };
}
