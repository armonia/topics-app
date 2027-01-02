/**
 * NOW: one box per question, in the order a person asks them. Who is at work
 * and on what, what needs you, what is broken and who is on it, then what
 * starts next. Every row opens the thing itself or carries the one command that
 * answers it; a fault is one row, however many rounds failed.
 */
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { useEffect, useState } from 'react';
import { CircleX, Clock3, Hand, HeartPulse, Pause, Plug, Repeat, SquareKanban, TriangleAlert } from 'lucide-react';
import { useTabNotifications } from '../../hooks/useTabNotifications';
import { useT } from '../../hooks/useT';
import { asksOf } from '../../lib/agentsNeed';
import { automationRows, setupFaults, type Fault } from '../../lib/automationFaults';
import { upNext, type AutomationItem } from '../../lib/automationList';
import { silentSources } from '../../lib/automationsHead';
import { openAgentsJobs } from '../../lib/agentsJobsLink';
import type { JobRow } from '../../lib/agentsJobs';
import { FACT_SIGNALS } from '../../lib/rowState';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { joinSources, type ReadSource } from '../../lib/readState';
import { useAgentsJobsView } from '../../state/agentsJobsView';
import { publishAgentsNeed } from '../../state/agentsNeed';
import { useCardsWaiting, useCardsWaitingSource } from '../../state/cardsWaiting';
import { openAutomation, takeCalendarTarget, AUTOMATION_TARGET_EVENT } from '../../state/automationTarget';
import { Button, RowButton, TextButton } from '../../ui/primitives/Button';
import { AutomationsCalendar } from '../Automations/AutomationsCalendar';
import { useItemActions } from '../Automations/useItemActions';
import { runWhen } from '../Automations/automationsUi';
import { sentence, useDateWords, useItemWhen } from '../Automations/itemWords';
import { AgentMeter } from '../Board/WorkMeter';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { jobRowTitle, openJobRow } from '../Sidebar/jobRowWords';
import { healthSentence } from '../System/healthSentence';
import { healthTarget, openSystemPlace } from '../System/systemNav';
import { openHealthTarget } from '../System/openHealthTarget';
import { ActionNotices } from './ActionNotices';
import { ActivityList } from './ActivityList';
import { ChannelMark } from './ChannelMark';
import { Box, Line, LineGroup } from './NowBox';
import { dateOf, inSight, switchOnOrder } from './nowOrder';
import { IN_SIGHT } from './nowSight';
import { openAsk } from './openAsk';
import { useAgentsHealth } from './useAgentsHealth';
import type { AgentsPageData } from './useAgentsPage';
import { useAgo } from './useAgo';

const Asks = FACT_SIGNALS['needs-you'].going!;

const DAY = 86_400_000;
/** What starts next: today, and at least this many when the day is almost over. */
const NEXT_MIN = 5;

export function NowView({ page }: { page: AgentsPageData }) {
  const tr = useT();
  const ago = useAgo();
  const words = useItemWhen();
  const when = (item: AutomationItem) => sentence(words(item));
  const dateWords = useDateWords();
  const actions = useItemActions(page);
  const { now, clock, hub, hubPresent, items, forPerson, faults, check, reg, activity, channels, channelsDown, sources } = page;
  const { view, hub: work } = useAgentsJobsView();
  const health = useAgentsHealth();
  const setup = setupFaults(health.problems);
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
  const { bell } = useTabNotifications();
  const asks = asksOf(bell.layout);
  const held: JobRow[] = rowsOf(view.waiting, ['line', 'quota']);
  // Said once: a chat of Topics seen again through the proxy, or silent for a while, is not one more at work.
  const running = view.running.flatMap((s) => s.rows).filter((row) => !row.inTopics && !row.idleSince)
    // Who works first; a chat whose turn is over and that waits on its own commands comes after.
    .sort((a, b) => Number(!!a.pending) - Number(!!b.pending));
  const nameless = running.filter((row) => !row.title);
  const toDecide = forPerson.filter((item) => !item.job?.waitsForSwitchOn);
  const { soon: dueSoon, later, passed } = switchOnOrder(forPerson.filter((item) => item.job?.waitsForSwitchOn), now);
  const answering = activity.turns.filter((turn) => turn.state === 'working');
  const rounds = items.filter((item) => item.running);
  const midnight = new Date(now); midnight.setHours(24, 0, 0, 0);
  const today = upNext(items, now, midnight.getTime());
  const next = week ? upNext(items, now, now + 7 * DAY) : today.length >= NEXT_MIN ? today : upNext(items, now, now + 7 * DAY).slice(0, NEXT_MIN);
  const silent = hub.model ? silentSources(hub.model.sources) : [];
  const checkRed = check && check.state !== 'green' && check.state !== 'waiting' ? check : null;

  const open = (item: AutomationItem) => openAutomation(item.id);
  const fix = (item: AutomationItem) => item.hub?.votable && !item.hub.gate && (
    hub.fixing.has(item.hub.key)
      ? <span className="flex items-center gap-1.5 text-mini text-primary"><SparkLoader size={10} activity="tool" />{tr('auto.fix.already')}</span>
      : <Button variant="outline" size="compact" className="coarse:min-h-11" testId="now-fix" onClick={hub.hubDown ? false : () => { void hub.fixFromRow(item.hub!.key); }}>{tr('auto.fix.go')}</Button>
  );
  const retry = (item: AutomationItem) => actions.blocked(item) === null && (
    <Button variant="ghost" size="compact" className="coarse:min-h-11" testId="now-retry" onClick={() => actions.run(item)}>{tr('auto.cmd.retry')}</Button>
  );
  const inHand = faults.filter(({ item }) => item.hub && hub.fixing.has(item.hub.key)).length;
  /** How many times and since when, or the words of who found it. */
  const failed = ({ item, times, atLeast, since, said }: Fault) => {
    const from = since === null ? '' : runWhen(since, now, clock, tr);
    const count = times === 0 ? '' : times === 1 ? tr('ag.now.failedOnce', { when: from }) : tr(atLeast ? 'ag.now.failedAtLeast' : 'ag.now.failedSince', { n: times, when: from });
    return sentence([count, said, item.project].filter(Boolean).join(' · '));
  };

  const job = (row: JobRow) => (
    <Line key={row.key} icon={row.onCommand ? <Pause size={15} className="text-app-text-secondary" /> : <SparkLoader size={12} state={row.pending ? 'pending' : undefined} activity="think" />} title={jobRowTitle(tr, row)} detail={[row.project, row.runner ?? row.model].filter(Boolean).join(' · ')} onOpen={row.target ? () => openJobRow(row) : undefined}>
      {row.target ? <AgentMeter id={row.target.id} /> : row.at !== null && <span className="text-mini tabular-nums text-app-text-secondary">{ago(row.at)}</span>}
    </Line>
  );
  const atWork = [
    ...answering.map((turn, i) => <Line key={`${turn.created}:${i}`} icon={<ChannelMark channel={turn.channel} />} title={turn.title ?? tr('ag.privateChat')} detail={`${reg?.agents.find((a) => a.id === turn.agent)?.name ?? turn.agent} · ${tr('ag.answering')}`} />),
    ...running.filter((row) => row.title).map(job),
    ...rounds.map((item) => <Line key={item.id} icon={<SparkLoader size={12} activity="tool" />} title={item.title} detail={tr('ag.running')} onOpen={() => open(item)} />),
    // Work nobody named tells little row by row: one line with their number, after the rest.
    ...(nameless.length > 1 ? [<LineGroup key="nameless" testId="now-nameless" title={tr('ag.now.nameless', { n: nameless.length })} detail={tr('ag.now.namelessWhy')}>{nameless.map(job)}</LineGroup>] : nameless.map(job)),
  ];

  const switchOn = (item: AutomationItem, detail: string) => (
    <Line key={item.id} icon={<Repeat size={15} className={FACT_SIGNALS['needs-you'].ink} />} title={item.title} detail={detail} onOpen={() => open(item)}>
      <Button variant="ghost" size="compact" className="coarse:min-h-11" testId="now-remove" onClick={() => actions.remove(item)}>{tr('ag.takeAway')}</Button>
      <Button variant="primary" size="compact" className="coarse:min-h-11" testId="now-switch-on" onClick={actions.held(item) ? false : () => actions.enable(item, true)}>{tr('sj.switchOnShort')}</Button>
    </Line>
  );
  const dueWords = (at: number) => tr(at < midnight.getTime() ? 'ag.now.today' : 'ag.now.tomorrow', { time: clock.time(at) });
  const questions = asks.map((ask) => (
    <Line key={ask.key} icon={<Asks size={15} className={FACT_SIGNALS['needs-you'].ink} />} title={ask.question} detail={ask.from} onOpen={() => openAsk(ask)}>
      <Button variant="outline" size="compact" className="coarse:min-h-11" testId="now-answer" onClick={() => openAsk(ask)}>{tr('ag.now.answer')}</Button>
    </Line>
  ));
  const decide = toDecide.map((item) => (
    <Line key={item.id} icon={<Hand size={15} className={FACT_SIGNALS['needs-you'].ink} />} title={item.title} detail={item.hub?.reason ?? when(item)} onOpen={() => open(item)}>{fix(item)}</Line>
  ));
  const due = dueSoon.map((item) => switchOn(item, dueWords(dateOf(item)!)));
  const rest = [...later.map((item) => switchOn(item, when(item))), ...passed.map((item) => switchOn(item, tr('ag.now.passed', { when: dateWords(new Date(dateOf(item)!)) })))];
  // The same question many times over is one row: it must not cover the ones that differ.
  const group = rest.length > 1 ? [<LineGroup key="switch-on" testId="now-switch-on-all" title={tr('ag.now.toSwitchOn', { n: rest.length })} detail={tr('ag.now.toSwitchOnWhy')}>{rest}</LineGroup>] : rest;
  const cardsWaiting = useCardsWaiting();
  const cardsSource = useCardsWaitingSource();
  const needs = inSight([...questions, ...decide], due, group, cardsWaiting > 0 ? IN_SIGHT - 1 : IN_SIGHT);
  // The Board's own: named here, counted there.
  const cards = cardsWaiting > 0 && (
    <Line testId="now-cards" icon={<SquareKanban size={15} className="text-app-text-secondary" />} title={cardsWaiting === 1 ? tr('ag.now.cardsOne') : tr('ag.now.cards', { n: cardsWaiting })} onOpen={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'board' } }))} />
  );

  const plug = <Plug size={15} className={WARNING_TEXT} />;
  const broken = [
    channelsDown && <Line key="channels" icon={plug} title={tr('ag.channelsDownTitle')} detail={channelsDown} />,
    hub.hubDown && (
      <Line key="hub" icon={plug} title={hub.readAt === null ? tr('auto.hubDownNever') : tr('auto.hubDown', { time: clock.time(hub.readAt) })}>
        <Button variant="ghost" size="compact" className="coarse:min-h-11" onClick={() => { void hub.retry(); }}>{tr('auto.retry')}</Button>
      </Line>
    ),
    ...silent.map((source) => <Line key={`source:${source.name}`} icon={plug} title={source.label} detail={tr('auto.source.silent')} />),
    ...setup.broken.map(({ problem, more }) => (
      <Line key={problem.id} icon={<TriangleAlert size={15} className={WARNING_TEXT} />} title={healthSentence(tr, problem)} detail={more > 1 ? tr('ag.now.alike', { n: more }) : more === 1 ? tr('ag.now.alikeOne') : null}>
        <Button variant="ghost" size="compact" className="coarse:min-h-11" testId="agent-overview-to-fix-open" onClick={() => openHealthTarget(healthTarget(problem.destination))}>{tr('agents.toFixOpen')}</Button>
      </Line>
    )),
    checkRed && (
      <Line key="check" icon={<HeartPulse size={15} className={DANGER_TEXT} />} title={tr('auto.check.title')} detail={(checkRed.voices.some((v) => v.red) ? checkRed.voices.filter((v) => v.red) : checkRed.voices).map((v) => v.detail).join(' · ')}>
        <Button variant="ghost" size="compact" className="coarse:min-h-11" onClick={() => openSystemPlace('health')}>{tr('agents.toFixOpen')}</Button>
      </Line>
    ),
    ...faults.map((fault) => (
      <Line key={fault.item.id} icon={<CircleX size={15} className={DANGER_TEXT} />} title={fault.item.title} detail={failed(fault)} onOpen={() => open(fault.item)}>
        {retry(fault.item)}{fix(fault.item)}
      </Line>
    )),
  ].filter(Boolean);

  const upcoming = [
    ...held.map((row) => <Line key={row.key} icon={row.tone === 'quota' ? <Pause size={15} className="text-app-text-secondary" /> : <Clock3 size={15} className="text-app-text-secondary" />} title={jobRowTitle(tr, row)} detail={row.pausedWhy ?? tr(row.tone === 'quota' ? 'ag.now.quota' : 'ag.now.line')} />),
    ...next.map((item) => (
      <li key={item.id} data-testid="now-next-row" className="border-b border-app-border-subtle last:border-b-0">
        <RowButton onClick={() => open(item)} className="grid min-h-9 grid-cols-[minmax(4.5rem,auto)_minmax(0,1fr)_auto] items-center gap-3 px-3 py-1.5">
          <span className="text-compact tabular-nums text-app-text">{clock.dayTime(item.next!)}</span>
          <span className="truncate text-compact text-app-text">{item.title}</span>
          <span className="max-w-40 truncate text-mini text-app-text-secondary">{item.agent ?? item.project ?? tr(`auto.system.${item.system}`)}</span>
        </RowButton>
      </li>
    )),
  ];

  const read = [sources.hub, sources.jobs, ...stoppedSources].every((source) => source.state !== 'reading');
  const toFix = automationRows(items, now) + broken.length - faults.length;
  const mute = channelsDown !== null;
  useEffect(() => { publishAgentsNeed(read ? { rows: toFix, channelsDown: mute } : null); }, [read, toFix, mute]);
  useEffect(() => () => publishAgentsNeed(null), []);

  return (
    <div data-testid="agents-now">
      <h1 className="m-0 text-headline font-semibold text-app-text">{tr('agents.now')}</h1>
      <ActionNotices page={page} />
      <div className="mt-4 grid grid-cols-2 items-start gap-x-6 gap-y-6 @max-3xl:grid-cols-1">
        <Box
          title={tr('ag.now.work')} count={answering.length + running.length + rounds.length} testId="now-work" source={joinSources([sources.hub, sources.jobs, sources.activity, workSource])} empty={tr('ag.now.workNone')} rows={atWork}
          action={<Button variant="ghost" size="compact" testId="now-all-jobs" className="coarse:min-h-11" onClick={() => openAgentsJobs()}>{tr('ag.now.allJobs')}</Button>}
        />
        <Box title={tr('ag.now.waits')} count={needs.length} testId="now-waits" source={joinSources([sources.hub, sources.jobs, workSource, cardsSource])} empty={tr('ag.now.waitsNone')} rows={needs} last={cards} />
        <Box
          title={tr('ag.now.stopped')} count={broken.length} testId="now-stopped" source={joinSources(stoppedSources)} empty={tr('ag.now.stoppedNone')} rows={broken}
          action={faults.length > 0 && <span data-testid="now-in-hand" className="text-mini text-app-text-secondary">{inHand === 0 ? tr('ag.now.inHandNone') : tr(inHand === 1 ? 'ag.now.inHandOne' : 'ag.now.inHand', { n: inHand })}</span>}
          foot={setup.notices > 0 && <TextButton tone="quiet" data-testid="now-notices" className="coarse:min-h-11" onClick={() => openSystemPlace('health')}>{setup.notices === 1 ? tr('ag.now.noticesOne') : tr('ag.now.notices', { n: setup.notices })}</TextButton>}
        />
        <Box
          title={tr('ag.now.next')} count={upcoming.length} testId="now-next" source={joinSources([sources.hub, sources.jobs, workSource])} empty={tr('ag.now.nextNone')} rows={upcoming} whole={week}
          action={<Button variant="ghost" size="compact" testId="now-week" expanded={week} className="coarse:min-h-11" onClick={() => setWeek((v) => !v)}>{tr(week ? 'ag.now.lessWeek' : 'ag.now.week')}</Button>}
        />
      </div>
      {week && hubPresent && (
        <div className="mt-6" data-testid="now-calendar">
          <AutomationsCalendar items={hub.calendar ?? []} now={now} clock={clock} who={hub.model?.calendarWho} onOpenDetail={openAutomation} />
        </div>
      )}
      {activity.turns.length > 0 && (
        <details className="group mt-6" data-testid="now-activity">
          <summary className="flex cursor-pointer list-none items-center gap-1 text-compact text-app-text-secondary hover:text-app-text"><FoldArrow />{tr('ag.now.activity', { n: channels.length })}</summary>
          <ActivityList turns={activity.turns} agents={(reg?.agents ?? []).map((a) => ({ id: a.id, name: a.name }))} />
        </details>
      )}
    </div>
  );
}
