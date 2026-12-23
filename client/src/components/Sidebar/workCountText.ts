import type { useT } from '../../hooks/useT';
import type { WorkCount } from '../../lib/boardTabCounts';

/** What a number says in words: its tooltip, and its part of the name of the button around it. */
export function workCountText(tr: ReturnType<typeof useT>, { kind, n }: WorkCount): string {
  return tr(kind === 'needsYou' ? 'attention.board.waiting' : kind === 'working' ? 'board.counts.working' : 'board.counts.pending', { n });
}
