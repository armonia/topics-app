/**
 * CONSECUTIVE MESSAGES WITH ONE SESSION ARE ONE ITEM OF THE CHAT.
 *
 * Only items that hold nothing else (`soloPeer`), one right after the other and
 * on the same day: a word of the agent or of the person between two of them, a
 * tool, a cost to read, a new day's divider, and the run stops there. Grouping
 * never hides anything that is not a message.
 *
 * The run keeps the id of its first item, and the ids of the others in
 * `mergedIds`, so a jump to any of them finds it (as `coalesceToolRuns`).
 */
import type { ChatMessage } from '../../types';
import type { CoalescedMessage } from './coalesceToolRun';
import { receivedEntries, sentEntries, soloPeer, type SessionMessageEntry } from './sessionMessageEntry';
import { partyKey } from '../../../../shared/session-message';

/** An item that is a run of messages with one session. */
export interface SessionRunItem extends CoalescedMessage {
  sessionRun?: CoalescedMessage[];
}

const sameDay = (a: ChatMessage, b: ChatMessage): boolean => new Date(a.timestamp).toDateString() === new Date(b.timestamp).toDateString();

/** A run already built for the same rows, so a new message elsewhere re-renders none of them. */
const built = new WeakMap<ChatMessage, SessionRunItem>();

function runOf(run: CoalescedMessage[]): SessionRunItem {
  const before = built.get(run[0]!);
  if (before?.sessionRun?.length === run.length && before.sessionRun.every((m, i) => m === run[i])) return before;
  const item: SessionRunItem = { ...run[0]!, mergedIds: run.flatMap((m) => m.mergedIds ?? [m.id]), sessionRun: run };
  built.set(run[0]!, item);
  return item;
}

export function groupSessionRuns(items: readonly CoalescedMessage[], carrierById: ReadonlyMap<string, string>): { items: SessionRunItem[]; carrierById: ReadonlyMap<string, string> } {
  const out: SessionRunItem[] = [];
  let carriers: Map<string, string> | null = null;
  for (let i = 0; i < items.length;) {
    const peer = soloPeer(items[i]!);
    let end = i + 1;
    while (peer !== null && end < items.length && soloPeer(items[end]!) === peer && sameDay(items[i]!, items[end]!)) end++;
    if (end - i === 1) { out.push(items[i]!); i = end; continue; }
    const run = runOf(items.slice(i, end));
    carriers ??= new Map(carrierById);
    for (const id of run.mergedIds!) carriers.set(id, run.id);
    out.push(run);
    i = end;
  }
  // Nothing grouped: the very same list, so nothing downstream runs again.
  return carriers ? { items: out, carrierById: carriers } : { items: items as SessionRunItem[], carrierById };
}

/**
 * For each answer, the sessions whose messages opened its turn: a message it
 * sends back to one of them is a reply. Same rule as the server's `replyTo`.
 */
export function answeredPeers(items: readonly CoalescedMessage[]): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  let opened: string[] = [];
  let answering = false;
  for (const m of items) {
    if (m.role === 'user') {
      if (answering) { opened = []; answering = false; }
      for (const e of receivedEntries(m) ?? []) {
        const id = e.party.topicId ?? e.party.id;
        if (id) opened = [...opened, id];
      }
      continue;
    }
    answering = true;
    if (opened.length) out.set(m.id, opened);
  }
  return out;
}

const callsOf = (m: ChatMessage) => (m.blocks?.length ? m.blocks.flatMap((b) => (b.kind === 'tool' ? [b.toolCall] : [])) : m.toolCalls ?? []);

/** The messages an item holds, in order. In a run, writing back after one received there is a reply too. */
export function itemEntries(item: SessionRunItem, answers?: readonly string[]): SessionMessageEntry[] {
  let answered = answers;
  const out: SessionMessageEntry[] = [];
  for (const m of item.sessionRun ?? [item]) {
    const received = receivedEntries(m);
    if (received) {
      answered = received.flatMap((e) => partyKey(e.party) ?? []);
      out.push(...received);
    } else {
      for (const tc of callsOf(m)) out.push(...sentEntries(tc, { messageId: m.id, at: m.timestamp, answers: answered }));
    }
  }
  return out;
}
