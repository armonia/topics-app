/**
 * What the pages of Agents share: one read of the automations, the channels,
 * the registry and who is at work, so «Now», the lists and an agent's page
 * never disagree.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import { underRegistry } from '../../lib/agentSessions';
import { automationFaults, needsPerson } from '../../lib/automationFaults';
import { automationList, type AutomationItem } from '../../lib/automationList';
import { withHumanNames } from '../../lib/automationNames';
import { scheduleParts, type CronJob } from '../../lib/automations';
import { channelRows, type ChannelProject } from '../../lib/channelRows';
import type { ReadSource } from '../../lib/readState';
import { apiFetch } from '../../lib/shell/net';
import { useAgentGroups, useChannelPlaces, useChannelTitles } from '../../state/agentGroups';
import { useAgentRegistry } from '../../state/agentRegistry';
import { useHubEverRead } from '../../state/hubLive';
import { makeClock, scheduleWords } from '../Automations/automationsUi';
import { useBoardProjects } from '../Automations/useBoardProjects';
import { useAutomationsData } from '../Automations/useAutomationsData';
import { cadence, useItemWhen } from '../Automations/itemWords';
import { useScheduledJobs } from '../Automations/useScheduledJobs';
import { useTopicsCheck } from '../Automations/useTopicsCheck';
import { useSharedNow } from '../../state/useSharedNow';
import { useAgentActivity } from './useAgentActivity';

/** The projects with their channels: a link made here is read back, never hoped for. */
function useChannelProjects() {
  const [projects, setProjects] = useState<ChannelProject[]>([]);
  const reload = useCallback(async () => {
    const r = await apiFetch('/api/projects', { cache: 'no-store' }).catch(() => null);
    const body = r?.ok ? await r.json() as { projects?: ChannelProject[] } : null;
    if (body?.projects) setProjects(body.projects);
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount: the state is set after the fetch resolves
  useEffect(() => { void reload(); }, [reload]);
  return { projects, reload };
}

/** `onScreen`: a page nobody sees asks nothing. */
export function useAgentsPage(onScreen = true) {
  const tr = useT();
  const locale = useLocale();
  const now = useSharedNow();
  // eslint-disable-next-line react-hooks/purity -- the clock is a reader called when a schedule is described, not a value read during render
  const clock = useMemo(() => makeClock(locale, () => Date.now()), [locale]);
  const describe = useCallback((j: CronJob) => (
    j.schedule?.kind === 'cron' && j.schedule.expr ? cadence(tr, { kind: 'cron', expr: j.schedule.expr }) : null
  ) ?? scheduleWords(scheduleParts(j), clock, tr), [clock, tr]);
  const hubPresent = useHubEverRead();
  const jobs = useScheduledJobs(onScreen);
  const hub = useAutomationsData(hubPresent, describe, jobs.jobs?.some((job) => job.createdBy === 'importer') ?? false);
  const registry = useAgentRegistry();
  const sessions = useAgentGroups();
  const projects = useBoardProjects();
  const { check, source: checkSource } = useTopicsCheck();
  const { activity, source: activitySource } = useAgentActivity();
  const titles = useChannelTitles();
  const places = useChannelPlaces();
  const channelProjects = useChannelProjects();
  const { reg } = registry;
  const groups = useMemo(() => underRegistry(sessions, reg?.agents ?? []), [sessions, reg]);
  const itemWhen = useItemWhen();
  const own = hub.model?.own;
  const listed = useMemo(() => automationList({
    rows: hub.rows, own: own ?? [], jobs: jobs.jobs ?? [],
    projects: new Map(projects.map((p) => [p.projectId, p.name])),
    agents: new Map((reg?.agents ?? []).map((a) => [a.id, a.name])),
    jobAgents: new Map((reg?.agents ?? []).flatMap((a) => a.jobs.map((j) => [j.id, a.name] as const))),
  }), [hub.rows, own, jobs.jobs, projects, reg]);
  const items: AutomationItem[] = withHumanNames(listed, (item) => [tr('ag.noName', { system: tr(`auto.system.${item.system}`) }), itemWhen(item)].filter(Boolean).join(', '));
  // What «Now» answers and what its number counts: one reading for both.
  const forPerson = items.filter(needsPerson);
  const faults = automationFaults(items);
  const channels = useMemo(() => channelRows({ agents: reg?.agents ?? [], titles, places, projects: channelProjects.projects, turns: activity.turns }), [reg, titles, places, channelProjects.projects, activity.turns]);
  // The service writes its state for a chat, with a sign in front: here the words alone.
  const channelsDown = reg?.health && !reg.health.ok ? reg.health.text.replace(/^[^\p{L}\p{N}]+/u, '') : null;
  // What each list may claim: without a hub in the installation there is nothing of its to wait for.
  const sources: Record<'hub' | 'jobs' | 'registry' | 'check' | 'activity', ReadSource> = {
    hub: { state: !hubPresent ? 'ok' : hub.hubDown ? 'failed' : hub.model === null ? 'reading' : 'ok', reread: hub.retry },
    jobs: { state: jobs.failing ? 'failed' : jobs.jobs === null ? 'reading' : 'ok', reread: jobs.reload },
    registry: { state: registry.state, reread: registry.load },
    check: checkSource,
    activity: activitySource,
  };
  return { sources, now, clock, hubPresent, hub, jobs, registry, reg, groups, check, activity, channels, channelsDown, channelProjects, items, forPerson, faults };
}

export type AgentsPageData = ReturnType<typeof useAgentsPage>;
