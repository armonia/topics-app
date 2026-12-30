/**
 * A REPORT A CHECK MADE THE AGENT WRITE AGAIN IS SHOWN ONCE (CHAT-REWRITE-01).
 *
 * A `turn-end` hook that blocks (HOOKS-04) buys one more turn: the transcript
 * then holds the reply, the hook's row and a second reply. When that second
 * reply is the SAME report said again, the chat draws only the new one: the old
 * report and the hook's row leave the view and stay one press away, in the new
 * message's menu. No row is touched, this is only how the chat reads them.
 *
 * WHAT DECIDES IS THE TWO TEXTS, never the hook's words: any hook may ask for
 * anything, and most ask for more work, not for a rewrite. «The report» is the
 * last run of text of a reply (the work above it was not rewritten and stays).
 * The new one replaces it only when it is made mostly of the old one's words
 * and takes up enough of them, and repeats every link, attachment and code
 * block of it: those cannot be said in other words. In doubt, both are shown.
 */
import type { ChatMessage, ContentBlock } from '../../types';
import type { CoalescedMessage } from './coalesceToolRun';
import { hookNudgeOf } from './machineRow';
import { turnErrorOf } from './turnError';

/** An older wording of the report a message carries, with what asked for the new one. */
export interface ReplacedReport {
  /** The reply that held it, and the hook's row that followed. */
  messageId: string;
  nudgeId: string;
  text: string;
  nudge: { attempt: number; firstLine: string; content: string };
}

/** Under this many distinct words a share of them says nothing. */
const MIN_WORDS = 8;
// Measured on 2,433 hook turns of a real database: see the rule in
// openspec/specs/chat (CHAT-REWRITE-01). `FROM_OLD` is the share of the new
// report's words that the old one already had, `TAKEN_UP` the share of the old
// report's words that the new one says again.
const CONDENSED = { fromOld: 0.75, takenUp: 0.25 };
const REWORDED = { fromOld: 0.6, takenUp: 0.4 };

const FENCE = /```[^\n]*\n([\s\S]*?)```/g;
const UNRETELLABLE = /\]\(([^)\s]+)\)|MEDIA:(\S+)|(https?:\/\/[^\s)\]>`"*]+)/g;

function wordsOf(text: string): Set<string> {
  return new Set(text.replace(FENCE, ' ').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
}

/** Links, attachments and code blocks: what has to be there as it was. */
function literalsOf(text: string): string[] {
  const links = [...text.matchAll(UNRETELLABLE)].map((m) => (m[1] ?? m[2] ?? m[3]!).replace(/[.,;:]+$/, ''));
  return [...links, ...[...text.matchAll(FENCE)].map((m) => m[1]!.trim())];
}

export function isRewriteOf(older: string, newer: string): boolean {
  const old = wordsOf(older);
  const now = wordsOf(newer);
  if (old.size < MIN_WORDS || now.size < MIN_WORDS) return false;
  let shared = 0;
  for (const w of now) if (old.has(w)) shared++;
  const fromOld = shared / now.size;
  const takenUp = shared / old.size;
  const alike = [CONDENSED, REWORDED].some((bar) => fromOld >= bar.fromOld && takenUp >= bar.takenUp);
  return alike && literalsOf(older).every((literal) => newer.includes(literal));
}

/** The indices of the report's text blocks: the last run of text, reasoning aside. */
function reportBlocks(blocks: readonly ContentBlock[]): number[] {
  let i = blocks.length - 1;
  while (i >= 0 && blocks[i]!.kind !== 'text') i--;
  const out: number[] = [];
  for (; i >= 0 && (blocks[i]!.kind === 'text' || blocks[i]!.kind === 'thinking'); i--) {
    if (blocks[i]!.kind === 'text') out.unshift(i);
  }
  return out;
}

function textOf(blocks: readonly ContentBlock[], at: readonly number[]): string {
  return at.map((i) => (blocks[i] as { text: string }).text).join('\n\n').trim();
}

function reportOf(msg: ChatMessage): string {
  if (!msg.blocks?.length) return (msg.content ?? '').trim();
  return textOf(msg.blocks, reportBlocks(msg.blocks));
}

/** The reply with its report taken out, or null when nothing else is left to draw. */
function withoutReport(msg: CoalescedMessage): CoalescedMessage | null {
  const blocks = msg.blocks?.length ? msg.blocks : undefined;
  const report = new Set(blocks ? reportBlocks(blocks) : []);
  const kept = blocks?.filter((_, i) => !report.has(i));
  const hasWork = !!kept?.length || !!msg.toolCalls?.length || !!msg.media?.length || (!blocks && !!msg.thinking);
  if (!hasWork) return null;
  const content = kept?.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n\n') ?? '';
  return { ...msg, content, ...(kept ? { blocks: kept } : {}), replaced: undefined };
}

/** A finished reply that is the only one in its place: nothing about it would be lost with its row. */
function canBeReplaced(msg: ChatMessage): boolean {
  return msg.role === 'assistant' && !msg.partial && (msg.siblingCount ?? 1) <= 1;
}

interface Step { kept: CoalescedMessage | null; next: CoalescedMessage }

/**
 * The same three rows give back the same answer, and the same objects: the list
 * is derived again at every new message, a new object would redraw a bubble
 * that did not change, and the two texts would be compared again.
 */
const seen = new WeakMap<ChatMessage, { older: ChatMessage; row: ChatMessage; step: Step | null }>();

/** The new reply over the old one, or null when the old one stays as it is. */
function compare(older: CoalescedMessage, row: ChatMessage, newer: CoalescedMessage): Step | null {
  if (row.role !== 'user' || !canBeReplaced(older) || newer.role !== 'assistant' || newer.partial || (row.siblingCount ?? 1) > 1) return null;
  const nudge = hookNudgeOf(row.blocks, row.content);
  if (!nudge || turnErrorOf(newer)) return null;
  const before = reportOf(older);
  if (!isRewriteOf(before, reportOf(newer))) return null;

  const kept = withoutReport(older);
  const gone = [...(kept ? [] : older.mergedIds ?? [older.id]), row.id];
  const version: ReplacedReport = {
    messageId: older.id,
    nudgeId: row.id,
    text: before,
    nudge: { ...nudge, content: row.content ?? '' },
  };
  return { kept, next: { ...newer, replaced: [...(older.replaced ?? []), version], mergedIds: [newer.id, ...gone] } };
}

function replace(older: CoalescedMessage, row: ChatMessage, newer: CoalescedMessage): Step | null {
  const known = seen.get(newer);
  if (known && known.older === older && known.row === row) return known.step;
  const step = compare(older, row, newer);
  seen.set(newer, { older, row, step });
  return step;
}

export interface CollapsedRewrites {
  /** The messages to draw. The input array itself when nothing was replaced. */
  messages: readonly CoalescedMessage[];
  /** id of a row no longer drawn → id of the message that carries it now. */
  carrierById: Map<string, string>;
}

export function collapseRewrites(messages: readonly ChatMessage[]): CollapsedRewrites {
  const out: CoalescedMessage[] = [];
  let changed = false;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as CoalescedMessage;
    const older = out[out.length - 1];
    const newer = messages[i + 1] as CoalescedMessage | undefined;
    const step = older && newer && msg.role === 'user' ? replace(older, msg, newer) : null;
    if (!step) { out.push(msg); continue; }
    changed = true;
    out.pop();
    if (step.kept) out.push(step.kept);
    out.push(step.next);
    i++; // the new reply is in already
  }
  const carrierById = new Map<string, string>();
  if (!changed) return { messages, carrierById };
  // Read off the result, last carrier first wins: in a chain of rewrites the
  // ids travel to the newest reply.
  for (const m of out) for (const id of m.mergedIds ?? []) if (id !== m.id) carrierById.set(id, m.id);
  return { messages: out, carrierById };
}
