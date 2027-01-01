import '../../../lib/i18n-board-words';
/** Who is at work, at the foot of «For you»: who, what at, since when. A turn nothing is heard of says where it runs. */
import { useT } from '../../../hooks/useT';
import type { BoardTask } from '../../../lib/board';
import type { Locale } from '../../../lib/i18n';
import { RowButton } from '../../../ui/primitives/Button';
import type { LiveUsage } from '../constants';
import { WaitAge } from '../ReviewFace';
import { doingNow, useTurnPeek } from './workingNow';

export function WorkingRows({ task, live, locale, onOpen }: { task: BoardTask; live: LiveUsage | undefined; locale: Locale; onOpen: (id: string) => void }) {
  const tr = useT();
  const peek = useTurnPeek(task.id, live, task.updatedAt, !!(task.runComputerName || task.machineId));
  const starting = task.dispatchState === 'starting';
  const elsewhere = task.runComputerName
    ? tr('board.forYou.runsOn', { where: task.runComputerName })
    : task.machineId ? tr('board.forYou.runsElsewhere') : null;
  const doing = starting ? tr('board.forYou.starting') : doingNow(tr, live, peek) || elsewhere || tr('board.forYou.working');
  return (
    <li>
      <RowButton data-testid="for-you-working-row" onClick={() => onOpen(task.id)} className="block w-full rounded-lg px-3 py-1.5 text-left hover:bg-app-hover">
        <span className="block truncate text-body-lg leading-5 text-app-text">{task.text}</span>
        <span className="flex items-baseline gap-2 text-compact leading-4 text-app-text-secondary">
          <span className="min-w-0 flex-1 truncate">{doing}</span>
          {!starting && <WaitAge iso={peek?.since ?? task.inProgressAt} locale={locale} className="shrink-0 tabular-nums" />}
        </span>
      </RowButton>
    </li>
  );
}
