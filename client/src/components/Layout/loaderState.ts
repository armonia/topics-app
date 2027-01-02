/**
 * The three states of the loader glyph (`StreamingIndicator`), the one rule
 * that picks between them and the arc each one draws. Its own module because a
 * component file that also exports a function breaks Vite's fast refresh.
 *
 *   - working: the blue arc plays the shape of the action. Something produces
 *              right now: a turn answering, a tool running, a pty printing.
 *   - pending: the indigo arc orbits slowly (`sync`). It waits on something
 *              that is NOT you: a sub-agent, a process, a job, a card, the
 *              mail, a schedule. Time passes by itself; nothing is asked of you.
 *   - waiting: the amber arc stands still. The open turn waits for you.
 *
 * HISTORY. Until 2026-10-04 a third, grey and slow ring stood for the job a
 * closed turn left running; then "work running is work" (23/11) folded it into
 * the blue one, and a chat waiting on a sub-agent read exactly like a chat
 * writing. The rule now: the work of the CHILDREN is `working` on their own
 * rows; the chat that waits for them is `pending` on its row.
 */
import { ON_FILL_TEXT_SOFT } from '../../lib/selectionStyles';
import { classifyToolAction, isToolWaitName, type AgentAction } from '../../../../shared/agent-action';
import type { LoaderActivity } from './squareLoader';

export type LoaderState = 'working' | 'pending' | 'waiting';

/**
 * Which glyph a row, a tab or a folder draws, or null for none.
 *
 *   inProgress  something produces right now (a turn, a tool, a child at work)
 *   pending     something it waits on that is not the person
 *   waiting     the person is asked (an open turn parked on a question)
 *
 * Priority: waiting > working > pending. What asks for you first; then, in a
 * rollup, a child that works makes the parent work; only when nothing works
 * and something is awaited does it wait. A wait for you with nothing in
 * progress nor awaited draws nothing (the fill already says it).
 */
export function loaderStateFor({ inProgress, waiting, pending = false }: {
  inProgress: boolean;
  waiting: boolean;
  pending?: boolean;
}): LoaderState | null {
  if (!inProgress && !pending) return null;
  if (waiting) return 'waiting';
  return inProgress ? 'working' : 'pending';
}

/**
 * THE LOADER STATE OF ONE SUBJECT (a chat, a terminal), from what is known of it:
 *   - nothing open and nothing at work                    -> null (no glyph);
 *   - the person's turn: attention `needs-you`, or a turn
 *     open on a `wait` action (a question, a plan to
 *     approve, a permission: `shared/agent-action.ts`)    -> waiting (amber);
 *   - a turn open on a tool that waits on work, by NAME
 *     (`wait_for_process`, `wait_for_agent`,
 *     `wait_for_condition`: `isToolWaitName`)              -> pending (indigo);
 *   - any other turn open                                 -> working;
 *   - no turn open, at work, with background work KNOWN
 *     (a task of its closed turn, agents under it)        -> pending;
 *   - no turn open, at work, nothing known                -> working.
 * The last line is the start of a turn: the server lights attention `working`
 * before `stream:start`, and the stream registry is read again only ~400 ms
 * later; a chat that has just been sent a message must not flash indigo.
 */
export function subjectLoaderState({ turnOpen, needsYou, action, tool, atWork, knownWork }: {
  turnOpen: boolean;
  needsYou: boolean;
  action?: AgentAction;
  tool?: string;
  atWork: boolean;
  knownWork: boolean;
}): LoaderState | null {
  if (!turnOpen && !atWork) return null;
  if (needsYou || (turnOpen && action === 'wait')) return 'waiting';
  if (turnOpen) return isToolWaitName(tool) ? 'pending' : 'working';
  return knownWork ? 'pending' : 'working';
}

/** The movement of a state when the caller does not say: `pending` is always the slow orbit. */
export function defaultLoaderActivity(state: LoaderState): LoaderActivity {
  if (state === 'waiting') return 'wait';
  if (state === 'pending') return 'sync';
  return 'think';
}

/**
 * The arc of each state. THE WAIT: the same arc, frozen and amber. A turn
 * parked on a question is open and NOT grinding, and a turning arc would credit
 * it with work it is not doing. The amber is the tint of the 'input' tier
 * (TIER_INPUT_BG in selectionStyles): where the fill says "your move", the glyph
 * says the same. The wait movement pulses its ring slowly. THE PENDING: indigo,
 * the `pending` tone of `lib/statusVisual` (its DOT token, a graphic at 3:1).
 */
const ARC: Record<LoaderState, string> = {
  working: 'text-[var(--primary)]',
  pending: 'text-indigo-600 dark:text-indigo-400',
  waiting: 'text-amber-500',
};

/**
 * The arc's classes. ON AN ATTENTION FILL the working arc takes the fill's own
 * soft ink, as the timestamp it replaces in the same slot does: a folder whose
 * child finished (blue fill) while another one works would otherwise draw a
 * blue arc on blue, about 1.3:1, and the glyph vanishes. The pending arc does
 * the same, for the same reason (indigo on the blue fill is as faint).
 */
export function loaderArcClass(state: LoaderState, onFill = false): string {
  return onFill && state !== 'waiting' ? ON_FILL_TEXT_SOFT : ARC[state];
}

/**
 * The ink of the two outcomes (green done, red error), or '' for every other
 * shape. It follows the shape the body is really playing (`LoaderBody.shape`),
 * never the one asked for: a change waits for the one before it to settle, and
 * a green sign on the old shape would say the work was over while it still
 * moved. Those are only ever drawn where a surface already shows that outcome.
 */
export function loaderOutcomeInkClass(shape: string | null | undefined): string {
  if (shape === 'done') return 'text-green-500';
  if (shape === 'error') return 'text-red-500';
  return '';
}

/**
 * THE MAP FROM WHAT AN AGENT DOES TO THE SHAPE THE LOADER PLAYS. The loader's
 * shapes are approved and final (`squareLoader`), and eleven actions fold onto
 * six of them: reading and the web are a search, writing and editing write,
 * running a command, driving a browser, delegating and any other tool are a
 * tool, and think, wait and error keep their own shape.
 *
 * This is the ONLY place that knows the fold. Every surface goes through
 * `loaderActivityForAction` or `loaderActivityForTool`, and the menu-bar tray
 * reads the same table at build time (`scripts/gen-tray-loader-frames.ts`
 * writes it into `tray_loader_frames.rs`), so changing a line here and
 * regenerating moves the app and the tray together.
 */
const LOADER_FOR_ACTION: Record<AgentAction, LoaderActivity> = {
  think: 'think',
  write: 'write',
  read: 'search',
  edit: 'write',
  run: 'tool',
  web: 'search',
  browse: 'tool',
  delegate: 'tool',
  tool: 'tool',
  wait: 'wait',
  error: 'error',
};

export function loaderActivityForAction(action: AgentAction | undefined): LoaderActivity | undefined {
  return action ? LOADER_FOR_ACTION[action] : undefined;
}

/**
 * The movement a running tool call plays: an adapter on `classifyToolAction`,
 * the one classifier of tool names (MCP-prefixed or not).
 */
export function loaderActivityForTool(name: string, opts?: { command?: boolean }): LoaderActivity {
  return LOADER_FOR_ACTION[classifyToolAction(name, opts)];
}
