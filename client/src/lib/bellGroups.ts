/**
 * THE BELL'S RULE (hub-smistamento, «Campanella»; HUBBR-06). Pure: the inbox of
 * Topics, the board's cards and the hub's readings in, the panel out. See
 * `bellLayout`: five rows on top, the automations that failed under them, the rest of what waits in folded groups,
 * everything that asks nothing under «Other», the finished chats in History.
 */
import { whyNotPersonNow } from './personRule';
import { waitsOnPerson } from './waitsOnPerson';
import { isStaleWait, type NeedsYouRow } from '../../../shared/needs-you';
import type { TurnCard } from '../../../shared/person-turns';
import type { BoardTask } from './board';
import type { HealthProblem } from '../../../shared/agents-health';
import type { OpenQuestion } from '../../../shared/open-questions';
import { noticeTypeOfSubject } from '../../../shared/notice-routing';
import type { WaitOnPerson } from '../../../shared/waits-on-person';
import type { CardReviewPlace } from '../../../shared/review-place-field';
import { saidThing, soundsAlike, type SaidThing } from './bellSameThing';
import { type StandingCard } from './boardTabCounts';
import type { Topic } from '../types';
import { isFailedRound, type InboxItem } from './inboxModel';
import {
  firingAlerts, quotaLines, servicesDown, waitingItems,
  type AccountEvent, type Contradiction, type FailedJob, type FiringAlert, type QuotaLine, type ServiceDown, type WaitingItem,
} from './hubSystem';
import type { HubLiveState } from '../state/hubLive';
import { machineAlerts, quotaOutlooks, type MachineAlert, type QuotaOutlook } from './hubSignals';
import type { AutomationWait } from './hubGates';

/** The groups that make the number, in the order they are drawn: four, by what the answer costs, never by who asks. */
export const COUNTED_GROUPS = ['irreversible', 'chat', 'visual', 'decisions'] as const;
/** The groups under «Other», which ask nothing now; `similar` alone still counts: a likeness of words is only a guess. */
export const OTHER_GROUPS = ['similar', 'sorted', 'stale', 'cards', 'broken', 'automations', 'look', 'quota', 'system'] as const;
export type OtherGroupKey = (typeof OTHER_GROUPS)[number];
export type BellGroupKey = (typeof COUNTED_GROUPS)[number] | OtherGroupKey;

/** At or above this share of a window a quota goes in the bell: Topics holds the cards at 90%. */
const QUOTA_BELL_AT = 90;

/** The alert source of a project over its weekly budget: it goes in «To look at», the others are quotas. */
const PROJECT_BUDGET_SOURCE = 'soglia-progetto'; // allow-italian: the hub's wire value

export type BellEntry =
  | { source: 'topics'; key: string; item: InboxItem }
  | { source: 'waiting'; key: string; item: WaitingItem }
  | { source: 'automation'; key: string; automation: AutomationWait }
  | { source: 'failed'; key: string; job: FailedJob }
  | { source: 'service'; key: string; service: ServiceDown }
  | { source: 'quota'; key: string; quota: QuotaLine }
  | { source: 'outlook'; key: string; outlook: QuotaOutlook }
  | { source: 'machine'; key: string; machine: MachineAlert }
  | { source: 'alert'; key: string; alert: FiringAlert }
  | { source: 'account'; key: string; event: AccountEvent }
  | { source: 'contradiction'; key: string; item: Contradiction }
  | { source: 'health'; key: string; problem: HealthProblem }
  | { source: 'card'; key: string; card: BellCard }
  | { source: 'needs-you'; key: string; row: NeedsYouRow }
  | { source: 'open-question'; key: string; question: OpenQuestion; chatName: string; sessionKey: string; card?: { id: string; projectId: string } };

/** An open question with the chat it was asked in, or the card (`chatName` is then its title): what the bell lists and answers. */
export interface BellOpenQuestion { question: OpenQuestion; chatName: string; sessionKey: string; card?: { id: string; projectId: string } }

/**
 * The open questions whose chat is still here. The chat is read by its id, the
 * key of the map: searching the map's values copied all of it (16,000 topics,
 * 135 KB) once per question at every topic change.
 *
 * The ones of a card come from the card (`questionsOfCards`): its chat can be on another machine.
 */
export function questionsOfLiveChats(questions: readonly OpenQuestion[], topics: Readonly<Record<string, Topic>>): BellOpenQuestion[] {
  return questions.flatMap((question): BellOpenQuestion[] => {
    if (question.taskId) return [];
    const chat = topics[question.topicId];
    return chat && !chat.archived ? [{ question, chatName: chat.name, sessionKey: chat.sessionKey }] : [];
  });
}

/** What the cards ask while their agents work, by the card the board draws them on. */
export function questionsOfCards(cards: readonly Pick<BoardTask, 'id' | 'projectId' | 'text' | 'archived' | 'assignedTopicId' | 'openQuestions'>[]): BellOpenQuestion[] {
  return cards.flatMap((c) => (c.archived ? [] : c.openQuestions ?? []).map((question): BellOpenQuestion => ({
    question, chatName: c.text, sessionKey: c.assignedTopicId ? `topic:${c.assignedTopicId.slice(0, 8)}` : '', card: { id: c.id, projectId: c.projectId },
  })));
}

/** What the hub contributes to the bell; every list empty when there is no hub. */
export interface BellHub {
  waiting: WaitingItem[];
  /** The automations that need you (`needsYou` of the hub's automations), workflows at a gate included. */
  automations: AutomationWait[];
  failed: FailedJob[];
  services: ServiceDown[];
  quotas: QuotaLine[];
  /** The subscriptions that run out before their reset at today's pace. */
  outlooks: QuotaOutlook[];
  /** The Mac under strain, the PC that cannot be reached. */
  machines: MachineAlert[];
  alerts: FiringAlert[];
  accounts: AccountEvent[];
  contradictions: Contradiction[];
}

export const NO_HUB: BellHub = { waiting: [], automations: [], failed: [], services: [], quotas: [], outlooks: [], machines: [], alerts: [], accounts: [], contradictions: [] };

const isFull = (q: QuotaLine) => q.used >= QUOTA_BELL_AT || (q.fiveHour ?? 0) >= QUOTA_BELL_AT;

/** The parts the live topics carry (no request): waiting items, services, quotas, forecast, machines, alerts. */
export function liveBellHub(live: HubLiveState): Pick<BellHub, 'waiting' | 'services' | 'quotas' | 'outlooks' | 'machines' | 'alerts'> {
  return {
    waiting: waitingItems(live.attesa?.data),
    services: servicesDown(live.services?.data),
    quotas: quotaLines(live.pace?.data).filter(isFull),
    outlooks: quotaOutlooks(live.forecast?.data),
    machines: machineAlerts(live.mac?.data, live.pc?.data),
    alerts: firingAlerts(live.alerts?.data),
  };
}

/** A limit on every account stays news on the button this long; an expired token until it is renewed. */
const URGENT_LIMIT_MS = 3_600_000;

/**
 * The account events that light the button with the panel closed («the facts
 * that matter arrive by themselves»): a token the proxy could not renew (the
 * row offers «Renew») and, for an hour, every account at its limit or cap.
 * A switch, or one account at its limit while another works, is news for the
 * panel, not a reason to call the person.
 */
export function urgentAccountEvents(events: readonly AccountEvent[], now: number): AccountEvent[] {
  return events.filter((e) => e.kind === 'token' || (e.kind === 'limit' && e.account === null && now - e.at < URGENT_LIMIT_MS));
}

/**
 * Whether a system problem asks something of the person: something does not
 * work (an error: a job nobody runs, a tool server down), or two sources
 * disagree and only the person can say which one counts. The rest (an index
 * near its limit, a chat with no name) is housekeeping: listed, never counted.
 */
export function healthAsks(problem: Pick<HealthProblem, 'severity' | 'type'>): boolean {
  return problem.severity === 'error' || problem.type === 'source-contradiction';
}

export interface BellGroup {
  key: BellGroupKey;
  entries: BellEntry[];
}

/** What the rule reads of a board card. */
export interface BellCard {
  id: string;
  text: string;
  status: string;
  projectId?: string | null;
  archived: boolean;
  humanAsk?: string;
  humanAskClass?: string | null;
  /** Whether the card is the person's: the server's answer, the one the board and its badge read. */
  reviewPlace?: CardReviewPlace;
  waitOnPerson?: WaitOnPerson | null;
  dispatchState?: BoardTask['dispatchState'];
  openQuestions?: TurnCard['openQuestions'];
  reviewAt: string | null;
  updatedAt?: string | null;
  assignedTopicId?: string | null;
  answeredHere?: boolean;
}

/** What a card asks, in the asker's own words; null when it only waits for an approval. */
export function cardAsk(card: Pick<BellCard, 'status' | 'reviewPlace' | 'openQuestions' | 'humanAsk' | 'waitOnPerson'>): string | null {
  const place = card.status === 'review' && card.reviewPlace?.section === 'you' ? card.reviewPlace.reason.vars.question : null;
  return [place, card.openQuestions?.[0]?.question, card.humanAsk, card.waitOnPerson?.detail].find((s) => s?.trim())?.trim() ?? null;
}

/** The panel as drawn: what counts (`top` then `groups`), what does not (`other`, but for its `similar`), and the finished, which live in History. */
export interface BellLayout {
  top: BellEntry[];
  /** The automations whose last round failed, one row each: in sight and in the number, apart from what one answers (AUTO-05). */
  failed: BellEntry[];
  groups: BellGroup[];
  other: BellGroup[];
  finished: InboxItem[];
  /** THE ONE NUMBER: `top` plus `failed`, the entries of `groups` and of `similar`. Button, «Now» tab, Dock and tray all say it. */
  total: number;
}

/** How many rows are on top, with their actions. */
export const BELL_TOP = 5;
/** A deadline this near goes first. */
const DUE_SOON_MS = 48 * 3_600_000;

/** The order of the cards that wait for the person, by the class of their question. WHO waits is the board's to say. */
const CARD_RANK: Record<string, number> = { money: 2, people: 3, public: 4, irreversible: 5, visual: 7 };
const RANK = { due: 0, blocked: 1, account: 1.5, chat: 6, decision: 7.5, hub: 8 } as const;

/** Where a thing that waits goes, by the class of its question: money, people and the public cannot be taken back either. */
function groupOfClass(askClass: string | null | undefined): BellGroupKey {
  if (askClass === 'visual') return 'visual';
  return CARD_RANK[askClass ?? ''] === undefined ? 'decisions' : 'irreversible';
}

interface Counted { entry: BellEntry; group: BellGroupKey; rank: number; due: number | null; since: number }

const LATEST = Number.MAX_SAFE_INTEGER;
/** The hub's items about money and about the public. */
const HUB_NO_UNDO: ReadonlySet<string> = new Set(['spesa', 'pubblico']); // allow-italian: the hub's wire values
const sameWords = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const msOf = (iso: string | null | undefined) => (iso ? Date.parse(iso) || LATEST : LATEST);

/**
 * A login of an account only the person can give back. The proxy renews tokens
 * by itself, so `auth-expired` is logged after that failed; a refresh that
 * failed on a passing error is retried by the proxy and asks nothing.
 */
export function asksForLogin(event: AccountEvent): boolean {
  if (event.kind !== 'token') return false;
  return !(event.type === 'refresh-failed' && (event.latest as { retriable?: unknown } | undefined)?.retriable === true);
}

const accountEntry = (event: AccountEvent): BellEntry => ({ source: 'account', key: `account:${event.key}`, event });

const topicsEntry = (item: InboxItem): BellEntry => ({ source: 'topics', key: item.subject, item });
const cardEntry = (card: BellCard): BellEntry => ({ source: 'card', key: `card:${card.id}`, card });
const waitingEntry = (item: WaitingItem): BellEntry => ({ source: 'waiting', key: `hub:${item.id}`, item });
const automationEntry = (automation: AutomationWait): BellEntry => ({ source: 'automation', key: `automation:${automation.key}`, automation });

function compareCounted(a: Counted, b: Counted): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank === RANK.due) return a.due! - b.due!;
  return a.since - b.since;
}

/** An automation nobody has switched on yet: nothing is stopped, it has never run. A workflow stopped on a step asks now. */
const isUnsignedJob = (item: InboxItem) => item.kind === 'job' && item.reason === 'parked';

/**
 * WHAT ONLY THE PERSON CAN ANSWER, EACH THING ONCE. Its cards are the ones the Board's tile and «Per te» count, by the
 * same rule (`whyNotPerson`); the others that stand on somebody go to «Other». A card's question, the turn its chat is
 * stopped on and the hub's note about it are that same card. Beside the cards: the chats that ask with no card, and what
 * the hub holds for the person. So the bell may say more than the Board, never less.
 *
 * A row is left out only for what is surely on another: the same card, the same question of the same chat, a note with
 * the same words. One that only sounds alike goes to `similar`, listed and counted.
 */
function countedOf(
  waiting: readonly InboxItem[],
  hub: BellHub,
  cards: readonly BellCard[],
  openQuestions: readonly BellOpenQuestion[],
  now: number,
): { counted: Counted[]; similar: BellEntry[]; sorted: BellEntry[]; old: BellEntry[] } {
  const out: Counted[] = [];
  const aside: Record<'similar' | 'sorted' | 'old', BellEntry[]> = { similar: [], sorted: [], old: [] };
  const add = (entry: BellEntry, group: BellGroupKey, rank: number, since: number, due: number | null = null) => out.push({ entry, group, rank, due, since });
  const known = new Map<string, 'waits' | 'closed' | 'open'>();
  const cardChats = new Set<string>();
  /** The words already on a row. */
  const said = new Set<string>();
  const things: SaidThing[] = [];
  const say = (text: string | null | undefined) => {
    const words = sameWords(text);
    if (!words || said.has(words)) return;
    said.add(words);
    things.push(saidThing(words));
  };

  const asked = new Map<string, BellOpenQuestion>();
  for (const o of openQuestions) if (o.card && !asked.has(o.card.id)) asked.set(o.card.id, o);
  for (const card of cards) {
    const { id } = card;
    // Every card stopped on somebody is seen here; the person's are the ones the Board's number counts, by the same rule.
    // Its agent stopped on a permission has a row of its own below, with the buttons that answer it.
    const standing = { ...card, workHeld: undefined, status: card.status as BoardTask['status'], dispatchState: card.dispatchState ?? null } as StandingCard;
    const waits = card.status !== 'done' && !card.archived && !standing.answeredHere && waitsOnPerson(standing);
    known.set(id, waits ? 'waits' : card.archived || card.status === 'done' ? 'closed' : 'open');
    if (!waits) continue;
    if (card.assignedTopicId) cardChats.add(card.assignedTopicId);
    const open = asked.get(id);
    const askClass = card.humanAskClass ?? open?.question.class;
    const since = msOf(card.reviewAt ?? card.updatedAt);
    const entry: BellEntry = open ? { source: 'open-question', key: `card:${id}`, ...open } : { source: 'card', key: `card:${id}`, card };
    const why = whyNotPersonNow(standing as unknown as BoardTask, now);
    if (why) { aside[why === 'old' ? 'old' : 'sorted'].push(entry); continue; }
    say(cardAsk(card));
    say(card.text);
    say(open?.question.question);
    add(entry, groupOfClass(askClass), CARD_RANK[askClass ?? ''] ?? RANK.decision, since);
  }

  for (const item of waiting) {
    if (isUnsignedJob(item)) continue;
    // A card is counted above, by the board's rule; a step sits in its card. One case the board's field does not carry:
    // the agent of a card in work, stopped on a permission or a plan until somebody says yes.
    if (item.kind === 'card') {
      if (known.get(item.id) === 'open' && (item.reason === 'permission' || item.reason === 'plan')) add(topicsEntry(item), 'decisions', RANK.blocked, item.since);
      continue;
    }
    if (item.kind === 'job') { add(topicsEntry(item), 'decisions', RANK.blocked, item.since); continue; }
    if (cardChats.has(item.id)) continue;
    say(item.detail);
    add(topicsEntry(item), 'chat', RANK.blocked, item.since);
  }
  for (const a of hub.automations.filter((w) => w.gate)) add(automationEntry(a), 'decisions', RANK.blocked, a.since ?? LATEST);
  for (const event of hub.accounts.filter(asksForLogin)) add(accountEntry(event), 'decisions', RANK.account, event.at);
  // Two chats that ask with the same words wait for two answers: only the same chat's own question is the same one.
  const ofChat = new Set(waiting.map((i) => `${i.id} ${sameWords(i.detail)}`));
  for (const o of openQuestions) {
    const own = `${o.question.topicId} ${sameWords(o.question.question)}`;
    if (o.card || cardChats.has(o.question.topicId) || ofChat.has(own)) continue;
    ofChat.add(own);
    say(o.question.question);
    add({ source: 'open-question', key: `open-question:${o.question.id}`, ...o }, 'chat', CARD_RANK[o.question.class ?? ''] ?? RANK.chat, msOf(o.question.createdAt));
  }
  for (const item of hub.waiting) {
    const words = sameWords(item.title);
    const card = item.taskId ? known.get(item.taskId) : undefined;
    if (isStaleWait(item, now) || card === 'waits' || card === 'closed' || said.has(words)) continue;
    const thing = saidThing(words);
    const alike = things.some((t) => soundsAlike(t, thing));
    say(words);
    if (alike) { aside.similar.push(waitingEntry(item)); continue; }
    add(waitingEntry(item), item.kind === 'vista' ? 'visual' : HUB_NO_UNDO.has(item.kind) ? 'irreversible' : 'decisions', RANK.hub, item.since ?? LATEST, item.due); // allow-italian: the hub's wire value
  }
  return { counted: out.map((c) => (c.due !== null && c.due - now <= DUE_SOON_MS ? { ...c, rank: RANK.due } : c)), ...aside };
}

/** The rows of `/api/needs-you` as they count when the Dock is set to that list: the same four groups. */
function listedOf(rows: readonly NeedsYouRow[]): Counted[] {
  // The list has the questions too: here they are the rows one answers from.
  return rows.filter((row) => !row.key.startsWith('question:')).map((row): Counted => ({
    entry: { source: 'needs-you', key: row.key, row },
    group: row.source === 'chat' ? 'chat' : groupOfClass(row.class), rank: RANK.hub, due: row.due, since: row.since ?? LATEST,
  }));
}

/** The phone's badge leaves the same ones out (`counts_on_bell` of the server). */
export { isStaleWait as isStale };

/** With the Dock on that list, each question of a card is a row of it. */
const cardQuestion = (o: BellOpenQuestion): Counted => ({
  entry: { source: 'open-question', key: `open-question:${o.question.id}`, ...o }, group: groupOfClass(o.question.class), rank: RANK.chat, due: null, since: msOf(o.question.createdAt),
});

/**
 * THE RULE of the bell, whole: who counts, who is on top, in which group the
 * rest goes and what lands in «Other». Every number on screen is read from here.
 * With `needsYou` rows (`dockCount` at `needs-you`) those rows are what counts,
 * so the panel keeps saying what the Dock says.
 */
export function bellLayout(input: {
  model: { waiting: readonly InboxItem[]; finished: readonly InboxItem[] };
  hub: BellHub;
  cards: readonly BellCard[];
  /** When the ages are measured; the clock of the call unless a test says. */
  now?: number;
  needsYou?: readonly NeedsYouRow[] | null;
  openQuestions?: readonly BellOpenQuestion[];
  health?: readonly HealthProblem[];
}): BellLayout {
  const { model, hub, cards, now = Date.now(), needsYou = null, openQuestions = [], health = [] } = input;
  // With the Dock on the list its rows are the waits; the automations stopped on a step are not in it.
  const listed = needsYou ? listedOf(needsYou) : [];
  const read = needsYou
    ? countedOf(model.waiting.filter((i) => i.kind === 'job'), NO_HUB, [], openQuestions.filter((o) => !o.card), now)
    : countedOf(model.waiting, hub, cards, openQuestions, now);
  const counted = needsYou ? [...read.counted, ...listed, ...openQuestions.filter((o) => o.card).map(cardQuestion)] : read.counted;
  counted.sort(compareCounted);
  const rest = counted.slice(BELL_TOP);
  const groups = COUNTED_GROUPS
    .map((key) => ({ key, entries: rest.filter((c) => c.group === key).map((c) => c.entry) }))
    .filter((g) => g.entries.length > 0);

  // A set, not a search of `counted` per card: this runs at every topic change, and a search that
  // built two strings per step cost 5 MB of garbage per call on a board with hundreds in review.
  const countedKeys = new Set([...counted.map((n) => n.entry), ...read.sorted, ...read.old].map((e) => e.key));
  const review = needsYou ? [] : cards.filter((c) => !c.archived && c.status === 'review' && !countedKeys.has(`card:${c.id}`) && !countedKeys.has(`task:${c.id}`));
  const inFeed = needsYou ? null : new Set(cards.map((c) => c.id));
  const steps = inFeed ? model.waiting.filter((i) => i.kind === 'card' && i.reason !== 'parked' && !inFeed.has(i.id)) : [];
  const budget = hub.alerts.filter((a) => a.source === PROJECT_BUDGET_SOURCE);
  const pace = hub.alerts.filter((a) => a.source !== PROJECT_BUDGET_SOURCE);
  const broken = (item: InboxItem) => !isFailedRound(item) && noticeTypeOfSubject(item.subject, 'finished') === 'broken';
  // A round that failed is no answer to give, and nobody would look for it: a backup that stopped is in sight until a
  // round ends well. A job Topics runs is in the hub's list too: one row, the one that says how many rounds failed.
  const faulty = new Set(hub.failed.map((job) => job.jobId));
  const failed: BellEntry[] = [
    ...hub.failed.map((job): BellEntry => ({ source: 'failed', key: `job:${job.key}`, job })),
    ...model.finished.filter((i) => isFailedRound(i) && !faulty.has(i.id)).map(topicsEntry),
  ];
  const waiting = new Set(hub.automations.map((w) => w.jobId));
  const rows: Record<OtherGroupKey, BellEntry[]> = {
    similar: read.similar,
    sorted: read.sorted,
    stale: needsYou ? [] : [...read.old, ...hub.waiting.filter((i) => isStaleWait(i, now)).sort((a, b) => a.since! - b.since!).map(waitingEntry)],
    // A step in review sits in its card, which is what the board counts: here it can still be opened.
    cards: [...review.map(cardEntry), ...steps.map(topicsEntry)],
    broken: [
      ...model.finished.filter(broken).map(topicsEntry),
      // A parked card (the launch failed) is not a question, but it must be somewhere.
      ...(needsYou ? [] : model.waiting.filter((i) => i.kind === 'card' && i.reason === 'parked' && !countedKeys.has(`card:${i.id}`)).map(topicsEntry)),
      ...hub.services.map((service): BellEntry => ({ source: 'service', key: `service:${service.id}`, service })),
      ...hub.machines.filter((m) => m.machine === 'pc').map((machine): BellEntry => ({ source: 'machine', key: `machine:${machine.machine}`, machine })),
    ],
    automations: [...model.waiting.filter((i) => isUnsignedJob(i) && (needsYou !== null || !waiting.has(i.id))).map(topicsEntry), ...(needsYou ? [] : hub.automations.filter((w) => !w.gate).map(automationEntry))],
    look: [
      ...hub.machines.filter((m) => m.machine === 'mac').map((machine): BellEntry => ({ source: 'machine', key: `machine:${machine.machine}`, machine })),
      ...budget.map((alert): BellEntry => ({ source: 'alert', key: `alert:${alert.id}`, alert })),
      ...hub.contradictions.map((item): BellEntry => ({ source: 'contradiction', key: item.id, item })),
    ],
    quota: [
      // The forecast first: it says what happens next, the windows nearly full say where it stands.
      ...hub.outlooks.map((outlook): BellEntry => ({ source: 'outlook', key: `outlook:${outlook.provider}`, outlook })),
      ...hub.quotas.map((quota): BellEntry => ({ source: 'quota', key: `quota:${quota.key}`, quota })),
      ...pace.map((alert): BellEntry => ({ source: 'alert', key: `alert:${alert.id}`, alert })),
      ...hub.accounts.filter((event) => needsYou !== null || !asksForLogin(event)).map(accountEntry),
    ],
    system: [...health.filter(healthAsks), ...health.filter((p) => !healthAsks(p))]
      .map((problem): BellEntry => ({ source: 'health', key: `health:${problem.id}`, problem })),
  };
  return {
    top: counted.slice(0, BELL_TOP).map((c) => c.entry),
    failed,
    groups,
    other: OTHER_GROUPS.map((key) => ({ key, entries: rows[key] })).filter((g) => g.entries.length > 0),
    finished: model.finished.filter((item) => !isFailedRound(item) && !broken(item)),
    total: counted.length + failed.length + read.similar.length,
  };
}

/** The entries of the groups, added up: the count on «Other» and on «Then». */
export const bellSum = (groups: readonly BellGroup[]): number => groups.reduce((n, g) => n + g.entries.length, 0);

/** What the number counts, in words: what one answers, and the automations that failed. */
export function numberWords(layout: Pick<BellLayout, 'total' | 'failed'>, tr: (key: string, vars?: Record<string, string | number>) => string): string {
  const broke = layout.failed.length;
  const asks = layout.total - broke;
  return [
    asks > 0 && (asks === 1 ? tr('inbox.number.aboutOne') : tr('inbox.number.about', { n: asks })),
    broke > 0 && (broke === 1 ? tr('inbox.number.failedOne') : tr('inbox.number.failed', { n: broke })),
  ].filter(Boolean).join(' · ');
}

/** Amber when something waits for an answer. */
export type BellTone = 'needs-you' | 'quiet';
export const bellTone = (layout: Pick<BellLayout, 'total'>): BellTone => (layout.total > 0 ? 'needs-you' : 'quiet');
