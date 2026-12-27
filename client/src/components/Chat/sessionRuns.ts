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
import type { ChatMessage, ToolCall } from '../../types';
import type { CoalescedMessage } from './coalesceToolRun';
import { isSessionSend, receivedEntries, sendParty, sentEntries, soloPeer, type SessionMessageEntry } from './sessionMessageEntry';
import { resolveToolDetail } from './toolDetail';
import { bridgeOutcome, partyKey } from '../../../../shared/session-message';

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

const callsOf = (m: ChatMessage) => (m.blocks?.length ? m.blocks.flatMap((b) => (b.kind === 'tool' ? [b.toolCall] : [])) : m.toolCalls ?? []);

/** The message never left: the next one is still the first back. */
function didNotLeave(tc: ToolCall): boolean {
  if (tc.status === 'error') return true;
  const d = resolveToolDetail(tc);
  return d.type === 'agent_message' && !!d.via && !!d.result && bridgeOutcome(d.result.trim()) === 'notSent';
}

/**
 * For each item, the ids of the calls that REPLY: the first message a turn
 * sends back to a session after one of its messages. What it sends the same
 * session next is a new request, until that one writes again. Same rule as the
 * server's `replyTo`. The ids are one string, so an item that did not change
 * gets an equal prop and is not drawn again at every word of a live answer.
 */
export function replyCalls(items: readonly SessionRunItem[]): Map<string, string> {
  const out = new Map<string, string>();
  const owed = new Set<string>();
  let answering = false;
  for (const item of items) {
    const replyIds: string[] = [];
    for (const m of item.sessionRun ?? [item]) {
      const received = receivedEntries(m);
      if (m.role === 'user') {
        if (answering) owed.clear();
        answering = false;
      }
      if (received || m.role === 'user') {
        for (const e of received ?? []) { const peer = partyKey(e.party); if (peer) owed.add(peer); }
        continue;
      }
      answering = true;
      if (!owed.size) continue;
      for (const tc of callsOf(m)) {
        if (!isSessionSend(tc) || resolveToolDetail(tc).type !== 'agent_message') continue;
        const peer = partyKey(sendParty(tc));
        if (!peer || !owed.has(peer)) continue;
        replyIds.push(tc.id);
        if (!didNotLeave(tc)) owed.delete(peer);
      }
    }
    if (replyIds.length) out.set(item.id, replyIds.join(' '));
  }
  return out;
}

export const isReplyCall = (replyIds: string | undefined, callId: string): boolean => !!replyIds?.split(' ').includes(callId);

/** The messages an item holds, in order. */
export function itemEntries(item: SessionRunItem, answers: string | undefined = replyCalls([item]).get(item.id)): SessionMessageEntry[] {
  return (item.sessionRun ?? [item]).flatMap((m) => receivedEntries(m)
    ?? callsOf(m).flatMap((tc) => sentEntries(tc, { messageId: m.id, at: m.timestamp, reply: isReplyCall(answers, tc.id) })));
}
