/**
 * THE BELL'S RULE (hub-smistamento, «Campanella»; HUBBR-06). Pure: the inbox of
 * Topics, the board's cards and the hub's readings in, the panel out. See
 * `bellLayout`: five rows on top, the rest of what waits in folded groups,
 * everything that asks nothing under «Other», the finished chats in History.
 */
import { isStaleWait, type NeedsYouRow } from '../../../shared/needs-you';
import { waitsBesideQuestions, type TurnCard } from '../../../shared/person-turns';
import type { BoardTask } from './board';
import type { HealthProblem } from '../../../shared/agents-health';
import type { OpenQuestion } from '../../../shared/open-questions';
import { noticeTypeOfSubject } from '../../../shared/notice-routing';
import type { WaitOnPerson } from '../../../shared/waits-on-person';
import type { CardReviewPlace } from '../../../shared/review-place-field';
import { waitsOnPerson } from './waitsOnPerson';
import type { Topic } from '../types';
import { isFailedRound, type InboxItem } from './inboxModel';
import {
  firingAlerts, quotaLines, servicesDown, waitingItems,
  type AccountEvent, type Contradiction, type FailedJob, type FiringAlert, type QuotaLine, type ServiceDown, type WaitingItem,
} from './hubSystem';
import type { HubLiveState } from '../state/hubLive';
import { machineAlerts, quotaOutlooks, type MachineAlert, type QuotaOutlook } from './hubSignals';
import type { AutomationWait } from './hubGates';

/** The groups that make the number, in the order they are drawn. */
export const COUNTED_GROUPS = ['blocked', 'failed', 'account', 'ask', 'irreversible', 'chat', 'visual', 'decisions', 'recent'] as const;
/** The groups under «Other», which ask nothing now. */
export const OTHER_GROUPS = ['stale', 'cards', 'broken', 'automations', 'look', 'quota', 'system'] as const;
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
  openQuestions?: TurnCard['openQuestions'];
  reviewAt: string | null;
  assignedTopicId?: string | null;
}

/** The panel as drawn: what counts (`top` then `groups`), what does not (`other`), and the finished, which live in History. */
export interface BellLayout {
  top: BellEntry[];
  groups: BellGroup[];
  other: BellGroup[];
  finished: InboxItem[];
  /** THE ONE NUMBER: `top` plus the entries of `groups`. Button, «Now» tab, Dock and tray all say it. */
  total: number;
}

/** How many rows are on top, with their actions. */
export const BELL_TOP = 5;
/** A deadline this near goes first. */
const DUE_SOON_MS = 48 * 3_600_000;

/** The order of the cards in review that wait for the person, by the class of their question. WHO waits is the field's to say. */
const CARD_RANK: Record<string, number> = { money: 2, people: 3, public: 4, irreversible: 5, visual: 7 };
const RANK = { due: 0, blocked: 1, account: 1.5, chat: 6, decision: 7.5, hub: 8 } as const;

/** Where a card that waits for the person goes, and how early. */
function placeOfCard(askClass: string | null | undefined): { group: BellGroupKey; rank: number } {
  const rank = CARD_RANK[askClass ?? ''];
  if (rank === undefined) return { group: 'decisions', rank: RANK.decision };
  return { group: rank <= CARD_RANK.public! ? 'ask' : askClass === 'visual' ? 'visual' : 'irreversible', rank };
}

interface Counted { entry: BellEntry; group: BellGroupKey; rank: number; due: number | null; since: number }

const LATEST = Number.MAX_SAFE_INTEGER;
const sameWords = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const msOf = (iso: string | null | undefined) => (iso ? Date.parse(iso) || LATEST : LATEST);

/** A question, a permission or a plan: the turn is stopped until the person answers. */
const stopsTheTurn = (item: InboxItem) => item.kind !== 'card'
  || item.reason === 'question' || item.reason === 'permission' || item.reason === 'plan';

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

/** The waits read from Topics and the hub; each thing once, whatever number of sources says it. */
function countedOf(
  waiting: readonly InboxItem[],
  failedRounds: readonly InboxItem[],
  hub: BellHub,
  cards: readonly BellCard[],
  openQuestions: readonly BellOpenQuestion[],
  now: number,
): Counted[] {
  const out: Counted[] = [];
  const cardsById = new Map(cards.map((c) => [c.id, c]));
  // A card that only asks while it works stops nobody: its questions are the rows, below.
  const goesOn = (item: InboxItem) => item.kind === 'card' && !!cardsById.get(item.id)?.openQuestions?.some((q) => q.question === item.detail);
  const blocked = waiting.filter((item) => stopsTheTurn(item) && !goesOn(item));
  const blockedCards = new Set(blocked.filter((item) => item.kind === 'card').map((item) => item.id));
  for (const item of blocked) out.push({ entry: topicsEntry(item), group: 'blocked', rank: RANK.blocked, due: null, since: item.since });
  for (const item of failedRounds) out.push({ entry: topicsEntry(item), group: 'failed', rank: RANK.blocked, due: null, since: item.since });
  for (const a of hub.automations.filter((w) => w.gate)) out.push({ entry: automationEntry(a), group: 'blocked', rank: RANK.blocked, due: null, since: a.since ?? LATEST });

  // The same words already said for a chat: a blocked row of it, or the question of the card it works on.
  const said = new Set<string>();
  for (const item of blocked) {
    const chat = item.kind === 'chat' ? item.id : item.kind === 'card' ? cardsById.get(item.id)?.assignedTopicId : null;
    if (chat && item.detail) said.add(`${chat}\n${sameWords(item.detail)}`);
  }
  for (const event of hub.accounts.filter(asksForLogin)) out.push({ entry: accountEntry(event), group: 'account', rank: RANK.account, due: null, since: event.at });
  const counted = new Set(blockedCards);
  for (const card of cards) {
    if (card.archived || card.status !== 'review' || !waitsOnPerson(card) || blockedCards.has(card.id)) continue;
    counted.add(card.id);
    if (!waitsBesideQuestions(card)) continue;
    const asked = (card.reviewPlace?.section === 'you' && card.reviewPlace.reason.vars.question) || card.humanAsk;
    if (card.assignedTopicId && asked) said.add(`${card.assignedTopicId}\n${sameWords(asked)}`);
    out.push({ entry: cardEntry(card), ...placeOfCard(card.humanAskClass), due: null, since: msOf(card.reviewAt) });
  }
  // A step in review: the board's list holds mother cards only, so its row is what says it waits.
  for (const item of waiting) {
    if (item.kind === 'card' && item.reason === 'review' && !cardsById.has(item.id)) out.push({ entry: topicsEntry(item), ...placeOfCard(null), due: null, since: item.since });
  }
  for (const o of openQuestions) {
    if (said.has(`${o.question.topicId}\n${sameWords(o.question.question)}`)) continue;
    out.push({
      entry: { source: 'open-question', key: `open-question:${o.question.id}`, ...o },
      ...(o.card ? placeOfCard(o.question.class) : { group: 'chat', rank: RANK.chat }), due: null, since: msOf(o.question.createdAt),
    });
  }
  for (const item of hub.waiting) {
    if (isStaleWait(item, now) || (item.taskId && counted.has(item.taskId))) continue;
    out.push({ entry: waitingEntry(item), group: 'recent', rank: RANK.hub, due: item.due, since: item.since ?? LATEST });
  }
  return out.map((c) => (c.due !== null && c.due - now <= DUE_SOON_MS ? { ...c, rank: RANK.due } : c));
}

/** The phone's badge leaves the same ones out (`countsOnBell`). */
export { isStaleWait as isStale };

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
  // The list has the questions too: here they are the rows one answers from.
  const listed = needsYou?.filter((row) => !row.key.startsWith('question:'));
  // An automation stopped on the person's ok is not in the needs-you list: it is read here in either mode.
  const failedRounds = model.finished.filter(isFailedRound);
  let counted = countedOf(needsYou ? model.waiting.filter((i) => i.kind === 'job') : model.waiting, failedRounds, needsYou ? NO_HUB : hub, needsYou ? [] : cards, openQuestions, now);
  if (listed) {
    counted = [...counted, ...listed.map((row): Counted => ({
      entry: { source: 'needs-you', key: row.key, row }, group: 'blocked', rank: RANK.hub, due: row.due, since: row.since ?? LATEST,
    }))];
  }
  counted.sort(compareCounted);
  const rest = counted.slice(BELL_TOP);
  const groups = COUNTED_GROUPS
    .map((key) => ({ key, entries: rest.filter((c) => c.group === key).map((c) => c.entry) }))
    .filter((g) => g.entries.length > 0);

  // A set, not a search of `counted` per card: this runs at every topic change, and a search that
  // built two strings per step cost 5 MB of garbage per call on a board with hundreds in review.
  const countedKeys = new Set(counted.map((n) => n.entry.key));
  const review = needsYou ? [] : cards.filter((c) => !c.archived && c.status === 'review' && !countedKeys.has(`card:${c.id}`) && !countedKeys.has(`task:${c.id}`));
  const budget = hub.alerts.filter((a) => a.source === PROJECT_BUDGET_SOURCE);
  const pace = hub.alerts.filter((a) => a.source !== PROJECT_BUDGET_SOURCE);
  const broken = (item: InboxItem) => !isFailedRound(item) && noticeTypeOfSubject(item.subject, 'finished') === 'broken';
  const rows: Record<OtherGroupKey, BellEntry[]> = {
    stale: needsYou ? [] : hub.waiting.filter((i) => isStaleWait(i, now)).sort((a, b) => a.since! - b.since!).map(waitingEntry),
    cards: review.map(cardEntry),
    broken: [
      ...hub.failed.map((job): BellEntry => ({ source: 'failed', key: `job:${job.key}`, job })),
      // A scheduled job that broke three times in a row (R24) sits with the other failures.
      ...model.finished.filter(broken).map(topicsEntry),
      // A parked card (the launch failed) is not a question, but it must be somewhere.
      ...(needsYou ? [] : model.waiting.filter((i) => i.kind === 'card' && i.reason === 'parked').map(topicsEntry)),
      ...hub.services.map((service): BellEntry => ({ source: 'service', key: `service:${service.id}`, service })),
      ...hub.machines.filter((m) => m.machine === 'pc').map((machine): BellEntry => ({ source: 'machine', key: `machine:${machine.machine}`, machine })),
    ],
    automations: needsYou ? [] : hub.automations.filter((w) => !w.gate).map(automationEntry),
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
    groups,
    other: OTHER_GROUPS.map((key) => ({ key, entries: rows[key] })).filter((g) => g.entries.length > 0),
    finished: model.finished.filter((item) => !isFailedRound(item) && !broken(item)),
    total: counted.length,
  };
}

/** The entries of the groups, added up: the count on «Other» and on «Then». */
export const bellSum = (groups: readonly BellGroup[]): number => groups.reduce((n, g) => n + g.entries.length, 0);

/** Amber when something waits for an answer. */
export type BellTone = 'needs-you' | 'quiet';
export const bellTone = (layout: Pick<BellLayout, 'total'>): BellTone => (layout.total > 0 ? 'needs-you' : 'quiet');
