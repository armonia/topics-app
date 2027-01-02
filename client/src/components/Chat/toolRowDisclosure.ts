/**
 * When a tool-call row's body shows itself, and when it stays.
 *
 * WHY THIS IS ITS OWN FILE. The rule used to live entirely inside one
 * `useEffect` in `ToolCallRow.tsx`, and nothing could reach it: the component
 * pulls in the store, the i18n context and a dozen card renderers, and this
 * project has no DOM in unit tests (no jsdom, no happy-dom — see
 * `ThreadRuns.test.tsx`). So the one part of the row that is a *decision*
 * rather than markup had no test at all, while the requirement it satisfies
 * (CHAT-TOOL-03) was already named in the source. The same cut was made, for
 * the same reason, in `routes/clearPolicy.ts` and `routes/subagentProcesses.ts`:
 * the decision moves to where a test can reach it, the component keeps the
 * plumbing.
 *
 * WHAT THE DECISION IS FOR. An agent's turn is a burst of tool calls, most of
 * them over in a second or two. Opening a panel for each one turns the
 * transcript into a strobe light: the page jumps, and the thing you were
 * reading moves under your eyes. Two rules keep that from happening:
 *
 *  - only a command worth waiting for opens: the closed row already says what
 *    it does, that it runs and for how long, from its first instant;
 *  - what opened by itself does not fold when the command ends. It goes with
 *    its group, or with the turn, so the text moves once and not twice.
 *
 * Neither failure throws. Both are only visible to a person watching the
 * screen, which is exactly the kind of regression that survives a green suite.
 */

/**
 * A command must run this long before its body opens by itself. Measured on 54
 * real turns (02/01): at 250 ms eight bodies a turn opened and closed, at 5 s
 * three do.
 */
export const AUTO_OPEN_DELAY_MS = 5_000;

/** A file being written is its text: its card opens as soon as there is some (CHAT-TOOL-19). */
export const FILE_OPEN_DELAY_MS = 250;

/**
 * Once auto-opened, the body stays visible at least this long even if the turn
 * ends right after, so what it says can be read.
 */
export const AUTO_OPEN_MIN_DWELL_MS = 1500;

/** What the row's auto-open effect should schedule right now. */
export type AutoOpenSchedule =
  | { action: "open"; delayMs: number }
  | { action: "close"; delayMs: number }
  | null;

/**
 * The timer the auto-open effect should arm for the current state.
 *
 * `null` means "arm nothing", which is also the state an instant tool lands
 * in: it goes from running to finished before the `open` timer fires, React
 * runs the effect's cleanup, and the row never opened. That cancellation is
 * the anti-flash rule — this function's job is to make sure the only thing
 * pending at that moment IS a cancellable timer, never an already-applied
 * open. It is also the state of a body that opened by itself while its turn
 * goes on: it waits for the turn.
 *
 * @param isRunning whether the tool is still running
 * @param autoOpen  whether the body is currently auto-opened
 * @param openedAt  epoch ms at which it auto-opened (meaningless when closed)
 * @param now       epoch ms; a parameter so a test can pin it
 * @param call      when the call started (the delay counts from there, also for
 *                  a chat opened in the middle of it), what it waits before
 *                  opening, and whether its turn is still being written
 */
export function autoOpenSchedule(
  isRunning: boolean,
  autoOpen: boolean,
  openedAt: number,
  now: number,
  call: { startedAt?: number; delayMs?: number; turnOpen?: boolean } = {},
): AutoOpenSchedule {
  const delay = call.delayMs ?? AUTO_OPEN_DELAY_MS;
  if (isRunning) {
    // Never longer than the delay: the clock of another device may be behind.
    const ran = typeof call.startedAt === "number" ? Math.max(0, now - call.startedAt) : 0;
    return autoOpen ? null : { action: "open", delayMs: Math.max(0, delay - ran) };
  }
  if (!autoOpen || call.turnOpen) return null;
  // The residual, not the full dwell: a tool that ran for two seconds has
  // already paid it, and re-arming the whole 1.5 s would keep finished rows
  // expanded long after the turn ended.
  return { action: "close", delayMs: Math.max(0, AUTO_OPEN_MIN_DWELL_MS - (now - openedAt)) };
}

/**
 * Whether a row is born with its body already auto-opened.
 *
 * The third call of a run turns loose rows into a group, and every row in it is
 * mounted again; the same happens to a chat opened in the middle of a command.
 * Starting from closed, the open body of a running command shut and opened
 * again a moment later. The delay counts from the start of the
 * CALL: one that already ran past it has nothing left to wait for.
 */
export function opensAtMount(isRunning: boolean, startedAt: number | undefined, now: number, delayMs = AUTO_OPEN_DELAY_MS): boolean {
  return isRunning && typeof startedAt === "number" && now - startedAt >= delayMs;
}

/** The inputs that can open a row's body, in the order they are considered. */
export interface DisclosureInputs {
  /** The user has clicked the row at least once. */
  userToggled: boolean;
  /** The open/closed state the user's clicks produced. */
  open: boolean;
  /** Sub-agent rows expand by default: their action log IS the signal. */
  isSubAgent: boolean;
  /** The row is asking the user something; the form is its whole reason to exist. */
  isHumanTurn: boolean;
  /** The anti-flash automatism above. */
  autoOpen: boolean;
}

/**
 * Whether the body is shown.
 *
 * The one rule worth stating out loud: **an explicit toggle always wins.**
 * Once someone has clicked the row, the automatism stops deciding for them —
 * a panel that reopens itself after you closed it reads as a broken control,
 * and a panel that closes itself while you are reading it is worse.
 */
export function bodyIsOpen(i: DisclosureInputs): boolean {
  if (i.userToggled) return i.open;
  return i.open || i.isSubAgent || i.isHumanTurn || i.autoOpen;
}
