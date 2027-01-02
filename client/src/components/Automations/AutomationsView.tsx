/**
 * AUTOMATIONS: one list of everything that starts on its own, in three
 * sections: what needs a look, what starts next, what is off (or by project,
 * agent, purpose, engine). A row opens in place on why it is stopped, its
 * steps, its rounds, how it is made and its commands. The usage hub's jobs,
 * Topics' own and the computer's apps are rows of the same kind
 * (`lib/automationList`).
 *
 * The keyboard: j/k or the arrows move between rows, «p» opens one, «/» goes to
 * the search, Esc closes the open row and gives the focus back to it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, ChevronDown, ChevronUp, CloudOff, Folder, Monitor, Plus, Search } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { groupItems, matchesItem, needsLook, saysJobError, type AutomationItem, type ItemFilter, type ItemGrouping } from '../../lib/automationList';
import { AUTOMATION_TARGET_EVENT, peekAutomationTarget, settleAutomationTarget } from '../../state/automationTarget';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { LoadingState } from '../../ui/primitives/States';
import { joinSources } from '../../lib/readState';
import { Segmented } from '../Shared/Segmented';
import { Select } from '../Shared/Select';
import { ActionNotices } from '../Agents/ActionNotices';
import type { AgentsPageData } from '../Agents/useAgentsPage';
import { AutomationDetail } from './AutomationDetail';
import { AutomationItemRow } from './AutomationItemRow';
import { HubState, SourcesFooter } from './AutomationsHead';
import { JobForm } from './JobForm';
import { JobPanel } from './JobPanel';
import { ProjectLinksPanel } from './ProjectLinksPanel';
import { useProjectLinks } from './useProjectLinks';
import { TopicsCheckRow } from './TopicsCheckRow';
import { emptyDraft } from './scheduledJobForm';
import { useItemActions } from './useItemActions';
import { useAutomationsKeys } from './useAutomationsKeys';
import type { AutomationsData } from './useAutomationsData';
import { BOX, type Clock } from './automationsUi';

const GROUPINGS: ItemGrouping[] = ['state', 'project', 'agent', 'area', 'system'];
/** A group longer than this folds what is fine; what needs a look is always out. */
const FOLD_OVER = 7;
const FOLD_TO = 5;

/** The rows of some automations, opening in place: the list here, and what one agent does on its own. */
export function AutomationRows({ items, page, openId, onOpen }: { items: AutomationItem[]; page: AgentsPageData; openId: string | null; onOpen(id: string | null): void }) {
  const actions = useItemActions(page);
  const { hub, jobs, now, clock } = page;
  return (
    <ul className={`m-0 list-none p-0 ${BOX}`} data-testid="automation-table">
      {items.map((item) => {
        const row = item.hub;
        return (
          <AutomationItemRow
            key={item.id} item={item} open={openId === item.id} now={now} clock={clock} actions={actions}
            ran={actions.ranAt(item) > now - 60_000} brake={row ? hub.model?.brakes[row.key]?.text ?? null : null}
            onToggle={() => onOpen(openId === item.id ? null : item.id)}
          >
            {row && (
              <AutomationDetail
                row={row} now={now} clock={clock} hubDown={hub.hubDown} fixing={hub.fixing.has(row.key)} brake={hub.model?.brakes[row.key]?.text ?? null}
                feedback={hub.feedback} undo={hub.undo} fix={hub.fix}
                commands={!item.job && row.jobId !== null ? { off: actions.blocked(item) !== null, run: () => actions.run(item), remove: () => actions.remove(item) } : null}
              />
            )}
            {item.job && <JobPanel job={item.job} data={jobs} held={actions.held(item)} onRemoved={() => onOpen(null)} />}
          </AutomationItemRow>
        );
      })}
    </ul>
  );
}

export function AutomationsView({ page }: { page: AgentsPageData }) {
  const tr = useT();
  const { hub, jobs, items, clock, check, hubPresent } = page;
  const ref = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [filter, setFilter] = useState<ItemFilter>('all');
  const [grouping, setGrouping] = useState<ItemGrouping>('state');
  const [query, setQuery] = useState('');
  const [making, setMaking] = useState(false);
  const links = useProjectLinks();
  const [picking, setPicking] = useState(false);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  // A link of the hub (`#automations/<key>`) opens the list on that automation.
  const [asked, setOpenId] = useState<string | null>(() => peekAutomationTarget());
  // The bell names a job; a job the hub also knows is listed under the hub's key.
  const openId = items.find((item) => asked === `job:${item.job?.id ?? item.hub?.jobId}`)?.id ?? asked;
  useEffect(() => {
    const onTarget = () => {
      const key = peekAutomationTarget();
      if (!key) return;
      setFilter('all'); setQuery(''); setOpenId(key);
    };
    window.addEventListener(AUTOMATION_TARGET_EVENT, onTarget);
    return () => window.removeEventListener(AUTOMATION_TARGET_EVENT, onTarget);
  }, []);
  const opened = openId !== null && items.some((item) => item.id === openId);
  useEffect(() => {
    if (!opened || peekAutomationTarget() !== asked) return;
    settleAutomationTarget(asked!);
    ref.current?.querySelector(`[data-key="${CSS.escape(openId!)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [opened, openId, asked]);
  const close = useCallback(() => {
    const key = openId;
    setOpenId(null);
    if (key) requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"] [data-automation-head]`)?.focus());
  }, [openId]);
  useAutomationsKeys(ref, { open: openId !== null, close, search: searchRef, clearSearch: () => setQuery('') });

  const groups = useMemo(() => groupItems(items.filter((item) => matchesItem(item, filter, query, tr(`auto.system.${item.system}`))), grouping), [items, filter, query, grouping, tr]);
  const { state: read } = joinSources([page.sources.hub, page.sources.jobs]);
  const groupName = (id: string, name: string | null) => name ?? (id.startsWith('area:') ? tr(`auto.area.${id.slice(5)}`) : id.startsWith('system:') ? tr(`auto.system.${id.slice(7)}`) : tr(`ag.group.${id}`));
  // The «No project» heading carries the choice when it is on screen: a bar above it would say the same number twice.
  const pickInGroup = links.byHand && grouping === 'project' && groups.some((group) => group.id === 'none');
  const linked = () => { void jobs.reload(); };
  const newButton = <Button icon={Plus} variant="primary" testId="sj-new" className="coarse:min-h-11" onClick={making ? false : () => setMaking(true)}>{tr('ag.newAutomation')}</Button>;

  return (
    <div ref={ref} data-testid="automations-pane">
      <div className="flex items-center gap-3">
        <h1 className="m-0 flex-1 text-headline font-semibold text-app-text">{tr('automations.open')}</h1>
        {newButton}
      </div>
      {hub.hubDown && <HubDownBand data={hub} clock={clock} />}
      <ActionNotices page={page} jobError={!making && !saysJobError(items, openId)} />
      {jobs.failing && (
        <div role="alert" className="mt-2.5 flex min-h-7 items-center gap-1.5 rounded bg-app-hover py-1 pl-2.5 pr-1 text-compact text-app-text-secondary" data-testid="sj-failing">
          <span className="min-w-0 flex-1">{tr('sj.failing')}</span>
          <Button variant="ghost" size="compact" className="coarse:min-h-11" testId="sj-read-again" onClick={() => { void jobs.reload(); }}>{tr('common.retry')}</Button>
        </div>
      )}
      {making && <div className="mt-4"><JobForm initial={emptyDraft()} id={null} data={jobs} onDone={() => setMaking(false)} /></div>}
      {(items.length > 0 || query !== '') && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <TextField type="search" icon={Search} inputRef={searchRef} value={query} onChange={setQuery} placeholder={tr('auto.search')} ariaLabel={tr('auto.search')} testId="automations-search" className="w-60 @max-3xl:w-full" />
          <Segmented<ItemFilter>
            value={filter} ariaLabel={tr('ag.filter')} testId="automations-filter" onChange={setFilter}
            options={[
              { value: 'all', label: tr('ag.filter.all', { n: items.length }) },
              { value: 'look', label: tr('ag.filter.look', { n: items.filter(needsLook).length }) },
              { value: 'off', label: tr('ag.filter.off', { n: items.filter((item) => !item.enabled).length }) },
            ]}
          />
          <span className="ml-auto @max-3xl:ml-0">
            <Select<ItemGrouping> value={grouping} ariaLabel={tr('ag.groupBy')} testId="automations-grouping" align="right" onChange={setGrouping} options={GROUPINGS.map((value) => ({ value, label: tr(`ag.groupBy.${value}`) }))} />
          </span>
        </div>
      )}
      {!pickInGroup && <div className="mt-3"><ProjectLinksPanel links={links} query={query} onLinked={linked} /></div>}
      {read === 'reading' && <div className="mt-4 rounded border border-app-border bg-surface" data-testid="automations-reading"><LoadingState compact lines={items.length > 0 ? 0 : 3} title={tr('freshness.reading')} /></div>}
      {/* A source that did not answer has said so above: «no automation» would be a guess. */}
      {read === 'ok' && items.length === 0 && !making && <p className="mt-4 text-compact text-app-text-secondary" data-testid="automations-none">{tr('ag.noAutomations')}</p>}
      {items.length > 0 && groups.length === 0 && (
        <p className="mt-4 text-compact text-app-text-secondary" data-testid="automations-empty">{query.trim() ? tr('auto.emptyQuery', { q: query.trim() }) : tr('auto.empty')}</p>
      )}
      {hub.gatewayDown && hubPresent && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-mini text-app-text-secondary">
          <p className="m-0" data-testid="automations-gateway-down">{tr('auto.gatewayOff')}</p>
          <Button variant="outline" size="compact" className="coarse:min-h-11" testId="automations-gateway-retry" onClick={() => { void hub.retry(); }}>{tr('auto.retry')}</Button>
        </div>
      )}
      {groups.map((group) => {
        const all = query.trim() !== '' || filter !== 'all' || group.items.length <= FOLD_OVER || unfolded.has(group.id);
        const out = all ? group.items : group.items.filter((item, i) => i < FOLD_TO || needsLook(item) || item.running || item.id === openId);
        const rest = group.items.length - out.length;
        const Icon = group.id === 'computer' ? Monitor : group.id === 'once' ? CalendarClock : group.id !== 'none' && grouping === 'project' ? Folder : null;
        return (
          <section key={group.id} data-testid="automations-group" data-group={group.id} className="mt-5">
            <h2 className="m-0 mb-2 flex items-center gap-2 text-body font-semibold text-app-text">
              {Icon && <Icon size={15} className="text-app-text-secondary" aria-hidden="true" />}
              {groupName(group.id, group.name)}<span className="font-normal tabular-nums text-app-text-muted">{group.items.length}</span>
              {group.id.startsWith('system:') && group.id !== 'system:topics' && <span className="ml-auto truncate text-mini font-normal text-app-text-muted @max-3xl:hidden">{tr(`auto.systemNote.${group.id.slice(7)}`)}</span>}
              {pickInGroup && group.id === 'none' && <Button size="compact" className="ml-auto coarse:min-h-11" expanded={picking} testId="pl-open" onClick={() => setPicking((v) => !v)}>{tr(picking ? 'pl.close' : 'pl.choose')}</Button>}
            </h2>
            {pickInGroup && picking && group.id === 'none' && <ProjectLinksPanel inGroup links={links} query={query} onLinked={linked} />}
            <AutomationRows items={out} page={page} openId={openId} onOpen={setOpenId} />
            {(rest > 0 || unfolded.has(group.id)) && (
              <Button variant="outline" icon={rest > 0 ? ChevronDown : ChevronUp} testId="automations-more" className="mt-2 coarse:min-h-11" expanded={rest === 0} onClick={() => setUnfolded((prev) => { const next = new Set(prev); if (!next.delete(group.id)) next.add(group.id); return next; })}>
                {rest > 0 ? tr('ag.more', { n: rest }) : tr('auto.less')}
              </Button>
            )}
          </section>
        );
      })}
      {check && <TopicsCheckRow check={check} />}
      {hubPresent && <HubState data={hub} />}
      <SourcesFooter data={hub} clock={clock} />
    </div>
  );
}

function HubDownBand({ data, clock }: { data: AutomationsData; clock: Clock }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  return (
    <div role="status" data-testid="automations-hub-down" className="mt-2.5 flex min-h-7 items-center gap-1.5 rounded bg-app-hover py-1 pl-2.5 pr-1 text-compact text-app-text-secondary">
      <CloudOff size={14} className="flex-none" aria-hidden="true" />
      <span className="min-w-0 flex-1 tabular-nums">{data.readAt === null ? tr('auto.hubDownNever') : tr('auto.hubDown', { time: clock.time(data.readAt) })}</span>
      <Button variant="ghost" size="compact" onClick={busy ? false : () => { setBusy(true); void data.retry().finally(() => setBusy(false)); }}>{tr('auto.retry')}</Button>
    </div>
  );
}

