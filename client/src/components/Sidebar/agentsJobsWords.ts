/**
 * HOW A ROW OF «AGENTS AND JOBS» IS SAID: its glyph, its second line, its time,
 * its section and its menu. Shared by the level of the menu and by the
 * Settings page, so the two can never say the same row differently.
 */
import { useMemo } from 'react';
import {
  Bot, Check, ChevronRight, Clock, Copy, Hash, MessageSquare, Pause, Route,
  SquareTerminal, Terminal, Workflow, Wrench, X, type LucideIcon,
} from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import AGENTS_JOBS_IT from '../../lib/i18n-agents-jobs-it';
import AGENTS_JOBS_EN from '../../lib/i18n-agents-jobs-en';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { STATUS_DOT, STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import { shortTokens } from '../../lib/formatTokens';
import type { JobFilter, JobRow, SectionId, StepMark } from '../../lib/agentsJobs';
import { jobRowTitle } from './jobRowWords';

addCatalogue('it', AGENTS_JOBS_IT);
addCatalogue('en', AGENTS_JOBS_EN);

export type Tr = ReturnType<typeof useT>;

/** Rows of today shown before the "N more" row. */
export const TODAY_VISIBLE = 6;
export const FILTERS: JobFilter[] = ['running', 'waiting', 'finished'];

export function useClock(locale: string) {
  return useMemo(() => {
    const time = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'it-IT', { hour: '2-digit', minute: '2-digit' });
    return (at: number) => time.format(at);
  }, [locale]);
}

export function elapsed(tr: Tr, ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return tr('agentsJobs.min', { n: min });
  return tr('agentsJobs.hours', { h: Math.floor(min / 60), m: String(min % 60).padStart(2, '0') });
}

export const STEP_FILL: Record<StepMark, string> = {
  done: STATUS_DOT.ok,
  active: STATUS_DOT.working,
  failed: STATUS_DOT.danger,
  todo: 'bg-app-border-light',
};

const SOURCE_ICON: Record<JobRow['source'], LucideIcon> = {
  topic: MessageSquare,
  terminal: SquareTerminal,
  proxy: Route,
  queue: Wrench,
  workflow: Workflow,
  outside: Terminal,
  subagent: Bot,
};

/** The kind of each source, said in the glyph's tooltip as the hub's «tipo» column did. */
export const SOURCE_KIND: Record<JobRow['source'], string> = {
  topic: 'agentsJobs.kind.topic',
  terminal: 'agentsJobs.kind.terminal',
  proxy: 'agentsJobs.kind.proxy',
  queue: 'agentsJobs.kind.queue',
  workflow: 'agentsJobs.kind.workflow',
  outside: 'agentsJobs.kind.outside',
  subagent: 'agentsJobs.kind.subagent',
};

/** The glyph says the kind of thing; a waiting, held or ended row says its state instead. */
export function leadOf(row: JobRow): { Icon: LucideIcon; tone: string } {
  if (row.tone === 'you') return { Icon: row.source === 'workflow' ? Workflow : STATUS_ICON.wait, tone: STATUS_INK.wait };
  if (row.tone === 'quota') return { Icon: Pause, tone: 'text-app-text-secondary' };
  if (row.tone === 'line') return { Icon: row.source === 'workflow' ? Clock : SOURCE_ICON[row.source], tone: 'text-app-text-secondary' };
  if (row.tone === 'ok') return { Icon: Check, tone: STATUS_INK.ok };
  if (row.tone === 'failed') return { Icon: X, tone: STATUS_INK.danger };
  // At work but waiting: for its next input (proxy), on a live command (hub).
  // Paused, not "awaiting you": nobody has to answer it.
  if (row.idleSince || row.onCommand) return { Icon: Pause, tone: 'text-app-text-secondary' };
  return { Icon: SOURCE_ICON[row.source], tone: 'text-app-text-secondary' };
}

function pct(n: number, locale: string): string {
  if (n > 0 && n < 0.1) return locale === 'en' ? '<0.1' : '<0,1';
  return n.toLocaleString(locale === 'en' ? 'en-GB' : 'it-IT', { maximumFractionDigits: 1 });
}

/** Tokens and share of the week, the cost of a row: the same words for every source. */
function spend(tr: Tr, row: JobRow, locale: string, quotaOf: (usd: number) => string): string[] {
  const parts: string[] = [];
  if (row.tokens) parts.push(tr('agentsJobs.meta.tokens', { n: shortTokens(row.tokens, locale) }));
  if (row.weekPct) parts.push(tr('agentsJobs.meta.week', { n: pct(row.weekPct, locale) }));
  if (row.costUsd && row.tone !== 'live') parts.push(tr('agentsJobs.meta.cost', { share: quotaOf(row.costUsd) }));
  return parts;
}

export function metaOf(tr: Tr, row: JobRow, locale: string, now: number, quotaOf: (usd: number) => string): string {
  const parts: string[] = [];
  if (row.source === 'topic' || row.source === 'terminal') {
    parts.push(tr(row.source === 'topic' ? 'agentsJobs.src.topic' : 'agentsJobs.src.terminal'));
    if (row.project) parts.push(row.project);
    if (row.tone === 'you') parts.push(row.at !== null ? tr('agentsJobs.meta.waitingFor', { t: elapsed(tr, now - row.at) }) : tr('agentsJobs.meta.waitsYou'));
    if (row.tone === 'ok') parts.push(tr('agentsJobs.meta.finishedTurn'));
  } else if (row.source === 'outside' || row.source === 'subagent') {
    parts.push(row.runner ?? 'Claude');
    if (row.model) parts.push(row.model);
    if (row.project && row.title) parts.push(row.project);
    if (row.onCommand) parts.push(tr('agentsJobs.meta.onCommand'));
    parts.push(...spend(tr, row, locale, quotaOf));
  } else if (row.source === 'proxy') {
    parts.push(tr('agentsJobs.src.proxy'));
    if (row.account) parts.push(row.account);
    if (row.model) parts.push(row.model);
    if (row.project) parts.push(row.project);
    if (row.idleSince) parts.push(tr('agentsJobs.meta.idle', { t: elapsed(tr, now - row.idleSince) }));
    else if (row.activity) parts.push(row.activity.file ? tr(`agentsJobs.act.${row.activity.verb}.file`, { file: row.activity.file }) : tr(`agentsJobs.act.${row.activity.verb}`));
    if (row.requests) parts.push(row.requests === 1 ? tr('agentsJobs.meta.requestsOne') : tr('agentsJobs.meta.requests', { n: row.requests }));
    parts.push(...spend(tr, row, locale, quotaOf));
    if (row.tone === 'ok' && row.durationMs) parts.push(elapsed(tr, row.durationMs));
  } else if (row.source === 'queue') {
    // A job still in line has no executor yet: it is the hub's, and says so.
    const place = row.place ? tr(`agentsJobs.place.${row.place}`) : null;
    if (row.provider) parts.push(row.provider);
    // Where it runs, from the hub's own word; a job sent away may name no executor, the place says enough.
    if (place) parts.push(place);
    else if (!row.provider) parts.push(tr(row.tone === 'line' || row.tone === 'quota' ? 'agentsJobs.src.queue' : 'agentsJobs.meta.noExecutor'));
    // A job in line says what it waits on; the others where they work.
    const w = row.tone === 'line' ? row.waitsOn : undefined;
    if (w?.kind === 'reason') parts.push(tr('agentsJobs.meta.waitsOn', { why: w.why }));
    else if (w?.kind === 'macFree') parts.push(tr('agentsJobs.meta.macFree'));
    else if (w?.kind === 'after') parts.push(tr('agentsJobs.meta.after', { title: jobRowTitle(tr, w.row) }));
    else if (w?.kind === 'next') parts.push(tr('agentsJobs.meta.next'));
    else if (row.project && (row.title || row.repairOf)) parts.push(row.project);
    // How long it has waited in line: the hub's «when» column for a queued job.
    if ((row.tone === 'line' || row.tone === 'quota') && row.queuedAt) parts.push(tr('agentsJobs.meta.queuedFor', { t: elapsed(tr, now - row.queuedAt) }));
    if (row.tone === 'quota') parts.push(row.pausedWhy ? tr('agentsJobs.meta.paused', { why: row.pausedWhy }) : tr('agentsJobs.meta.restarts'));
    if (row.tone === 'failed' && row.exit !== null && row.exit !== undefined) parts.push(tr('agentsJobs.meta.exit', { n: row.exit }));
    if ((row.tone === 'ok' || row.tone === 'failed') && row.durationMs) parts.push(elapsed(tr, row.durationMs));
  } else {
    parts.push(tr('agentsJobs.src.workflow'));
    if (row.tone === 'you') {
      parts.push(row.at !== null ? tr('agentsJobs.meta.waitingFor', { t: elapsed(tr, now - row.at) }) : tr('agentsJobs.meta.waitsYou'));
    } else if (row.step) {
      parts.push(tr('agentsJobs.meta.step', { n: row.step.n, of: row.step.of }));
      if (row.step.title) parts.push(row.step.title);
    } else if (row.steps && row.steps.length && row.tone !== 'live') {
      parts.push(row.steps.length === 1 ? tr('agentsJobs.meta.phasesOne') : tr('agentsJobs.meta.phases', { n: row.steps.length }));
    }
    if (row.agents) parts.push(row.agents === 1 ? tr('agentsJobs.meta.agentsOne') : tr('agentsJobs.meta.agents', { n: row.agents }));
    parts.push(...spend(tr, row, locale, quotaOf));
    if (row.tone !== 'live' && row.tone !== 'you' && row.durationMs) parts.push(elapsed(tr, row.durationMs));
  }
  return parts.join(' · ');
}

export function rightOf(tr: Tr, row: JobRow, clock: (at: number) => string, now: number): string {
  if (row.tone === 'line' && row.rank) return tr('agentsJobs.rank', { n: row.rank });
  if (row.at === null) return '';
  if (row.tone === 'live' || row.tone === 'you') return elapsed(tr, now - row.at);
  return clock(row.at);
}

export const SECTION_TEXT: Record<SectionId, { label: string; hint?: string; tone?: string; Icon?: LucideIcon }> = {
  topics: { label: 'agentsJobs.section.topics', hint: 'agentsJobs.section.topics.hint' },
  outside: { label: 'agentsJobs.section.outside', hint: 'agentsJobs.section.outside.hint' },
  subagents: { label: 'agentsJobs.section.subagents', hint: 'agentsJobs.section.subagents.hint' },
  proxy: { label: 'agentsJobs.section.proxy', hint: 'agentsJobs.section.proxy.hint' },
  queue: { label: 'agentsJobs.section.queue', hint: 'agentsJobs.section.queue.hint' },
  workflows: { label: 'agentsJobs.section.workflows' },
  decide: { label: 'agentsJobs.section.decide', hint: 'agentsJobs.section.decide.hint', tone: STATUS_INK.wait, Icon: STATUS_ICON.wait },
  line: { label: 'agentsJobs.section.line', hint: 'agentsJobs.section.line.hint' },
  quota: { label: 'agentsJobs.section.quota', hint: 'agentsJobs.section.quota.hint' },
  failed: { label: 'agentsJobs.section.failed', hint: 'agentsJobs.section.failed.hint', tone: STATUS_INK.danger, Icon: X },
  today: { label: 'agentsJobs.section.today' },
  yesterday: { label: 'agentsJobs.section.yesterday' },
};

/** The testid a Topics row keeps from the list it came from (BGVIS-03 counts them). */
export function rowTestId(row: JobRow): string {
  if (row.source === 'topic' || row.source === 'terminal') {
    return row.tone === 'live' ? 'active-agent-row' : row.tone === 'you' ? 'awaiting-agent-row' : 'finished-agent-row';
  }
  return 'agents-jobs-row';
}

/** The row's own verbs (open, timeline, withdraw) plus copies of what it shows. */
export function useJobRowMenu(row: JobRow, { onOpen, onAutomation, onTimeline, onWithdraw }: {
  onOpen?: () => void;
  onAutomation?: () => void;
  onTimeline?: () => void;
  onWithdraw?: () => void;
}) {
  const tr = useT();
  const title = jobRowTitle(tr, row);
  const copy = useCopyWithToast();
  return useObjectMenu({
    label: title,
    testId: 'agents-jobs-row-menu',
    items: [
      onOpen && { id: 'open', label: tr(row.source === 'terminal' ? 'agentsJobs.openTerminal' : 'agentsJobs.openChat'), icon: ChevronRight, run: onOpen },
      onAutomation && { id: 'open-automation', label: tr('agentsJobs.openAutomations'), icon: Workflow, run: onAutomation },
      onTimeline && { id: 'timeline', label: tr('agentsJobs.timeline'), icon: Clock, run: onTimeline },
      !!title && { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(title), separated: true },
      row.target && { id: 'copy-id', label: tr('objectMenu.copyId'), icon: Hash, run: () => copy(row.target!.id) },
      onWithdraw && { id: 'withdraw', label: tr('agentsJobs.withdraw'), icon: X, run: onWithdraw, separated: true },
    ],
  });
}
