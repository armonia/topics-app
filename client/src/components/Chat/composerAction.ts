/**
 * Decide what the single composer button in `ChatInput` should do RIGHT NOW.
 *
 * We collapse four UI choices (send, stop, queue, disabled) into a pure
 * function of two booleans so the JSX in `ChatInput.tsx` stops carrying the
 * branching logic in its className/disabled/title attributes (where it had
 * grown unreadable) and so the rules are unit-testable.
 *
 * Product rules — agreed with the user, see commit history for context:
 *
 *   ─ idle & input empty         → disabled (nothing to do)
 *   ─ idle & input has content   → send (submit message)
 *   ─ busy & input empty         → stop (abort the in-flight turn)
 *   ─ busy & input has content   → queue (accoda; will auto-send on stream end)
 *   ─ idle & empty & background  → stop (the work a closed turn left running)
 *   ─ domanda a schermo & filled → answer (il testo VA alla domanda)
 *
 * "Busy" is anything that means the agent owns the turn right now:
 * streaming tokens, waiting for the first token after submit (loading),
 * a thinking block in progress, OR a tool call that has paused the stream
 * to ask the user for input via the upcoming `waiting_for_input` state.
 * Treating `waiting_for_input` as busy keeps Stop available as an escape
 * hatch even while the form is open — abort cancels the whole turn,
 * including the pending question.
 *
 * The "has content" signal is broader than "non-empty textarea": pending
 * files and pasted images also count, because clicking Send with no typed
 * text but an attached image is a legitimate submit.
 */

export type ComposerAction =
  | { kind: "send" }
  | { kind: "stop" }
  | { kind: "queue" }
  | { kind: "answer" }
  | { kind: "disabled" };

export interface ComposerActionInput {
  /**
   * True when the composer has *something* to submit: typed text, a pending
   * file attachment, or a pasted image. Determines whether the busy-state
   * button is "queue this for after the stream" vs "stop the stream".
   */
  hasContent: boolean;
  /**
   * True when the assistant currently owns the turn: streaming, loading
   * (post-submit pre-first-token), thinking, or waiting for the user to
   * answer a tool's `AskUserQuestion`-style request. While busy, the
   * primary button is never "send" — it's "stop" or "queue" depending on
   * whether the composer has anything in it.
   */
  busy: boolean;
  /**
   * C'è una domanda a schermo che il testo libero può rispondere
   * (`state/pendingAsk.ts`). Vince su "occupato": mentre la domanda è aperta il
   * turno non riparte da solo, quindi accodare il testo lo lascerebbe fermo
   * fino allo scadere dell'ask. Il bottone dice "rispondi" perché è ciò che
   * `sendMessage` fa davvero — instrada a `/api/chat/tool-response`.
   *
   * A campo VUOTO resta «ferma»: senza niente da mandare, l'unica azione utile
   * su un turno appeso è ancora annullarlo.
   */
  awaitingAnswer?: boolean;
  /**
   * No turn open, but the last one left work running in the background (an
   * agent, a Bash, a Monitor). An empty composer offers Stop for that work
   * instead of a dead button; typed text still sends, the CLI answers it
   * while the work runs.
   */
  backgroundWork?: boolean;
}

export function decideComposerAction(input: ComposerActionInput): ComposerAction {
  if (input.awaitingAnswer && input.hasContent) return { kind: "answer" };
  if (input.busy) {
    return input.hasContent ? { kind: "queue" } : { kind: "stop" };
  }
  if (input.hasContent) return { kind: "send" };
  return input.backgroundWork ? { kind: "stop" } : { kind: "disabled" };
}

/**
 * Voice or text, never both: the microphone holds the place of Send while the
 * field is empty and leaves it at the first character. A recording goes out as
 * its own message, so beside a half-written one it would only mislead; adding
 * to the text by voice is dictation, in the «+».
 *
 * An open turn shows Stop alone. Work left in the background does not close
 * the microphone: the person can still talk, so the two stand side by side.
 */
export function offersVoice(input: ComposerActionInput): boolean {
  return !input.hasContent && !input.busy;
}
