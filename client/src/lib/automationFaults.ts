/**
 * WHAT IS BROKEN, ONCE PER CAUSE. The hub marks an automation `te` or `rotto`
 * and keeps the mark for a while after it has recovered; the agents' check
 * lists one problem per chat and per job. Here they become what a person can
 * act on: one entry per automation, with how many rounds failed and since
 * when, and one per kind of setup problem. Pure: no fetch, no React, no words.
 */
import type { HealthProblem } from '../../../shared/agents-health';
import { isDueSoon } from './agentsNeed';
import { automationList, needsLook, type AutomationItem } from './automationList';
import { blankRow, failStreak, readAutomations, type AutomationRow } from './automations';
import { silentSources } from './automationsHead';
import type { ScheduledJob } from './scheduledJobs';

export interface Fault {
  item: AutomationItem;
  /** Rounds failed in a row; 0 when it never ran, is late, or the hub counts in its own words. */
  times: number;
  /** The history ends before the streak does: it failed at least that many times. */
  atLeast: boolean;
  /** When it started. */
  since: number | null;
  /** The hub's reason, without the name in front; null when `times` says it. */
  said: string | null;
}

/**
 * It waits for the person's word: a switch, a step's ok, a vote to give again.
 * The hub's `te` also holds what has been broken for long: that carries the
 * moment it broke (`since`), a decision does not.
 */
export function needsPerson(item: AutomationItem): boolean {
  if (item.level !== 'te' || item.kind === 'app') return false;
  if (item.job?.waitsForSwitchOn || item.job?.asks || !item.hub) return true;
  return item.hub.gate || item.hub.feedback.changedSinceVote || item.hub.since === null;
}

/** A good round came after it broke, and neither its message nor its outside proof says otherwise. */
export function isOver({ hub }: AutomationItem): boolean {
  return !!hub && hub.last.outcome === 'ok' && hub.last.at !== null && hub.since !== null && hub.last.at >= hub.since
    && hub.delivered !== 'failed' && hub.proof?.ok !== false;
}

function faultOf(item: AutomationItem): Fault {
  const { hub, job } = item;
  if (!hub) return { item, times: 1, atLeast: false, since: job?.lastRun?.startedAt ? Date.parse(job.lastRun.startedAt) : null, said: job?.lastRun?.reason ?? null };
  const streak = failStreak(hub);
  const first = streak > 0 ? hub.history[streak - 1]!.at : null;
  const since = first !== null && hub.since !== null ? Math.min(first, hub.since) : first ?? hub.since;
  // The checks of the hub write «Name: what is wrong»: the name is already on the row.
  const reason = hub.reason?.startsWith(`${hub.title}: `) ? hub.reason.slice(hub.title.length + 2) : hub.reason;
  const counted = item.level === 'rotto' && streak > 0;
  return { item, times: counted ? streak : 0, atLeast: counted && streak >= 10 && streak === hub.history.length, since, said: counted ? null : reason };
}

/** The automations broken now, the longest first. */
export function automationFaults(items: readonly AutomationItem[]): Fault[] {
  return items.filter((item) => needsLook(item) && !needsPerson(item) && !isOver(item)).map(faultOf)
    .sort((a, b) => (a.since ?? 0) - (b.since ?? 0));
}

export interface SetupFaults {
  /** The problems that stop something, one entry per kind. */
  broken: { problem: HealthProblem; more: number }[];
  /** The ones that stop nothing (a chat with no name, a long index): a number. */
  notices: number;
}

export function setupFaults(problems: readonly HealthProblem[]): SetupFaults {
  const kinds = new Map<string, { problem: HealthProblem; more: number }>();
  let notices = 0;
  for (const problem of problems) {
    if (problem.severity === 'warning') { notices++; continue; }
    const same = kinds.get(problem.type);
    if (same) same.more++;
    else kinds.set(problem.type, { problem, more: 0 });
  }
  return { broken: [...kinds.values()], notices };
}

/**
 * How many rows of «Now» the automations take: a decision, one due within a day
 * and a fault each, all the others to switch on together. The page draws them
 * and the closed page's number counts them from here, so they cannot differ.
 */
export function automationRows(items: readonly AutomationItem[], now: number): number {
  const person = items.filter(needsPerson);
  const toSwitchOn = person.flatMap(({ job }) => (job?.waitsForSwitchOn ? [job] : []));
  const dueSoon = toSwitchOn.filter((job) => isDueSoon(job.schedule, now)).length;
  return person.length - toSwitchOn.length + dueSoon + Math.min(toSwitchOn.length - dueSoon, 1) + automationFaults(items).length;
}

/** What the closed page's number needs of the hub: the fields the rule above reads, of the rows that may count, and its silent sources. */
export interface HubLook { rows: AutomationRow[]; silent: number }

export function hubLook(raw: unknown): HubLook {
  const model = readAutomations(raw);
  // One in order still counts when the copy in Topics asks something: it stays for its job.
  const rows = (model?.rows ?? []).filter((row) => row.level !== 'va' || row.jobId !== null).map((row): AutomationRow => ({
    ...blankRow(row.key, row.system, row.title), level: row.level, since: row.since, last: row.last, feedback: row.feedback, jobId: row.jobId,
    enabled: row.enabled, engineOn: row.engineOn, delivered: row.delivered, proof: row.proof, gate: row.gate,
  }));
  return { rows, silent: silentSources(model?.sources ?? []).length };
}

const NONE: ReadonlyMap<string, string> = new Map();

/** The same rows with the page closed, from the hub's list and the jobs of Topics that may ask something. */
export function closedAutomationRows(rows: AutomationRow[], jobs: ScheduledJob[], now: number): number {
  return automationRows(automationList({ rows, own: [], jobs, projects: NONE, agents: NONE, jobAgents: NONE }), now);
}
