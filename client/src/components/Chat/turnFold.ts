/**
 * A FINISHED TURN FOLDS ITS COMMANDS; WHAT WAS WRITTEN STAYS, IN ORDER.
 *
 * Measured on 23/09 on the real DB: a closed turn is 59-93 rows (topic d6158ec6:
 * 59 rows before an answer of 128 characters), because the agent alternates a
 * short line of prose and one or two tools, so the runs stay under the grouping
 * threshold and the prose splits every group. The answer, the one thing the
 * reader came for, sits at the bottom of a wall. Claude Code folds a finished
 * turn (ctrl+o) and Codex shows «Explored» lines; here it stayed spread out.
 *
 * The rule, on the timeline of ONE finished message:
 *  - only TOOL CALLS fold: each run of them, before the answer (the last text),
 *    becomes a closed row where it happened, saying how much was done;
 *  - TEXTS and REASONING stay readable, in the order they were written
 *    (THINK-07): the person asked for the commands alone to fold;
 *  - nothing that needs a person folds: a question, a permission, a plan
 *    waiting for approval, a tool still running. If any is there, the turn is
 *    shown as it always was;
 *  - media and pages the agent opened (CHAT-BROWSER-01) are not tool runs, so
 *    they stay;
 *  - so does a question the person already ANSWERED (or a plan they decided):
 *    the call is lifted out of its run alone, the rest of the run still folds;
 *  - a run of one call is left as it is: a row hiding one row saves nothing;
 *  - a turn with no answer is not folded.
 *
 * Nothing is removed: each row opens onto exactly the calls it replaced.
 * Pure, so the rule has a test that needs no DOM.
 */
import { isSessionSend } from './sessionMessageEntry';
import { resolveToolDetail } from './toolDetail';
import type { ToolCall } from '../../types';
import { isAwaitingHuman } from '../../../../shared/types';
import { isActiveTool } from './toolGrouping';
import { COMPACTION_PREAMBLE } from '../../lib/compactionSummary';
import type { BrowserMarker } from './browserOpens';
import type { ViewOpen } from './viewOpens';

/** The groups `MessageContent` builds from a message's blocks. */
export type FoldableGroup =
  | { kind: 'tools'; startIdx: number; tools: ToolCall[] }
  | { kind: 'thinking'; idx: number; text: string }
  | { kind: 'text'; idx: number; text: string }
  | { kind: 'media'; idx: number; path: string; seq: number }
  | { kind: 'browser'; idx: number; marker: BrowserMarker }
  | { kind: 'view'; idx: number; tool: ToolCall; view: ViewOpen };

/** One piece of a folded turn, in the order of the timeline. */
export type TurnPart<G extends FoldableGroup> =
  | { folded: false; group: G }
  /** A run of calls, to draw inside one closed row. */
  | { folded: true; groups: G[]; tools: ToolCall[] };

/** A run of fewer tool calls than this is not worth a row that hides them. */
export const FOLD_MIN_TOOLS = 2;

export function foldFinishedTurn<G extends FoldableGroup>(groups: readonly G[], partial: boolean | undefined): TurnPart<G>[] | null {
  if (partial) return null;
  // A COMPACTION INSIDE THE TURN IS A BOUNDARY, NOT WORK. The CLI writes its
  // recap as text in the middle of a turn that ran out of context; folded, the
  // recap and its «Context compacted» row vanished behind «N actions» (55 turns
  // of 55 on the prod DB, 24/09), and once the recap itself became the answer
  // in sight. Only the work AFTER the last recap folds; the recap and what came
  // before it stay as they were.
  let recapAt = -1;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    if (g.kind === 'text' && g.text.includes(COMPACTION_PREAMBLE)) { recapAt = i; break; }
  }
  const tail = groups.slice(recapAt + 1);
  let answerAt = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    const g = tail[i];
    if (g.kind === 'text' && g.text.trim().length > 0) { answerAt = i; break; }
  }
  if (answerAt <= 0) return null;
  for (const g of groups) {
    if (g.kind !== 'tools') continue;
    if (g.tools.some((tc) => isAwaitingHuman(tc.status) || isActiveTool(tc))) return null;
  }
  const parts: TurnPart<G>[] = groups.slice(0, recapAt + 1).map((group) => ({ folded: false, group }));
  let rows = 0;
  // A run is split around each call that stays in sight: it stands alone,
  // its neighbours go on folding. The key of a split run is its start plus the
  // offset inside it, so no two runs share one.
  const addRun = (g: G & { kind: 'tools' }, from: number, to: number) => {
    if (to <= from) return;
    const run = { ...g, startIdx: g.startIdx + from, tools: g.tools.slice(from, to) };
    if (run.tools.length < FOLD_MIN_TOOLS) { parts.push({ folded: false, group: run }); return; }
    parts.push({ folded: true, groups: [run], tools: run.tools });
    rows++;
  };
  tail.forEach((g, at) => {
    // What follows the answer (a trailing tool, an image it points at) is shown as is.
    if (at >= answerAt || g.kind !== 'tools') { parts.push({ folded: false, group: g }); return; }
    const tools = g as G & { kind: 'tools' };
    let from = 0;
    tools.tools.forEach((tc, i) => {
      if (!staysInSight(tc)) return;
      // Messages sent one after the other stay one group: a run with one session is drawn as such.
      const last = parts.at(-1);
      if (i > 0 && from === i && isSessionSend(tc) && last && !last.folded && last.group.kind === 'tools' && last.group.tools.at(-1) === tools.tools[i - 1] && isSessionSend(tools.tools[i - 1]!)) {
        last.group = { ...last.group, tools: [...last.group.tools, tc] };
        from = i + 1;
        return;
      }
      addRun(tools, from, i);
      parts.push({ folded: false, group: { ...tools, startIdx: tools.startIdx + i, tools: [tc] } });
      from = i + 1;
    });
    addRun(tools, from, tools.tools.length);
  });
  return rows > 0 ? parts : null;
}

/**
 * A call that asked the person something and got the answer, or a message to
 * another session: words somebody said, not work. A `spawn_agent` is
 * delegation and folds with the rest; its result comes back as a row of its own.
 */
const staysInSight = (tc: ToolCall): boolean => !!tc.userResponse || (isSessionSend(tc) && resolveToolDetail(tc).type === 'agent_message');

/**
 * The turns this page watched stream. They stay spread out when they end:
 * folding at `stream:end` shrank the bubble by hundreds of pixels under the
 * reader and the pinned list jumped up (chat-scroll-at-rest, 3793 -> 3312).
 * They fold the next time the page is loaded, when they are history. Ids of
 * both the live placeholder and the durable row land here, a few per turn.
 */
const watchedLive = new Set<string>();
export function noteWatchedLive(messageId: string): void {
  watchedLive.add(messageId);
}
export function wasWatchedLive(messageId: string): boolean {
  return watchedLive.has(messageId);
}

/**
 * A RENAME KEEPS THE TURN WATCHED. The window that sent the message draws the
 * reply under a local id (`msg_…`), and the history read again at the end of
 * the turn gives the same row the server's id. Unknown to the set, the renamed
 * bubble folded 35 ms after the loader went: with two tools or more the
 * reasoning row vanished into «N actions», the text and the meta row moved
 * 0.6 px and the transcript above jumped 107-218 px (card 40ea050c). The other
 * windows streamed under the server's id and never folded.
 *
 * Rows are matched from the END, where the turn that just streamed is: a
 * watched id the new list no longer holds passes to the assistant row at the
 * same distance from the end, if that row is new to the list.
 */
export function carryWatchedLive(prev: readonly { id?: string; role: string }[], next: readonly { id?: string; role: string }[]): void {
  if (prev === next) return;
  const nextIds = new Set<string>();
  for (const m of next) if (m.id) nextIds.add(m.id);
  const prevIds = new Set<string>();
  for (const m of prev) if (m.id) prevIds.add(m.id);
  for (let k = 1; k <= Math.min(prev.length, next.length); k++) {
    const before = prev[prev.length - k]!;
    const after = next[next.length - k]!;
    if (!before.id || !watchedLive.has(before.id) || nextIds.has(before.id)) continue;
    if (after.role !== 'assistant' || !after.id || prevIds.has(after.id)) continue;
    watchedLive.add(after.id);
  }
}
