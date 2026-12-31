/**
 * One automation in the list, whatever runs it: its name with when it starts
 * and who does it, how the last round went, the last 24 hours, the next round
 * and the switch. It opens in place on everything else.
 */
import { Bot, CircleX, Copy, Hand, ListChecks, Monitor, PanelRight, Play, Power, PowerOff, SquareKanban, Terminal, Trash2, type LucideIcon } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { AutomationItem, ItemKind } from '../../lib/automationList';
import { failStreak } from '../../lib/automations';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { jobAuthor } from '../../lib/scheduledJobs';
import { STATUS_INK } from '../../lib/statusVisual';
import { RowButton } from '../../ui/primitives/Button';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { Switch } from '../Shared/Switch';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { ProjectMark } from './AutomationMarks';
import { DayStrip } from './DayStrip';
import { useItemWhen } from './itemWords';
import { RunStatus } from './JobPanel';
import type { ItemActions } from './useItemActions';
import { lastRunWords, nextRunWords, type Clock } from './automationsUi';
import { FoldArrow } from '../../ui/primitives/FoldArrow';

const KIND_ICON: Record<ItemKind, LucideIcon> = { agent: Bot, card: SquareKanban, command: Terminal, workflow: ListChecks, app: Monitor };

function Outcome({ item, clock, ran }: { item: AutomationItem; clock: Clock; ran: boolean }) {
  const tr = useT();
  if (ran) return <span className="text-primary">{tr('auto.cmd.ranNow')}</span>;
  if (item.running && !item.job?.asks) return <span className={`inline-flex items-center gap-1.5 ${STATUS_INK.working}`}><SparkLoader size={10} activity="tool" />{tr('ag.running')}</span>;
  if (item.job?.asks) return <span className={WARNING_TEXT} data-testid="sj-asking">{tr('sj.stoppedAt', { n: item.job.asks.step + 1 })}</span>;
  if (item.level === 'te') return <span className={WARNING_TEXT} data-testid={item.job?.waitsForSwitchOn ? 'sj-waits' : undefined}>{tr('ag.waitsYou')}</span>;
  if (item.hub) {
    const streak = failStreak(item.hub);
    if (item.level === 'rotto') return <span className={DANGER_TEXT}>{streak > 1 ? tr('ag.failedTimes', { n: streak }) : lastRunWords(item.hub, clock, tr)}</span>;
    return <span className={item.hub.last.outcome === 'error' ? DANGER_TEXT : undefined}>{lastRunWords(item.hub, clock, tr)}</span>;
  }
  if (item.job?.shadow) return <>{tr('sj.status.would_run')}</>;
  const last = item.job?.lastRun;
  return last ? <><RunStatus run={last} />{last.startedAt && ` ${clock.dayTime(Date.parse(last.startedAt))}`}</> : <>{tr('sj.neverRan')}</>;
}

export function AutomationItemRow({ item, open, now, clock, ran, brake, actions, onToggle, children }: {
  item: AutomationItem; open: boolean; now: number; clock: Clock; ran: boolean; brake: string | null; actions: ItemActions; onToggle(): void; children: React.ReactNode;
}) {
  const tr = useT();
  const when = useItemWhen();
  const copy = useCopyWithToast();
  const Icon = KIND_ICON[item.kind];
  const Lead = item.level === 'rotto' ? CircleX : item.level === 'te' ? Hand : Icon;
  const tone = item.level === 'rotto' ? DANGER_TEXT : item.level === 'te' ? WARNING_TEXT : 'text-app-text-secondary';
  const blocked = actions.blocked(item);
  const held = actions.held(item);
  const startedAlone = item.job?.enabled && item.job.flagged ? tr('sj.flagged', { reason: item.job.flagged.reason }) : null;
  const note = brake ?? held ?? (item.twice ? tr('auto.twice') : startedAlone ?? item.hub?.warn ?? null);
  const who = item.agent ?? (item.job ? tr(`sj.action.${item.job.action.kind}`) : item.hub?.where ?? null);
  const author = item.job ? jobAuthor(item.job.createdBy) : null;
  const next = item.unknown ? tr('auto.unknown') : !item.enabled ? tr('auto.off') : item.hub ? nextRunWords(item.hub, now, clock) : item.next !== null ? clock.dayTime(item.next) : tr('sj.noNext');
  const menu = useObjectMenu({
    label: item.title,
    testId: 'automation-row-menu',
    items: [
      { id: 'details', label: tr('objectMenu.details'), icon: PanelRight, run: onToggle },
      blocked !== 'readOnly' && { id: 'run', label: tr('auto.cmd.run'), icon: Play, disabled: blocked === 'off', run: () => actions.run(item), separated: true },
      blocked !== 'readOnly' && (item.enabled
        ? { id: 'disable', label: tr('objectMenu.disable'), icon: PowerOff, disabled: blocked === 'off', run: () => actions.enable(item, false) }
        : { id: 'enable', label: tr('objectMenu.enable'), icon: Power, disabled: blocked === 'off', run: () => actions.enable(item, true) }),
      { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(item.title), separated: true },
      blocked !== 'readOnly' && { id: 'remove', label: tr('auto.cmd.remove'), icon: Trash2, danger: true, disabled: blocked === 'off', run: () => actions.remove(item), separated: true },
    ],
  });
  return (
    <li
      {...menu.target}
      data-testid="automation-row" data-key={item.id} data-kind={item.kind} data-enabled={item.unknown ? 'unknown' : item.enabled} data-level={item.level} data-waits={item.job?.waitsForSwitchOn || undefined} data-open={open}
      className="border-b border-app-border-subtle last:border-b-0"
    >
      <div className={`flex items-center gap-2 pr-3 transition-colors ${open ? 'bg-app-hover' : 'hover:bg-app-hover'}`}>
        <RowButton
          data-automation-head aria-expanded={open} aria-keyshortcuts="p" onClick={onToggle}
          onKeyDown={(e) => { if (e.key === 'p' && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); onToggle(); } }}
          className="grid min-h-13 min-w-0 flex-1 hover:bg-transparent! grid-cols-[auto_auto_minmax(0,1fr)_150px_140px_88px] items-center gap-x-3 py-2 pl-3 text-compact @max-3xl:grid-cols-[auto_auto_minmax(0,1fr)_auto]"
        >
          <FoldArrow open={open} className="-mr-1 text-app-text-muted" />
          <Lead size={16} className={tone} aria-hidden="true" />
          <span className="min-w-0">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-app-text" data-testid="automation-name"><ProjectMark project={item.hub?.project ?? null} /><span className="truncate">{item.title}</span></span>
            <span className="block truncate text-mini text-app-text-secondary first-letter:uppercase">
              <span data-testid="automation-when">{[when(item), who].filter(Boolean).join(' · ')}</span>
              {author && <> · <span data-testid="sj-author" data-author={author.kind}>{tr(`sj.by.${author.kind}`, { name: author.name }).trim()}</span></>}
            </span>
            {note && <span className={`block text-mini ${held || startedAlone ? '' : 'truncate'} ${brake ? 'text-primary' : WARNING_TEXT}`} data-testid={brake ? 'automation-brake' : 'automation-warn'}>{note}</span>}
            <span className="hidden text-mini text-app-text-secondary first-letter:uppercase @max-3xl:block" aria-hidden="true"><Outcome item={item} clock={clock} ran={ran} /></span>
          </span>
          <span className="truncate text-mini text-app-text-secondary first-letter:uppercase @max-3xl:sr-only" data-testid="automation-last" data-status={item.job?.lastRun?.status ?? item.hub?.last.outcome ?? 'none'}><Outcome item={item} clock={clock} ran={ran} /></span>
          <span className="@max-3xl:hidden">{item.day.length > 0 && <DayStrip item={item} now={now} />}</span>
          <span className="truncate text-right text-mini tabular-nums text-app-text-secondary first-letter:uppercase" data-testid="automation-next">{next}</span>
        </RowButton>
        {blocked === 'readOnly'
          ? <span className="w-8 flex-none text-center text-app-text-muted" data-testid="automation-readonly" title={tr('auto.readOnly')}>·<span className="sr-only">{tr('auto.readOnly')}</span></span>
          : <Switch checked={item.enabled} mixed={item.unknown} disabled={blocked === 'off'} label={tr('auto.cmd.toggle', { title: item.title })} testId="automation-toggle" onChange={(on) => actions.enable(item, on)} />}
      </div>
      {open && <div className="px-3 pb-3 pl-10 pt-2 @max-3xl:pl-3" data-testid="automation-open">{children}</div>}
      {menu.menu}
    </li>
  );
}
