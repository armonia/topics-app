/**
 * @covers CHAT-DEF-04
 *
 * Partial: the composer controls are sensible and wired. The rendering half
 * lives in the Chat component specs.
 */
import { describe, expect, test } from "bun:test";
import { decideComposerAction, offersVoice } from "./composerAction";

describe("decideComposerAction", () => {
  describe("idle (busy=false)", () => {
    test("empty composer is disabled — there is nothing to do", () => {
      expect(decideComposerAction({ busy: false, hasContent: false })).toEqual({
        kind: "disabled",
      });
    });

    test("composer with content sends — the canonical happy path", () => {
      expect(decideComposerAction({ busy: false, hasContent: true })).toEqual({
        kind: "send",
      });
    });
  });

  describe("busy (streaming / loading / thinking / waiting-for-tool-input)", () => {
    test("empty composer offers Stop — agent owns the turn, user can abort", () => {
      expect(decideComposerAction({ busy: true, hasContent: false })).toEqual({
        kind: "stop",
      });
    });

    test("composer with content queues — preserves typed text for after the stream", () => {
      // Critical UX invariant: typing while streaming must NOT lose the text.
      // The queue path persists it and auto-sends on stream:end.
      expect(decideComposerAction({ busy: true, hasContent: true })).toEqual({
        kind: "queue",
      });
    });
  });

  describe("domanda a schermo", () => {
    test("con testo scritto il bottone RISPONDE, non accoda", () => {
      // Il caso che ha morso: accodare mentre una domanda aspetta significa
      // aspettare la fine di un turno che finisce solo rispondendo. Il testo
      // deve andare alla domanda.
      expect(decideComposerAction({ busy: true, hasContent: true, awaitingAnswer: true })).toEqual({
        kind: "answer",
      });
    });

    test("a campo vuoto resta «ferma»: non c'è niente da rispondere", () => {
      expect(decideComposerAction({ busy: true, hasContent: false, awaitingAnswer: true })).toEqual({
        kind: "stop",
      });
    });

    test("domanda che il testo NON può rispondere ⇒ si torna alla coda", () => {
      // `awaitingAnswer` è già filtrato da `canAnswerWithText`: domande
      // multiple ed elicitation arrivano qui come false.
      expect(decideComposerAction({ busy: true, hasContent: true, awaitingAnswer: false })).toEqual({
        kind: "queue",
      });
    });
  });

  describe("work a closed turn left running in the background", () => {
    test("an empty composer offers Stop for it instead of a dead button", () => {
      expect(decideComposerAction({ busy: false, hasContent: false, backgroundWork: true })).toEqual({ kind: "stop" });
    });

    test("typed text still sends: the CLI answers it while the work runs", () => {
      expect(decideComposerAction({ busy: false, hasContent: true, backgroundWork: true })).toEqual({ kind: "send" });
    });
  });

  describe("voice or text, never both", () => {
    test("an empty idle field offers the microphone, in the place of a dead Send", () => {
      expect(offersVoice({ busy: false, hasContent: false })).toBe(true);
    });

    test("anything to send takes the place: text, a file, a picture, an answer", () => {
      expect(offersVoice({ busy: false, hasContent: true })).toBe(false);
      expect(offersVoice({ busy: true, hasContent: true })).toBe(false);
      expect(offersVoice({ busy: true, hasContent: true, awaitingAnswer: true })).toBe(false);
    });

    test("an open turn shows Stop alone", () => {
      expect(offersVoice({ busy: true, hasContent: false })).toBe(false);
    });

    test("agents left in the background do not take the voice away", () => {
      const state = { busy: false, hasContent: false, backgroundWork: true };
      expect(offersVoice(state)).toBe(true);
      expect(decideComposerAction(state)).toEqual({ kind: "stop" });
    });
  });

  test("decision is pure: same input → same output (no hidden state)", () => {
    const probe = { busy: true, hasContent: false };
    const first = decideComposerAction(probe);
    const second = decideComposerAction(probe);
    expect(first).toEqual(second);
  });
});
