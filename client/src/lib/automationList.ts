/**
 * ONE LIST OF AUTOMATIONS. The usage hub knows the jobs of every system, Topics
 * runs its own: the two answers become rows of one kind, so the page, «Now»
 * and an agent's page read, filter and group the same list.
 */
import { agentName, MAIN_AGENT } from './agentSessions';
import { matchesQuery, type AutomationArea, type AutomationLevel, type AutomationRow, type AutomationSystem } from './automations';
import { usageTotal } from './automationsHead';
import type { JobRun, ScheduledJob } from './scheduledJobs';

export type ItemKind = 'agent' | 'card' | 'command' | 'workflow' | 'app';
export type ItemFilter = 'all' | 'look' | 'off';
export type ItemGrouping = 'state' | 'project' | 'agent' | 'area' | 'system';

export interface AutomationItem {
  id: string;
  title: string;
  kind: ItemKind;
  level: AutomationLevel;
  enabled: boolean;
  running: boolean;
  /** It fires on one date and never again. */
  once: boolean;
  /** On in both engines that know it, so it starts twice: the switch turns both off. */
  twice?: boolean;
  /** Jarvis lists it without saying whether it runs it: the state is not known and nothing is commanded. */
  unknown?: boolean;
  project: string | null;
  agent: string | null;
  area: AutomationArea | null;
  system: AutomationSystem | 'topics';
  next: number | null;
  day: AutomationRow['day'];
  hub: AutomationRow | null;
  job: ScheduledJob | null;
}

export interface ListSources {
  rows: AutomationRow[];
  /** The computer's own apps. */
  own: AutomationRow[];
  jobs: ScheduledJob[];
  /** Board project id to its name. */
  projects: ReadonlyMap<string, string>;
  /** Agent id to its name. */
  agents: ReadonlyMap<string, string>;
  /** Job id to the name of the agent whose job it is. */
  jobAgents: ReadonlyMap<string, string>;
}

/** The open row says a failed switch by itself: only one with a Topics job, a row of the hub has no place for it. */
export function saysJobError(items: readonly AutomationItem[], openId: string | null): boolean {
  return items.some((item) => item.id === openId && item.job !== null);
}

const BAD_STATUS = new Set(['error', 'timeout', 'failed_to_start', 'interrupted', 'missed']);

export const isBadRun = (run: Pick<JobRun, 'status'> | null): boolean => !!run && BAD_STATUS.has(run.status);

function ofHub(row: AutomationRow, app: boolean, { jobAgents }: ListSources): AutomationItem {
  const agent = row.jobId ? jobAgents.get(row.jobId) ?? agentName(MAIN_AGENT) : null;
  return {
    id: row.key, title: row.title, kind: app ? 'app' : agent ? 'agent' : 'command', level: row.level, enabled: row.enabled !== false, running: false, once: false,
    project: row.project?.name ?? null, agent, area: row.area, system: row.system, next: row.enabled === false ? null : row.next, day: row.day, hub: row, job: null,
    ...(row.engineOn === null ? { unknown: true, next: null } : {}),
  };
}

function ofJob(job: ScheduledJob, { projects, agents, jobAgents }: ListSources): AutomationItem {
  const { action } = job;
  const agentId = action.kind === 'agent' ? action.agentId ?? null : null;
  return {
    id: `job:${job.id}`, title: job.name, kind: action.kind, enabled: job.enabled, running: job.lastRun?.status === 'running', once: job.schedule.kind === 'at',
    level: job.waitsForSwitchOn || job.asks ? 'te' : job.enabled && isBadRun(job.lastRun) ? 'rotto' : 'va',
    project: projects.get(job.projectId ?? '') ?? null,
    agent: agentId ? agents.get(agentId) ?? agentName(agentId) : jobAgents.get(job.id) ?? null,
    area: null, system: 'topics', next: job.enabled && job.nextRunAt ? Date.parse(job.nextRunAt) : null, day: job.day ?? [], hub: null, job,
  };
}

/**
 * An off copy brought over from Jarvis, before Jarvis has said whether it runs
 * the job: switching it on or running it could start a second engine (AUTO-06).
 */
export function waitsForJarvisList(job: ScheduledJob | null, listed: boolean): boolean {
  return !listed && job !== null && !job.enabled && !job.shadow && job.createdBy === 'importer';
}

/** Why the switch of a row is held: Jarvis has not listed its jobs, or lists this one without its own state. */
export function heldBy(item: AutomationItem, listed: boolean): 'unread' | 'unknown' | null {
  if (item.unknown) return 'unknown';
  if (item.job) return waitsForJarvisList(item.job, listed) ? 'unread' : null;
  if (!item.hub?.jobId) return null;
  return !listed ? 'unread' : item.hub.enabled === null ? 'unknown' : null;
}

/**
 * A job two engines know has one state and one switch: the ones of who runs it.
 * Topics runs it when its copy is on and records nothing only (shadow). Off
 * there, it is Jarvis's unless Jarvis says it is off too: the Topics copy is
 * left out, so that no command of the row can switch a second engine on. Off in
 * both, the switch is the copy's, where the person's signature counts (AUTO-06).
 */
function merged(item: AutomationItem, job: ScheduledJob, sources: ListSources): AutomationItem {
  const own = ofJob(job, sources);
  const project = own.project ?? item.project;
  const engineOn = item.hub?.engineOn;
  if (job.shadow || (!job.enabled && engineOn !== false)) return { ...item, project };
  const twice = job.enabled && engineOn === true;
  return { ...item, job, project, enabled: job.enabled, running: own.running, next: own.next, level: twice ? 'rotto' : own.level === 'te' ? own.level : item.level, ...(twice ? { twice } : {}) };
}

/** Every automation once: a job both engines know is the hub's row, commanded by the engine that runs it. */
export function automationList(sources: ListSources): AutomationItem[] {
  const byId = new Map(sources.jobs.map((job) => [job.id, job]));
  const hub = sources.rows.map((row) => {
    const item = ofHub(row, false, sources);
    const job = row.jobId ? byId.get(row.jobId) : undefined;
    if (!job) return item;
    byId.delete(job.id);
    return merged(item, job, sources);
  });
  return [...hub, ...sources.own.map((row) => ofHub(row, true, sources)), ...[...byId.values()].map((job) => ofJob(job, sources))];
}

/** Broken, or waiting for the person. The computer's own apps are shown, never counted. */
export const needsLook = (item: AutomationItem): boolean => item.level !== 'va' && item.kind !== 'app';

/** `systemName` is the engine's name as the person reads it: a search for it finds its rows. */
export function matchesItem(item: AutomationItem, filter: ItemFilter, query: string, systemName = ''): boolean {
  if (filter === 'look' && !needsLook(item)) return false;
  if (filter === 'off' && item.enabled) return false;
  const q = query.trim().toLocaleLowerCase();
  // The hub's rows answer as they always did: also by what they do, their model and their system.
  return !q || (item.hub !== null && matchesQuery(item.hub, query)) || [item.title, item.project, item.agent, systemName].some((text) => text?.toLocaleLowerCase().includes(q));
}

export interface ItemGroup { id: string; name: string | null; items: AutomationItem[] }

const LAST = ['none', 'once', 'computer'];
const STATES = ['look', 'next', 'off'];

function groupOf(item: AutomationItem, by: ItemGrouping): string {
  // The panel's own reading: what needs a look, what starts next, what is off.
  if (by === 'state') return needsLook(item) ? 'look' : item.enabled ? 'next' : 'off';
  if (by === 'system') return item.kind === 'app' ? 'computer' : `system:${item.system}`;
  if (item.kind === 'app') return 'computer';
  if (item.once) return 'once';
  if (by === 'area') return item.area ? `area:${item.area}` : 'none';
  const name = by === 'agent' ? item.agent : item.project;
  return name ? `name:${name}` : 'none';
}

/** In a group what needs a look, what runs, the costliest, what is off. The groups with something to look at first, then the named ones by name, what has none, the one-time jobs and this computer. By state: the three sections in their order, what starts next in time order. */
export function groupItems(items: AutomationItem[], by: ItemGrouping): ItemGroup[] {
  const groups = new Map<string, AutomationItem[]>();
  for (const item of items) groups.set(groupOf(item, by), [...(groups.get(groupOf(item, by)) ?? []), item]);
  const rank = (item: AutomationItem) => (needsLook(item) ? 0 : item.running ? 1 : item.enabled ? 2 : 3);
  const nextAt = (item: AutomationItem) => (by === 'state' ? item.next ?? Number.MAX_SAFE_INTEGER : 0);
  return [...groups]
    .map(([id, list]) => ({ id, name: id.startsWith('name:') ? id.slice(5) : null, items: [...list].sort((a, b) => rank(a) - rank(b) || nextAt(a) - nextAt(b) || usageTotal(b.hub?.usage ?? null) - usageTotal(a.hub?.usage ?? null) || a.title.localeCompare(b.title)) }))
    .sort((a, b) => (by === 'state' ? STATES.indexOf(a.id) - STATES.indexOf(b.id) : 0) || Number(b.items.some(needsLook)) - Number(a.items.some(needsLook)) || LAST.indexOf(a.id) - LAST.indexOf(b.id) || (a.name ?? a.id).localeCompare(b.name ?? b.id));
}

/** What starts from now to `until`, in time order. */
export function upNext(items: AutomationItem[], now: number, until: number): AutomationItem[] {
  return items.filter((item) => item.enabled && item.next !== null && item.next >= now && item.next < until).sort((a, b) => a.next! - b.next!);
}
