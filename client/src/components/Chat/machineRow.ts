/**
 * Is this row one the MACHINE wrote, not the person or the model?
 *
 * The goal loop's continuation (`goal-nudge`), its stop notice (`goal-stop`),
 * the turn a user's `turn-end` hook asked for (`hook-nudge`),
 * the line about a chat's background work (`background-notice`), the end
 * of a command the chat launched (`process-exit`)
 * and the board's envelope (`dispatched-envelope`) are rows of the transcript
 * because a provider only answers a `user` turn, but none of them is
 * something anybody said. The chat draws them as a service line
 * (`MessageBubble`), and the same rule has to hold wherever else a row is
 * read as "the last thing said", the sidebar preview first: «Objective still
 * open: ...» under the name of a chat is the machine talking over the person.
 */
import type { ContentBlock } from '../../types';
import type { MachineStopCause } from '../../../../shared/types';
import type { useT } from '../../hooks/useT';
export type { MachineStopCause } from '../../../../shared/types';

const MACHINE_KINDS = new Set(['goal-nudge', 'hook-nudge', 'goal-stop', 'dispatched-envelope', 'machine-stop', 'background-notice', 'process-exit', 'subagent-result', 'scheduled-job', 'card-born']);

export function isMachineRow(blocks: readonly ContentBlock[] | undefined | null): boolean {
  if (!blocks || blocks.length === 0) return false;
  return blocks.some((b) => MACHINE_KINDS.has(b.kind));
}


/**
 * The cause of a turn the machine stopped before it said anything, or null.
 * The row carries nothing else (`server/lib/machine-stop-notice.ts`): it exists
 * so the chat does not end on an unanswered message that the client would
 * offer to resend.
 */
export function machineStopOf(blocks: readonly ContentBlock[] | undefined | null): MachineStopCause | null {
  const b = blocks?.find((x) => x.kind === 'machine-stop');
  return b && b.kind === 'machine-stop' ? b.cause : null;
}

/**
 * The turn a user's `turn-end` hook asked for, as its service line draws it:
 * the consecutive attempt and the first non-empty line of the hook's text
 * (`server/services/hook-continuation.ts`). Null on any other row.
 */
export function hookNudgeOf(
  blocks: readonly ContentBlock[] | undefined | null,
  content: string | null | undefined,
): { attempt: number; firstLine: string } | null {
  const b = blocks?.find((x) => x.kind === 'hook-nudge');
  if (!b || b.kind !== 'hook-nudge') return null;
  const firstLine = (content ?? '').split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return { attempt: b.attempt, firstLine };
}

export type BackgroundNoticeBlock = Extract<ContentBlock, { kind: 'background-notice' }>;
export type ProcessExitBlock = Extract<ContentBlock, { kind: 'process-exit' }>;

/** The end of a `run_command` process this row reports, or null (server/lib/process-exit-wake.ts). */
export function processExitOf(blocks: readonly ContentBlock[] | undefined | null): ProcessExitBlock | null {
  const b = blocks?.find((x) => x.kind === 'process-exit');
  return b && b.kind === 'process-exit' ? b : null;
}

export type SubagentResultBlock = Extract<ContentBlock, { kind: 'subagent-result' }>;

/** The sub-agent results this row carries, or null (server/services/subagent-wake.ts). */
export function subagentResultOf(blocks: readonly ContentBlock[] | undefined | null): SubagentResultBlock | null {
  const b = blocks?.find((x) => x.kind === 'subagent-result');
  return b && b.kind === 'subagent-result' ? b : null;
}

export type CardBornBlock = Extract<ContentBlock, { kind: 'card-born' }>;

/** The card this row says the chat's request became, or null (server/services/card-origin-notice.ts). */
export function cardBornOf(blocks: readonly ContentBlock[] | undefined | null): CardBornBlock | null {
  const b = blocks?.find((x) => x.kind === 'card-born');
  return b && b.kind === 'card-born' ? b : null;
}

/** The background notice this row is, or null (server/lib/background-notice.ts). */
export function backgroundNoticeOf(blocks: readonly ContentBlock[] | undefined | null): BackgroundNoticeBlock | null {
  const b = blocks?.find((x) => x.kind === 'background-notice');
  return b && b.kind === 'background-notice' ? b : null;
}

/**
 * Every reason this client knows has its sentence, or it does not compile.
 * Read through a wider view: a server newer than this client can send one it does not know.
 */
const CLOSED_KEY: Readonly<Record<string, string | undefined>> = {
  silent: 'background.notice.closed',
  'stuck-turn': 'background.notice.closedWithTurn',
  deadline: 'background.notice.closedDeadline',
  superseded: 'background.notice.closedSuperseded',
} satisfies Record<NonNullable<Extract<BackgroundNoticeBlock, { event: 'closed' }>['why']>, string>;

/** The notice's sentence: its own line (`BackgroundNoticeLine`) and the stop line that carries a closed one (`MachineStopLine`). */
export function backgroundNoticeSentence(tr: ReturnType<typeof useT>, notice: BackgroundNoticeBlock): string {
  if (notice.event !== 'closed') return tr(`background.notice.deferred.${notice.change}`);
  const key = notice.cron ? 'background.notice.closedCronCap' : CLOSED_KEY[notice.why ?? 'silent'];
  // A reason newer than this client: the server's English sentence. Looked up
  // as a key it threw in the render and broke the whole pane (review of 27/09):
  // the server reloads on a land, public/ only on a deploy.
  return key ? tr(key, { tasks: notice.tasks.join(', ') }) : notice.text;
}

/**
 * The chat's last word, past the background notices after it. A notice is a
 * service line written after a stop or a config change: read as the last
 * message it hid the cut turn under it, so neither «Retry» nor the interrupted
 * turn's banner came (second review of 25/09). A machine's stop line that
 * carries one is that stop's row, and IS the last word: it answers the envelope.
 * A message steered into a turn is passed over too.
 */
export function lastConversationMessage<M extends { blocks?: ContentBlock[] | null }>(messages: readonly M[]): M | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = messages[i].blocks;
    // A steered row was read by the turn above it (CHAT-QUEUE-08): it waits for no answer of its own.
    // One the project pause holds has not been sent to any turn yet: the same.
    if (blocks?.some((b) => b.kind === 'steered' || b.kind === 'held')) continue;
    if (!backgroundNoticeOf(blocks) || machineStopOf(blocks)) return messages[i];
  }
  return undefined;
}

/**
 * What a Retry resends: the last user row with words in it. Not the chat's last
 * row, which may be a service line with the notice's own sentence as `content`
 * (live) or nothing (after a reload): resent, the model answered the notice and
 * the person's message was lost (third review of 25/09).
 */
export function lastPersonText(messages: readonly { role: string; content?: string | null }[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && m.content?.trim()) return m.content;
  }
  return null;
}

/**
 * The message auto-TTS reads: the chat's last word when it is the model's, and
 * never a service line, whose live `content` is the notice's English sentence.
 */
export function messageToSpeak<M extends { role: string; content?: string | null; blocks?: ContentBlock[] | null }>(messages: readonly M[]): M | undefined {
  const last = lastConversationMessage(messages);
  return last?.role === 'assistant' && last.content && !isMachineRow(last.blocks) ? last : undefined;
}
