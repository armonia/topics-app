/**
 * WHAT A CHAT WITH NO TURN OPEN WAITS FOR, in one sentence (CHAT-WORK-02): the
 * line over the field and the chat's row in the column say it from here, so the
 * two never tell different waits.
 */
import '../lib/chatWorkWords';
import '../lib/i18n-local-waits-words';
import type { CloseState, CloseWait } from '../../../shared/close-state';
import { isToday, waitText, waitTime } from '../components/Chat/closeWaits';
import type { useT } from '../hooks/useT';
import type { RowState } from '../lib/rowState';
import { runsCommand } from './backgroundWork';
import type { OwnWait } from './chatOwnWaits';
import { askOfOwner } from '../../../shared/ask-of-owner';
import { standingOf, type StandingKind } from './chatStanding';
import type { ChatWait } from './chatWaits';

type Tr = ReturnType<typeof useT>;
export const many = (tr: Tr, key: string, n: number) => tr(n === 1 ? `${key}One` : key, { n: String(n) });

/** What is known of the work and the waits of a chat. */
export interface WaitFacts {
  agents: number; atWork: number; commands: number; questions: number;
  agentNames: readonly string[]; agentsSince?: number;
  own: readonly OwnWait[];
  resuming: boolean;
}

/** Why nobody is at work, for the waits whose own words would not say it. */
const STOPPED_WHY: Partial<Record<CloseWait['kind'], string>> = { unfinished: 'chat.standing.why.unfinished' };

/** Waits the first row names; the list behind the panel has them all. */
const NAMED = 2;

/** The chat's own state, with no turn open. */
export interface Said {
  kind: StandingKind;
  /** The same, as a fact of the one table (`lib/rowState`): what says its sign. */
  fact: RowState;
  /** It asks and goes on: its agents or its commands work. */
  going?: boolean;
  text: string;
  /** The same with no preamble, where the line is too narrow for the whole of it. */
  brief?: string;
  links?: readonly CloseWait[];
  /** Until when, or since when (ms): never both. */
  until?: string;
  since?: number;
  trouble?: string;
  /** Nobody is at work on it: a card moved by hand, a page left open. The moving squares would say somebody is. */
  still?: boolean;
  /** All there is, is a page its agent drives: its sign is the globe. */
  page?: boolean;
  /** What this sentence already names is not named again beside it. */
  names?: 'agents' | 'own' | 'waits';
}

function listed(tr: Tr, waits: readonly { label: string }[]): string {
  const more = waits.length - NAMED;
  const shown = waits.slice(0, NAMED).map((w) => w.label).join(', ');
  return more > 0 ? `${shown} ${more === 1 ? tr('chat.closeWaitMoreOne') : tr('chat.closeWaitMore', { n: String(more) })}` : shown;
}

/** What the chat waits for, from the most telling fact on record. With none, «Waiting» and no guess. */
function waitsFor(tr: Tr, locale: string, c: WaitFacts, others: readonly ChatWait[], settling: readonly CloseWait[]): Said {
  // A command of its own that runs is work; anything else it stands on is a wait.
  const base = { kind: 'onItsOwn', fact: c.commands > 0 || runsCommand(others) ? 'working' : 'waiting' } as const;
  if (c.atWork) {
    const only = c.atWork === 1 && c.agentNames.length === 1 ? c.agentNames[0] : undefined;
    return { ...base, text: only ? tr('chat.now.agentNamed', { name: only }) : tr('chat.now.agents', { n: String(c.atWork) }), ...(c.agentsSince ? { since: c.agentsSince } : {}), ...(only ? { names: 'agents' as const } : {}) };
  }
  const own = c.own.find((w) => !w.expired);
  // A wait on this computer is known by the file it looks at, and «Waits for: ready.txt» gives no reason: a
  // chat that waits for hours read as one that had stopped (reported 02/01). What the agent said it waits for does.
  const byFile = own ? own.kind === 'local' : others.length > 0 && others.every((w) => w.kind === 'local');
  const told = byFile ? settling.filter((w) => w.label && w.kind !== 'parent') : [];
  if (told.length) return { ...base, text: tr('chat.standing.waitsFor', { what: listed(tr, told) }), names: own ? 'own' : 'waits', ...(own ? { until: own.until } : {}) };
  if (own) return { ...base, text: own.text, until: own.until, names: 'own', ...(own.trouble ? { trouble: own.trouble } : {}) };
  if (byFile) return { ...base, text: tr('localWait.short.process'), names: 'waits' };
  if (others.length) {
    const since = Math.min(...others.map((w) => w.since ?? Infinity));
    return { ...base, text: tr('chat.standing.waitsFor', { what: listed(tr, others) }), names: 'waits', ...(Number.isFinite(since) ? { since } : {}) };
  }
  if (c.agents) return { ...base, text: many(tr, 'chat.standing.agentsWait', c.agents) };
  if (c.commands) return { ...base, text: many(tr, 'chat.standing.commands', c.commands) };
  if (c.resuming) return { ...base, text: tr('chat.standing.resuming') };
  if (settling.length && settling.every((w) => w.kind === 'parent')) {
    const name = { name: waitText(settling[0]!, tr, locale) };
    return { ...base, text: tr('chat.standing.parent', name), brief: tr('chat.standing.parentBrief', name) };
  }
  const hour = settling.length === 1 && settling[0]!.kind === 'time' ? settling[0]!.at : undefined;
  if (hour) return { ...base, text: tr(isToday(hour) ? 'chat.now.resumesAt' : 'chat.now.resumesOn', { at: waitTime(hour, locale) }) };
  return settling.length ? { ...base, text: tr('chat.closeWaiting'), links: settling } : { ...base, text: tr('chat.now.waits') };
}

/** How a chat with no turn open stands, as one sentence; null at rest. */
export function saidOf(tr: Tr, locale: string, state: CloseState | null | undefined, owner: string | null, c: WaitFacts, others: readonly ChatWait[]): Said | null {
  const busy = c.agents + others.length + c.commands > 0 || c.own.some((w) => !w.expired) || c.resuming;
  const standing = standingOf(state, false, busy);
  if (standing?.kind === 'needsYou') {
    const people = standing.waits.filter((w) => w.kind === 'person');
    const asked = people.length < standing.waits.length || c.questions > 0;
    const ask = asked ? null : askOfOwner(state, owner);
    if (ask !== null) return { kind: 'needsYou', fact: 'needs-you', going: busy, text: ask ? tr('chat.standing.asksYou', { what: ask }) : tr('chat.standing.questionsOne') };
    // Somebody else, or another chat: a wait like the others.
    return { kind: 'needsYou', fact: asked ? 'needs-you' : 'waiting', going: busy, text: asked ? many(tr, 'chat.standing.questions', Math.max(1, c.questions)) : tr('chat.standing.waitsFor', { what: people.map((w) => waitText(w, tr, locale)).join(', ') }) };
  }
  if (standing?.kind === 'onItsOwn' || busy) return { ...waitsFor(tr, locale, c, others, standing?.waits ?? []), still: !busy };
  if (standing?.kind === 'stopped') {
    const w = standing.waits.find((x) => x.kind !== 'goal');
    // The field already says it, with «Try again» (`ChatInput`).
    if (w?.kind === 'answer') return null;
    const key = w && STOPPED_WHY[w.kind];
    return { kind: 'stopped', fact: 'still', text: tr('chat.standing.stoppedFor', { why: !w ? tr('chat.standing.nobody') : key ? tr(key) : tr('chat.standing.why.waits', { what: waitText(w, tr, locale) }) }) };
  }
  if (standing) {
    // Finished, and still here: the cards that keep it from archiving itself are named.
    const kept = state?.keptBy;
    return kept?.length
      ? { kind: 'finished', fact: 'still', text: tr('chat.standing.finishedKept'), links: kept }
      : { kind: 'finished', fact: 'still', text: tr('chat.standing.finished') };
  }
  // A wait that ran out with nothing else to say: the mail did not come.
  const lapsed = c.own.find((w) => w.expired);
  return lapsed ? { kind: 'onItsOwn', fact: 'waiting', text: lapsed.text, until: lapsed.until, names: 'own', still: true } : null;
}

/** The sentence whole, for a surface with no links to draw. */
export const saidWords = (said: Said, tr: Tr, locale: string): string =>
  [said.text, said.links?.map((w) => waitText(w, tr, locale)).join(', ')].filter(Boolean).join(' ');
