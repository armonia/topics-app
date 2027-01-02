/**
 * WHAT THE INBOX LISTS, as data (notifications-redesign, design section 9.2,
 * ATTN-09). Pure: the attention rows, the topics, the roster and the board's
 * cards in, the two sections and the quiet line out. The panel only draws it.
 *
 *   - «Waiting for you»: the `needs-you` subjects, the OLDEST first: whoever
 *     has waited longest comes first. They have no "mark seen": only the
 *     answer switches them off.
 *   - «Finished»: the `finished` subjects not seen, the most RECENT first.
 *     Each carries the epoch and the turn it shows, so «Mark seen» and «Mark
 *     all seen» send exactly what was listed (a newer epoch stays lit).
 *   - the quiet line: how many subjects are in background and at work. It is
 *     not a number of the button: it answers "what is it doing?" without
 *     turning it into an alert.
 *
 * The rows are the chrome's subjects (`chromeAttentionSubjects`): the inbox
 * lists what the Dock counts, and says «nothing to look at» only when that
 * number is zero (NOTIF-ONE-02).
 */
import type { Topic, TerminalSessionInfo } from '../types';
import { topicSubject, type AttentionReason, type AttentionSeenItem, type AttentionTask } from '../../../shared/attention';
import { notificationTargetUrl } from '../../../shared/notification-log';
import { attentionOf, type AttentionRows } from '../state/attention';
import { chromeAttentionSubjects } from '../state/attentionTotal';
import { familyLabelForPath } from './boardProjectsStore';
import { cardsById } from './cardsById';

export type InboxKind = 'chat' | 'terminal' | 'card' | 'job';

export interface InboxItem {
  subject: string;
  kind: InboxKind;
  id: string;
  title: string;
  /** The project's name, when the subject has one. */
  project: string | null;
  /** When the subject entered its state (ms). */
  since: number;
  tier: 'needs-you' | 'error' | 'done';
  reason: AttentionReason | null;
  /** The second line: the question, the tool, the reason of the park, the error, the last message. */
  detail: string | null;
  /** Unread messages of a chat: «3 messages» when more than one. */
  unread: number;
  /** What a seen of this row sends: the epoch and the turn the row shows. */
  seen: AttentionSeenItem;
  /** Where Enter takes you: a deep link (chat, card), or null for a terminal (opened by session). */
  url: string | null;
  /** A chat's permission the row can answer in place: its session and the tool call. */
  permission: { sessionKey: string; toolCallId: string } | null;
}

export interface InboxQuietItem {
  subject: string;
  kind: InboxKind;
  id: string;
  title: string;
  /** The first task in flight, to say what it is waiting on («Agent: verify render»). */
  firstTask: AttentionTask | null;
  url: string | null;
  /** Its turn is closed and it waits on that work: the pending loader, not the working one. */
  pending?: boolean;
}

export interface InboxModel {
  waiting: InboxItem[];
  finished: InboxItem[];
  /** At work: a turn open, or a job a closed turn left running. */
  working: InboxQuietItem[];
}

interface CardRef {
  id: string;
  text: string;
}

/** The name of a subject, or null for a chat that is gone or archived. */
function titleOf(kind: InboxKind, id: string, topics: Record<string, Topic>, terminals: ReadonlyMap<string, TerminalSessionInfo>, cards: readonly CardRef[]): string | null {
  if (kind === 'chat') {
    const t = topics[id];
    return !t || t.archived ? null : t.name || id;
  }
  if (kind === 'terminal') return terminals.get(id)?.name || id;
  // A failed job has no name here: its row says what failed (the attention detail).
  if (kind === 'job') return id;
  return cardsById(cards).get(id)?.text?.split('\n')[0]?.trim() || id;
}

/** The project a row names. Asked for the lit rows only: a row at work does not show it. */
function projectOf(kind: InboxKind, id: string, topics: Record<string, Topic>, terminals: ReadonlyMap<string, TerminalSessionInfo>): string | null {
  if (kind === 'chat') {
    const t = topics[id];
    return t?.projectPath && !t.standalone ? familyLabelForPath(t.projectPath) : null;
  }
  // A card's board is named on the card itself, in its drawer: the row says the card.
  const cwd = kind === 'terminal' ? terminals.get(id)?.cwd : null;
  return cwd ? familyLabelForPath(cwd) : null;
}

/** Where Enter takes you: a deep link for a chat or a card; a terminal opens by session. */
function urlOf(kind: InboxKind, id: string): string | null {
  return kind === 'chat' ? notificationTargetUrl('topic', id) : kind === 'card' ? notificationTargetUrl('task', id) : null;
}

/** A chat's permission from the bridge, answerable from the row: the chat's session and the call. */
function permissionOf(kind: InboxKind, id: string, reason: AttentionReason | null, call: string | null, topics: Record<string, Topic>): InboxItem['permission'] {
  const sessionKey = kind === 'chat' ? topics[id]?.sessionKey : undefined;
  return reason === 'permission' && call && sessionKey ? { sessionKey, toolCallId: call } : null;
}

function kindOf(subject: string): { kind: InboxKind; id: string } | null {
  const at = subject.indexOf(':');
  if (at <= 0) return null;
  const prefix = subject.slice(0, at);
  const id = subject.slice(at + 1);
  if (!id) return null;
  if (prefix === 'topic') return { kind: 'chat', id };
  if (prefix === 'terminal') return { kind: 'terminal', id };
  if (prefix === 'task') return { kind: 'card', id };
  if (prefix === 'job') return { kind: 'job', id };
  return null;
}

export function inboxModel(
  rows: AttentionRows,
  topics: Record<string, Topic>,
  terminalSessions: readonly TerminalSessionInfo[],
  cards: readonly CardRef[],
  /** The chats that wait for the person by name with no question open, and what for (`useAsksByName`): the same fact as an amber row. */
  byName: ReadonlyMap<string, string> = new Map(),
): InboxModel {
  const terminals = new Map(terminalSessions.map((t) => [t.id, t]));
  const waiting: InboxItem[] = [];
  const finished: InboxItem[] = [];
  for (const s of chromeAttentionSubjects(rows, topics, terminalSessions)) {
    const a = attentionOf(rows, s.key);
    const title = titleOf(s.kind, s.id, topics, terminals, cards);
    if (title === null || !a.lit) continue;
    const item: InboxItem = {
      subject: s.key,
      kind: s.kind,
      id: s.id,
      title: s.kind === 'job' ? a.detail || title : title,
      project: projectOf(s.kind, s.id, topics, terminals),
      since: a.since,
      tier: a.tier as InboxItem['tier'],
      reason: a.reason,
      detail: a.detail,
      unread: a.unread,
      seen: { subject: s.key, epoch: a.epoch, turnAt: a.lastTurnAt },
      url: urlOf(s.kind, s.id),
      permission: permissionOf(s.kind, s.id, a.reason, a.permissionCall, topics),
    };
    (a.tier === 'needs-you' ? waiting : finished).push(item);
  }
  for (const [id, ask] of byName) {
    const title = titleOf('chat', id, topics, terminals, cards);
    const subject = topicSubject(id);
    if (title === null || waiting.some((i) => i.subject === subject)) continue;
    // One row for one chat: what it asks says more than that it finished.
    const at = finished.findIndex((i) => i.subject === subject);
    const [news] = at < 0 ? [] : finished.splice(at, 1);
    waiting.push({
      subject, kind: 'chat', id, title, project: projectOf('chat', id, topics, terminals), since: news?.since ?? (Date.parse(topics[id]!.updatedAt) || 0),
      tier: 'needs-you', reason: 'question', detail: ask || null, unread: news?.unread ?? 0, seen: news?.seen ?? { subject, epoch: 0 }, url: urlOf('chat', id), permission: null,
    });
  }
  waiting.sort((x, y) => x.since - y.since);
  finished.sort((x, y) => y.since - x.since);

  const working: InboxQuietItem[] = [];
  for (const [subject, row] of rows) {
    if (row.state !== 'working') continue;
    const a = attentionOf(rows, subject);
    const k = kindOf(subject);
    if (!k) continue;
    const title = titleOf(k.kind, k.id, topics, terminals, cards);
    if (title === null) continue;
    const item: InboxQuietItem = {
      subject, kind: k.kind, id: k.id, title,
      firstTask: a.background.find((t) => !t.recurring) ?? a.background[0] ?? null,
      url: urlOf(k.kind, k.id),
    };
    working.push(item);
  }
  return { waiting, finished, working };
}

/**
 * The foot's rows: the sessions of Topics at work, as the System level and the
 * identity pill count them (`activeAgentRowsFrom`), each with the first job it
 * waits on. One rule for «who is at work», whoever asks (`state/atWork`).
 */
export function quietItemsOf(
  rows: readonly { id: string; kind: 'terminal' | 'topic'; label: string; pending?: boolean }[],
  attention: AttentionRows,
): InboxQuietItem[] {
  return rows.map((r) => {
    const kind: InboxKind = r.kind === 'topic' ? 'chat' : 'terminal';
    const subject = `${r.kind}:${r.id}`;
    const a = attentionOf(attention, subject);
    return {
      subject, kind, id: r.id, title: r.label || r.id,
      firstTask: a.background.find((t) => !t.recurring) ?? a.background[0] ?? null,
      url: urlOf(kind, r.id),
      ...(r.pending ? { pending: true } : {}),
    };
  });
}

/** A scheduled job whose last round failed: it waits for a look, unlike a turn that is just finished. */
export const isFailedRound = (item: Pick<InboxItem, 'kind' | 'tier'>): boolean => item.kind === 'job' && item.tier === 'error';

/** The seen items of «Mark all seen»: exactly the finished rows listed. A failed automation is counted, not listed among them. */
export function markAllSeenItems(model: InboxModel): AttentionSeenItem[] {
  return model.finished.filter((f) => !isFailedRound(f)).map((f) => f.seen);
}

/** A history row's day, for the «History» tab's groups: today, yesterday, or the date. */
export function historyDayKey(iso: string, now: number): 'today' | 'yesterday' | string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const day = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const diff = Math.round((day(now) - day(t)) / 86_400_000);
  if (diff <= 0) return 'today';
  if (diff === 1) return 'yesterday';
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
