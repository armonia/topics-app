/**
 * THE SAVING-PHASE HOLD: a message a person types by hand in a chat of a
 * non-work project does not start a turn until they say so.
 *
 * WHERE IT IS ASKED. Only in `POST /api/chat`, and only for a body the app's
 * composer marked `origin: "composer"` (see `chat.ts`). Wakes, cron, channel
 * messages, `send_chat_message`, sub-agent reports and the boot resume never
 * carry the mark, so they never reach this module. Declaring the mark can only
 * make a message WAIT, which is why the route needs no trust in it.
 *
 * WHAT IT DOES. While the phase is on (`lib/saving-phase.ts`) and the chat's
 * folder is a non-work project, the message is stored (its user row, and the
 * request itself in a file that survives a restart) and the chat gets the
 * native question panel with two buttons:
 *   - the proceed button: the held messages go out, in order, through the same route, and
 *     the chat stays unlocked until the phase ends;
 *   - the later button: they stay held and go out by themselves when
 *     the phase ends, or on the next the proceed button.
 * Typing one of the confirm words (`CONFIRM_WORDS`) while a panel is open is the same as
 * pressing the proceed button.
 *
 * ONE TIMER PER CHAT, set when a state with a deadline exists and cleared when
 * the state goes away: nothing accumulates. The deadline is the phase's own
 * `until`: a state of a phase that ended is dropped.
 *
 * FAIL OPEN. A message whose row or panel cannot be written goes through as a
 * normal turn instead of being held: a brake that cannot show its question must
 * not eat the person's words. (A state file that cannot be written only loses
 * the restart-proofing: the hold lives on in memory.)
 *
 * The panel is the one `ask_user_question` draws: a tool call in
 * `waiting_for_input` with a `questions` schema. Its click comes back through
 * `/api/chat/tool-response`, which asks `owns` / `answer` here first.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";
import { isConfirmWord, savingVerdict } from "../lib/saving-phase";
import type { ToolCall } from "../types";

export const PROCEED_LABEL = "Procedi";
/** The panel's eyebrow: this is the app speaking, not an agent asking. */
export const PANEL_HEADER = "Fase risparmio";
export const LATER_LABEL = "Lascia per dopo il reset";
const EXPIRED_ANSWER = "Partito alla fine della fase risparmio";
/** The tool name the panel is painted under: the real bridge tool, so the client draws its standard form. */
export const PANEL_TOOL_NAME = "mcp__topics__ask_user_question";
/** How many held messages one chat keeps; the oldest go first, like the terminal hook. */
export const MAX_HELD = 5;
/** After a restart, a deadline already past is honoured this long after boot, when the server answers. */
const BOOT_RELEASE_DELAY_MS = 15_000;

export type HoldState = "pending" | "later" | "ok";

interface SessionHold {
  state: HoldState;
  /** The phase this belongs to (epoch ms): a different `until` is another phase. */
  until: number;
  project: string;
  /** The panel on screen (or the last one answered): its tool call id and the row that carries it. */
  toolCallId: string | null;
  rowId: string | null;
  /** The question the panel asks: the key its answer is stored under. */
  question: string | null;
  /** The held `POST /api/chat` bodies, oldest first, as JSON text. */
  bodies: string[];
}

interface HoldFile { sessions: Record<string, SessionHold> }

export interface SavingHoldDeps {
  /** Where the holds are kept between restarts. */
  file: string;
  now?: () => number;
  /** The chat's folder, null when the chat has none. */
  folderOf: (sessionKey: string) => string | null;
  /** Writes the person's row (the held message) under its send key; returns its id. */
  storeUserRow: (sessionKey: string, text: string, clientMessageId: string | null, author?: unknown) => string | null;
  /** Writes the assistant row that carries the panel; returns its id. */
  paintPanel: (sessionKey: string, call: ToolCall) => string | null;
  /** Marks the panel answered (or ended) on its row. */
  settlePanel: (sessionKey: string, panel: { toolCallId: string; rowId: string | null; question: string | null }, answer: string) => void;
  /** Sends a held body again through the chat route and resolves when its turn is over. */
  resend: (sessionKey: string, payload: string) => Promise<unknown>;
  /** Tells the sidebar/others nothing, but logs. */
  log?: (line: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export type Intercept =
  /** Nothing to do: the message goes on as a normal turn. */
  | null
  /** Held: answer 202 and start nothing. */
  | { held: true; until: number }
  /** The row was written but the panel could not be: the message goes on as a turn, reusing that row. */
  | { pass: true; storedRow: string }
  /** The typed word was a yes: the held messages are on their way, this one starts nothing. */
  | { released: true };

export interface SavingHold {
  /** The one question the chat route asks of a composer message. */
  intercept(input: { sessionKey: string; text: string; body: Record<string, unknown>; author?: unknown }): Intercept;
  /** Is this tool call a panel of this module? */
  owns(sessionKey: string, toolCallId: string): boolean;
  /** A click on the panel: `procedi`, `later`, or null when the answer names neither label. */
  answer(sessionKey: string, toolCallId: string, answers: Record<string, unknown>): "proceed" | "later" | null;
  /** What is held for this chat (tests, status). */
  peek(sessionKey: string): { state: HoldState; held: number } | null;
  /** Forget everything and stop every timer (tests, shutdown). */
  dispose(): void;
}

/** The phase's end in the device's local time. */
export function formatUntil(ms: number, timeZone?: string): string {
  return new Date(ms)
    .toLocaleString("it-IT", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, ...(timeZone ? { timeZone } : {}) })
    .replace(",", "");
}

export const panelQuestion = (until: number, label: string, timeZone?: string): string =>
  `Fase risparmio fino a ${formatUntil(until, timeZone)}: ${label} è un progetto non lavorativo. Procedo comunque?`;

export function createSavingHold(deps: SavingHoldDeps): SavingHold {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); (t as { unref?: () => void }).unref?.(); return t; });
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const log = deps.log ?? ((l) => console.log(`[saving-hold] ${l}`));

  const state = new Map<string, SessionHold>();
  const timers = new Map<string, unknown>();
  /** A release in progress per chat, so a second trigger (a click and the timer) sends nothing twice. */
  const inFlight = new Set<string>();

  const panelOf = (h: SessionHold) => (h.toolCallId ? { toolCallId: h.toolCallId, rowId: h.rowId, question: h.question } : null);

  // ---- persistence -------------------------------------------------------

  function load(): void {
    try {
      if (!existsSync(deps.file)) return;
      const parsed = JSON.parse(readFileSync(deps.file, "utf8")) as Partial<HoldFile> | null;
      for (const [sk, h] of Object.entries(parsed?.sessions ?? {})) {
        if (h && typeof h.until === "number" && Array.isArray(h.bodies) && (h.state === "pending" || h.state === "later" || h.state === "ok")) {
          state.set(sk, h);
        }
      }
    } catch (err) {
      log(`state file unreadable, starting empty: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Writes the file; false when it cannot (the caller then lets the message through). */
  function save(): boolean {
    try {
      mkdirSync(dirname(deps.file), { recursive: true });
      const sessions: Record<string, SessionHold> = {};
      for (const [sk, h] of state) {
        // An unlocked chat of a phase that is over has nothing left to remember.
        if (h.state === "ok" && h.bodies.length === 0 && h.until <= now()) { state.delete(sk); continue; }
        sessions[sk] = h;
      }
      writeFileAtomic(deps.file, JSON.stringify({ sessions }, null, 2) + "\n");
      return true;
    } catch (err) {
      log(`state file not written: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  // ---- timers: one per chat ---------------------------------------------

  function clearTimerOf(sessionKey: string): void {
    const t = timers.get(sessionKey);
    if (t !== undefined) { clearTimer(t); timers.delete(sessionKey); }
  }

  /** (Re)arms the chat's single timer at its phase's end; a state without anything to deliver has none. */
  function arm(sessionKey: string, atLeastMs = 0): void {
    clearTimerOf(sessionKey);
    const h = state.get(sessionKey);
    if (!h || h.bodies.length === 0) return;
    const wait = Math.max(h.until - now(), atLeastMs, 0);
    // A timer cannot be longer than 2^31-1 ms; a phase that far away re-arms when it fires.
    const capped = Math.min(wait, 2_147_483_000);
    timers.set(sessionKey, setTimer(() => {
      timers.delete(sessionKey);
      if (now() < h.until) { arm(sessionKey); return; }
      void release(sessionKey, "expired");
    }, capped));
  }

  // ---- release -----------------------------------------------------------

  /** Sends the held bodies one after the other, then forgets them. */
  async function release(sessionKey: string, why: "proceed" | "expired"): Promise<void> {
    const h = state.get(sessionKey);
    if (!h || inFlight.has(sessionKey)) return;
    inFlight.add(sessionKey);
    clearTimerOf(sessionKey);
    const bodies = h.bodies;
    const wasPending = h.state === "pending";
    try {
      if (why === "proceed") {
        h.state = "ok";
        h.bodies = [];
        save();
      } else {
        state.delete(sessionKey);
        save();
      }
      // A panel nobody answered ends with the phase: the message goes, the buttons stop being asked.
      if (why === "expired" && wasPending && h.toolCallId) deps.settlePanel(sessionKey, panelOf(h)!, EXPIRED_ANSWER);
      for (const payload of bodies) {
        try { await deps.resend(sessionKey, payload); }
        catch (err) { log(`held message of ${sessionKey} not delivered: ${err instanceof Error ? err.message : String(err)}`); }
      }
    } finally {
      inFlight.delete(sessionKey);
    }
  }

  // ---- the door ----------------------------------------------------------

  function intercept({ sessionKey, text, body, author }: { sessionKey: string; text: string; body: Record<string, unknown>; author?: unknown }): Intercept {
    try {
      const verdict = savingVerdict(deps.folderOf(sessionKey), now());
      if (!verdict) {
        // The phase is over (or never applied): whatever was held for it is released by its own timer.
        return null;
      }
      let h = state.get(sessionKey);
      if (h && h.until !== verdict.until) { clearTimerOf(sessionKey); state.delete(sessionKey); h = undefined; }
      if (h?.state === "ok") return null;

      if (h && h.bodies.length > 0 && isConfirmWord(text)) {
        // Only a still-open panel has anything to settle; one answered with the later button already says so.
        if (h.state === "pending" && h.toolCallId) deps.settlePanel(sessionKey, panelOf(h)!, PROCEED_LABEL);
        void release(sessionKey, "proceed");
        return { released: true };
      }

      // Hold it. The row first: a message that cannot be stored must not be held.
      const key = typeof body.clientMessageId === "string" && body.clientMessageId.trim() ? body.clientMessageId.trim() : null;
      const stored = deps.storeUserRow(sessionKey, text, key, author);
      if (stored === null) return null;

      const next: SessionHold = h ?? { state: "pending", until: verdict.until, project: verdict.label, toolCallId: null, rowId: null, question: null, bodies: [] };
      next.bodies = [...next.bodies, JSON.stringify({ ...body, savingStoredRow: stored })].slice(-MAX_HELD);
      if (next.state !== "pending" || !next.toolCallId) {
        const id = `saving-${crypto.randomUUID()}`;
        const question = panelQuestion(verdict.until, verdict.label);
        const items = [{
          question,
          header: PANEL_HEADER,
          actions: true,
          options: [
            { label: PROCEED_LABEL, description: "Avvia il turno con il tuo messaggio e sblocca questa chat fino alla fine della fase." },
            { label: LATER_LABEL, description: "Il messaggio resta in attesa e parte da solo alla fine della fase." },
          ],
        }];
        const call: ToolCall = {
          id, name: PANEL_TOOL_NAME, status: "waiting_for_input", args: { questions: items },
          userInputSchema: { kind: "questions", questions: items }, startedAt: now(),
        };
        const rowId = deps.paintPanel(sessionKey, call);
        if (rowId === null) return { pass: true, storedRow: stored };
        next.toolCallId = id;
        next.rowId = rowId;
        next.question = question;
        next.state = "pending";
      }
      state.set(sessionKey, next);
      // A file that cannot be written costs only the restart-proofing: the hold stays in memory, because
      // the row and the panel are already on screen and letting the message through now would double it.
      save();
      arm(sessionKey);
      return { held: true, until: verdict.until };
    } catch (err) {
      log(`intercept failed, message passes: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  function owns(sessionKey: string, toolCallId: string): boolean {
    return state.get(sessionKey)?.toolCallId === toolCallId;
  }

  function answer(sessionKey: string, toolCallId: string, answers: Record<string, unknown>): "proceed" | "later" | null {
    const h = state.get(sessionKey);
    if (!h || h.toolCallId !== toolCallId) return null;
    const said = Object.values(answers).find((v): v is string => typeof v === "string");
    // The standard form also offers a free-text line: a confirm word typed there is the same yes.
    if (said === PROCEED_LABEL || isConfirmWord(said)) {
      deps.settlePanel(sessionKey, panelOf(h)!, PROCEED_LABEL);
      void release(sessionKey, "proceed");
      return "proceed";
    }
    if (said === LATER_LABEL) {
      h.state = "later";
      deps.settlePanel(sessionKey, panelOf(h)!, LATER_LABEL);
      save();
      arm(sessionKey);
      return "later";
    }
    return null;
  }

  function peek(sessionKey: string): { state: HoldState; held: number } | null {
    const h = state.get(sessionKey);
    return h ? { state: h.state, held: h.bodies.length } : null;
  }

  function dispose(): void {
    for (const sk of [...timers.keys()]) clearTimerOf(sk);
    state.clear();
    inFlight.clear();
  }

  // ---- boot: states of a previous run get their timer back ---------------
  load();
  for (const [sk, h] of [...state]) {
    if (h.state === "ok" && h.until <= now()) { state.delete(sk); continue; }
    if (h.bodies.length > 0) arm(sk, h.until <= now() ? BOOT_RELEASE_DELAY_MS : 0);
  }

  return { intercept, owns, answer, peek, dispose };
}

// ---- the instance the routes share ------------------------------------------------
// `chat.ts` builds it (it owns the resend through its own route) and the tool-response route asks it first.

let active: SavingHold | null = null;
export function setSavingHold(h: SavingHold | null): void { if (active && active !== h) active.dispose(); active = h; }
export function getSavingHold(): SavingHold | null { return active; }
