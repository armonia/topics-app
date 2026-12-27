/**
 * NOW: four questions, one box each. What waits for you, what is stopped or
 * broken, who is at work, what starts next. Every row opens the thing itself or
 * carries the one command that answers it.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { CircleX, Clock3, Hand, HeartPulse, Pause, Plug, Repeat, TriangleAlert } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { upNext, needsLook, type AutomationItem } from '../../lib/automationList';
import { silentSources } from '../../lib/automationsHead';
import { openAgentsJobs } from '../../lib/agentsJobsLink';
import type { JobRow } from '../../lib/agentsJobs';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { joinSources, type ReadSource } from '../../lib/readState';
import { useAgentsJobsView } from '../../state/agentsJobsView';
import { openAutomation, takeCalendarTarget, AUTOMATION_TARGET_EVENT } from '../../state/automationTarget';
import { Button, RowButton } from '../../ui/primitives/Button';
import { AutomationsCalendar } from '../Automations/AutomationsCalendar';
import { useItemActions } from '../Automations/useItemActions';
import { sentence, useItemWhen } from '../Automations/itemWords';
import { lastRunWords } from '../Automations/automationsUi';
import { NotRead, ReadRetry } from '../Shared/NotRead';
import { AgentMeter } from '../Board/WorkMeter';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { jobRowTitle, openJobRow } from '../Sidebar/jobRowWords';
import { healthSentence } from '../System/healthSentence';
import { healthTarget, openSystemPlace } from '../System/systemNav';
import { openHealthTarget } from '../System/openHealthTarget';
import { ActionNotices } from './ActionNotices';
import { ActivityList } from './ActivityList';
import { ChannelMark } from './ChannelMark';
import { useAgentsHealth } from './useAgentsHealth';
import type { AgentsPageData } from './useAgentsPage';
import { useAgo } from './useAgo';

const DAY = 86_400_000;
/** What starts next: today, and at least this many when the day is almost over. */
const NEXT_MIN = 8;

/** `source`: everything the box draws from. It says «nothing» only once all of it was read. */
function Box({ title, count, testId, action, empty, source, children }: { title: string; count: number; testId: string; action?: ReactNode; empty: string; source: ReadSource; children: ReactNode }) {
  const tr = useT();
  const body = count > 0 ? (
    <ul className="m-0 list-none p-0">
      {children}
      {source.state === 'failed' && (
        <li data-testid="now-partial" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-app-border-subtle px-3 py-2 text-compact text-app-text-secondary">
          <span className="min-w-0 flex-1 basis-40">{tr('ag.now.partial')}</span><ReadRetry source={source} testId="now-read-again" />
        </li>
      )}
    </ul>
  ) : source.state !== 'ok' ? <NotRead source={source} testId="now-read-again" />
    : <p className="m-0 px-3 py-3 text-compact text-app-text-secondary">{empty}</p>;
  return (
    <section data-testid={testId} data-count={count} data-read={source.state} className="min-w-0">
      <div className="mb-2 flex min-h-7 items-center gap-2">
        <h2 className="m-0 text-body font-semibold text-app-text">{title}</h2>
        {count > 0 && <span className="tabular-nums text-app-text-muted">{count}</span>}
        <span className="ml-auto">{action}</span>
      </div>
      <div className="overflow-hidden rounded border border-app-border bg-surface">
        {body}
      </div>
    </section>
  );
}

function Line({ icon, title, detail, onOpen, children }: { icon: ReactNode; title: string; detail?: ReactNode; onOpen?: () => void; children?: ReactNode }) {
  const words = (
    <>
      <span className="block break-words text-compact font-medium text-app-text">{title}</span>
      {detail && <span className="line-clamp-2 break-words text-mini text-app-text-secondary">{detail}</span>}
    </>
  );
  return (
    <li data-testid="now-row" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-app-border-subtle px-3 py-2 last:border-b-0">
      <span className="flex w-4 flex-none justify-center" aria-hidden="true">{icon}</span>
      {onOpen
        ? <RowButton onClick={onOpen} className="min-w-0 flex-1 basis-40 rounded-xs">{words}</RowButton>
        : <span className="min-w-0 flex-1 basis-40">{words}</span>}
      {children && <span className="flex flex-none items-center gap-1.5">{children}</span>}
    </li>
  );
}

export function NowView({ page }: { page: AgentsPageData }) {
  const tr = useT();
  const ago = useAgo();
  const words = useItemWhen();
  const when = (item: AutomationItem) => sentence(words(item));
  const actions = useItemActions(page);
  const { now, clock, hub, hubPresent, items, check, reg, activity, channels, channelsDown, sources } = page;
  const { view, hub: work } = useAgentsJobsView();
  const health = useAgentsHealth();
  const { problems } = health;
  // Who works and who waits outside Topics: the hub's, when there is one.
  const workSource: ReadSource = { state: !hubPresent ? 'ok' : work.state === 'down' ? 'failed' : work.state, reread: work.reread };
  // A hub that does not answer is already a row of «Stopped», with its own retry.
  const stoppedSources = [...(hub.hubDown ? [] : [sources.hub]), sources.jobs, sources.registry, sources.check, health];
  // «Agents and jobs» and the tray open the week.
  const [week, setWeek] = useState(() => takeCalendarTarget());
  useEffect(() => {
    const onTarget = () => { if (takeCalendarTarget()) setWeek(true); };
    window.addEventListener(AUTOMATION_TARGET_EVENT, onTarget);
    return () => window.removeEventListener(AUTOMATION_TARGET_EVENT, onTarget);
  }, []);

  const rowsOf = (sections: typeof view.running, ids: string[]) => sections.filter((s) => ids.includes(s.id)).flatMap((s) => s.rows);
  const asked = rowsOf(view.waiting, ['decide']);
  const held: JobRow[] = rowsOf(view.waiting, ['line', 'quota']);
  const running = view.running.flatMap((s) => s.rows);
  const look = items.filter(needsLook);
  // A step of a workflow that waits for an ok is already among what is asked.
  const waits = look.filter((item) => item.level === 'te' && !item.hub?.gate);
  const broken = look.filter((item) => item.level === 'rotto');
  const answering = activity.turns.filter((turn) => turn.state === 'working');
  const rounds = items.filter((item) => item.running);
  const midnight = new Date(now); midnight.setHours(24, 0, 0, 0);
  const today = upNext(items, now, midnight.getTime());
  const next = week ? upNext(items, now, now + 7 * DAY) : today.length >= NEXT_MIN ? today : upNext(items, now, now + 7 * DAY).slice(0, NEXT_MIN);
  const silent = hub.model ? silentSources(hub.model.sources) : [];
  const checkRed = check && check.state !== 'green' && check.state !== 'waiting' ? check : null;
  const stopped = broken.length + problems.length + (channelsDown ? 1 : 0) + (hub.hubDown ? 1 : 0) + silent.length + (checkRed ? 1 : 0);

  const open = (item: AutomationItem) => openAutomation(item.id);
  const why = (item: AutomationItem) => [item.hub?.reason ?? item.job?.lastRun?.reason, item.hub ? null : when(item), item.project].filter(Boolean).join(' · ') || when(item);
  const fix = (item: AutomationItem) => item.hub?.votable && (
    hub.fixing.has(item.hub.key)
      ? <span className="text-mini text-primary">{tr('auto.fix.already')}</span>
      : <Button variant="outline" size="compact" className="coarse:min-h-11" testId="now-fix" onClick={hub.hubDown ? false : () => { void hub.fixFromRow(item.hub!.key); }}>{tr('auto.fix.go')}</Button>
  );
  const retry = (item: AutomationItem) => actions.blocked(item) === null && (
    <Button variant="ghost" size="compact" className="coarse:min-h-11" testId="now-retry" onClick={() => actions.run(item)}>{tr('auto.cmd.retry')}</Button>
  );

  return (
    <div data-testid="agents-now">
      <h1 className="m-0 text-headline font-semibold text-app-text">{tr('agents.now')}</h1>
      <ActionNotices page={page} />
      <div className="mt-4 grid grid-cols-2 items-start gap-x-6 gap-y-6 @max-3xl:grid-cols-1">
        <Box title={tr('ag.now.waits')} count={asked.length + waits.length} testId="now-waits" source={joinSources([sources.hub, sources.jobs, workSource])} empty={tr('ag.now.waitsNone')}>
          {asked.map((row) => <Line key={row.key} icon={<Hand size={15} className={WARNING_TEXT} />} title={jobRowTitle(tr, row)} detail={row.question} onOpen={row.target ? () => openJobRow(row) : row.automationKey ? () => openAutomation(row.automationKey!) : undefined} />)}
          {waits.map((item) => (
            <Line key={item.id} icon={<Repeat size={15} className={WARNING_TEXT} />} title={item.title} detail={why(item)} onOpen={() => open(item)}>
              {item.job?.waitsForSwitchOn && <Button variant="ghost" size="compact" className="coarse:min-h-11" testId="now-remove" onClick={() => actions.remove(item)}>{tr('ag.takeAway')}</Button>}
              {item.job?.waitsForSwitchOn && <Button variant="primary" size="compact" className="coarse:min-h-11" testId="now-switch-on" onClick={() => actions.enable(item, true)}>{tr('sj.switchOnShort')}</Button>}
              {fix(item)}
            </Line>
          ))}
        </Box>

        <Box title={tr('ag.now.stopped')} count={stopped} testId="now-stopped" source={joinSources(stoppedSources)} empty={tr('ag.now.stoppedNone')}>
          {channelsDown && <Line icon={<Plug size={15} className={WARNING_TEXT} />} title={tr('ag.channelsDownTitle')} detail={channelsDown} />}
          {hub.hubDown && (
            <Line icon={<Plug size={15} className={WARNING_TEXT} />} title={hub.readAt === null ? tr('auto.hubDownNever') : tr('auto.hubDown', { time: clock.time(hub.readAt) })}>
              <Button variant="ghost" size="compact" className="coarse:min-h-11" onClick={() => { void hub.retry(); }}>{tr('auto.retry')}</Button>
            </Line>
          )}
          {silent.map((source) => <Line key={source.name} icon={<Plug size={15} className={WARNING_TEXT} />} title={source.label} detail={tr('auto.source.silent')} />)}
          {broken.map((item) => (
            <Line key={item.id} icon={<CircleX size={15} className={DANGER_TEXT} />} title={item.title} detail={item.hub && !item.hub.reason ? lastRunWords(item.hub, clock, tr) : why(item)} onOpen={() => open(item)}>
              {retry(item)}{fix(item)}
            </Line>
          ))}
          {checkRed && (
            <Line icon={<HeartPulse size={15} className={DANGER_TEXT} />} title={tr('auto.check.title')} detail={checkRed.voices.filter((v) => v.red).map((v) => v.cause ?? v.detail).join(' · ') || checkRed.voices.map((v) => v.detail).join(' · ')}>
              <Button variant="ghost" size="compact" className="coarse:min-h-11" onClick={() => openSystemPlace('health')}>{tr('agents.toFixOpen')}</Button>
            </Line>
          )}
          {problems.map((p) => (
            <Line key={p.id} icon={<TriangleAlert size={15} className={WARNING_TEXT} />} title={healthSentence(tr, p)}>
              <Button variant="ghost" size="compact" className="coarse:min-h-11" testId="agent-overview-to-fix-open" onClick={() => openHealthTarget(healthTarget(p.destination))}>{tr('agents.toFixOpen')}</Button>
            </Line>
          ))}
        </Box>

        <Box
          title={tr('ag.now.work')} count={running.length + answering.length + rounds.length} testId="now-work" source={joinSources([sources.hub, sources.jobs, sources.activity, workSource])} empty={tr('ag.now.workNone')}
          action={<Button variant="ghost" size="compact" testId="now-all-jobs" className="coarse:min-h-11" onClick={() => openAgentsJobs()}>{tr('ag.now.allJobs')}</Button>}
        >
          {running.map((row) => (
            <Line key={row.key} icon={row.idleSince || row.onCommand ? <Pause size={15} className="text-app-text-secondary" /> : <SparkLoader size={12} state={row.pending ? 'pending' : undefined} activity="think" />} title={jobRowTitle(tr, row)} detail={[row.project, row.runner ?? row.model].filter(Boolean).join(' · ')} onOpen={row.target ? () => openJobRow(row) : undefined}>
              {row.target ? <AgentMeter id={row.target.id} /> : row.at !== null && <span className="text-mini tabular-nums text-app-text-secondary">{ago(row.at)}</span>}
            </Line>
          ))}
          {answering.map((turn, i) => <Line key={`${turn.created}:${i}`} icon={<ChannelMark channel={turn.channel} />} title={turn.title ?? tr('ag.privateChat')} detail={`${reg?.agents.find((a) => a.id === turn.agent)?.name ?? turn.agent} · ${tr('ag.answering')}`} />)}
          {rounds.map((item) => <Line key={item.id} icon={<SparkLoader size={12} activity="tool" />} title={item.title} detail={tr('ag.running')} onOpen={() => open(item)} />)}
        </Box>

        <Box
          title={tr('ag.now.next')} count={next.length + held.length} testId="now-next" source={joinSources([sources.hub, sources.jobs, workSource])} empty={tr('ag.now.nextNone')}
          action={<Button variant="ghost" size="compact" testId="now-week" expanded={week} className="coarse:min-h-11" onClick={() => setWeek((v) => !v)}>{tr(week ? 'ag.now.lessWeek' : 'ag.now.week')}</Button>}
        >
          {held.map((row) => <Line key={row.key} icon={row.tone === 'quota' ? <Pause size={15} className="text-app-text-secondary" /> : <Clock3 size={15} className="text-app-text-secondary" />} title={jobRowTitle(tr, row)} detail={row.pausedWhy ?? tr(row.tone === 'quota' ? 'ag.now.quota' : 'ag.now.line')} />)}
          {next.map((item) => (
            <li key={item.id} data-testid="now-next-row" className="border-b border-app-border-subtle last:border-b-0">
              <RowButton onClick={() => open(item)} className="grid min-h-9 grid-cols-[minmax(4.5rem,auto)_minmax(0,1fr)_auto] items-center gap-3 px-3 py-1.5">
                <span className="text-compact tabular-nums text-app-text">{clock.dayTime(item.next!)}</span>
                <span className="truncate text-compact text-app-text">{item.title}</span>
                <span className="max-w-40 truncate text-mini text-app-text-secondary">{item.agent ?? item.project ?? when(item)}</span>
              </RowButton>
            </li>
          ))}
        </Box>
      </div>
      {week && hubPresent && (
        <div className="mt-6" data-testid="now-calendar">
          <AutomationsCalendar items={hub.calendar ?? []} now={now} clock={clock} who={hub.model?.calendarWho} onOpenDetail={openAutomation} />
        </div>
      )}
      {activity.turns.length > 0 && (
        <details className="mt-6" data-testid="now-activity">
          <summary className="cursor-pointer text-compact text-app-text-secondary hover:text-app-text">{tr('ag.now.activity', { n: channels.length })}</summary>
          <ActivityList turns={activity.turns} agents={(reg?.agents ?? []).map((a) => ({ id: a.id, name: a.name }))} />
        </details>
      )}
    </div>
  );
}
