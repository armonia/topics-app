/**
 * The line a live project board shows when it loaded only its most recent
 * closed cards (`BOARD_DONE_LIMIT` in `useBoardFeed`), with the one gesture that
 * loads the rest. Shown only while the closed cards are on screen: with the
 * Done column hidden nothing is missing from what the person sees.
 */
import { useLocale, useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import OLDER_DONE_IT from '../../lib/i18n-older-done-it';
import OLDER_DONE_EN from '../../lib/i18n-older-done-en';
import type { BoardTask } from '../../lib/board';
import { TOOLBAR_CONTROL_H } from './constants';

addCatalogue('it', OLDER_DONE_IT);
addCatalogue('en', OLDER_DONE_EN);

export function OlderDoneNote({ tasks, hidden, onShowAll }: { tasks: readonly BoardTask[]; hidden: number; onShowAll: () => void }) {
  const tr = useT();
  const locale = useLocale();
  if (hidden <= 0) return null;
  const fmt = (n: number) => n.toLocaleString(locale);
  const shown = tasks.reduce((n, t) => (t.status === 'done' ? n + 1 : n), 0);
  return (
    <div data-testid="board-older-done" className="flex shrink-0 items-center gap-2 px-3 py-1 text-compact text-app-text-secondary">
      <span className="min-w-0 truncate">{tr('board.olderDone.note', { shown: fmt(shown), hidden: fmt(hidden) })}</span>
      <button
        type="button" data-testid="board-older-done-show" onClick={onShowAll}
        className={`${TOOLBAR_CONTROL_H} shrink-0 rounded px-2 text-primary hover:bg-black/5 dark:hover:bg-white/5`}
      >
        {tr('board.olderDone.show')}
      </button>
    </div>
  );
}
