/**
 * La regola che riconosce un turno aperto DA SOLA dalla CLI.
 *
 * Sta qui e non dentro il test del provider perché è una decisione pura: si
 * prova senza montare un finto processo, e sono le tre esclusioni a valerne la
 * pena. La prima è ovvia, la seconda è quella che si dimentica, la terza è
 * quella che romperebbe il riavvio del server scrivendo in chat la risposta di
 * un turno di ieri.
 * @covers MONITOR-02
 */

import { describe, expect, test } from "bun:test";
import { bufferWoken, cartelloRisveglio, commandWakeBanner, isWokenTurnLine, type WokenSlot } from "./woken-turn";

/** Il caso base: la CLI ha ricominciato a parlare e nessuno ascolta. */
const risveglio = {
  hasHandler: false,
  replayMute: false,
  replaySilent: false,
  kind: "content" as const,
};

describe("isWokenTurnLine", () => {
  test("contenuto + nessuno in ascolto = un turno che nessuno ha chiesto", () => {
    expect(isWokenTurnLine(risveglio)).toBe(true);
  });

  test("i pezzi in streaming contano quanto i blocchi interi", () => {
    // Con `--include-partial-messages` il primo segno di vita di un turno può
    // essere un `stream_event`, non un `assistant`: escluderlo vorrebbe dire
    // svegliarsi in ritardo di qualche centinaio di millisecondi, con i primi
    // pezzi già caduti.
    expect(isWokenTurnLine({ ...risveglio, kind: "partial" })).toBe(true);
  });

  test("con un handler vivo è un turno normale, non un risveglio", () => {
    expect(isWokenTurnLine({ ...risveglio, hasHandler: true })).toBe(false);
  });

  test("durante una riadozione NON si sveglia niente", () => {
    // La guardia che conta. `reattach` rilegge lo store del broker, che contiene
    // turni già finiti: senza queste due esclusioni ogni riavvio del server
    // riscriverebbe in chat la risposta di un turno vecchio.
    expect(isWokenTurnLine({ ...risveglio, replayMute: true })).toBe(false);
    expect(isWokenTurnLine({ ...risveglio, replaySilent: true })).toBe(false);
  });

  test("un `result` non apre niente: chiude, e senza handler non c'è nulla da chiudere", () => {
    expect(isWokenTurnLine({ ...risveglio, kind: "result" })).toBe(false);
  });

  test("rumore e compattazione non sono il modello che parla", () => {
    expect(isWokenTurnLine({ ...risveglio, kind: "noise" })).toBe(false);
    expect(isWokenTurnLine({ ...risveglio, kind: "compaction" })).toBe(false);
    expect(isWokenTurnLine({ ...risveglio, kind: "unknown" })).toBe(false);
    // A rate-limit ping is the plan talking about itself, not the model
    // working: waking a turn on it would resurrect a session nobody prompted.
    expect(isWokenTurnLine({ ...risveglio, kind: "rate_limit" })).toBe(false);
  });

  test("a background agent's line opens nothing, but joins a wake the model already opened", () => {
    // Card C9: a subagent keeps talking after the `result` of the turn that
    // launched it. Its line is not the CLI waking up; the model's line is.
    expect(isWokenTurnLine({ ...risveglio, subagent: true })).toBe(false);
    expect(isWokenTurnLine({ ...risveglio, kind: "partial", subagent: true })).toBe(false);
    // A real wake is held for its adopter and the agent speaks in the middle:
    // that line belongs to the held turn, in order.
    expect(isWokenTurnLine({ ...risveglio, subagent: true, wakeHeld: true })).toBe(true);
  });
});

describe("the woken block of a Monitor's end", () => {
  test("keeps how the Monitor ended next to its last event", () => {
    // Without `end` the row would read as an event of a Monitor that is gone.
    expect(cartelloRisveglio(true, [{ source: "monitor", label: "probe-mon", end: "stream ended", text: "EVT-TWO" }])).toEqual([
      { kind: "woken", label: "probe-mon", source: "monitor", end: "stream ended", text: "EVT-TWO" },
    ]);
    expect(cartelloRisveglio(true, [{ source: "monitor", label: "probe-mon", text: "EVT-ONE" }])).toEqual([
      { kind: "woken", label: "probe-mon", source: "monitor", text: "EVT-ONE" },
    ]);
  });
});

describe("the woken block of a run_command's end (BGVIS-07)", () => {
  test("names the command, its exit code and its last line of output", () => {
    expect(commandWakeBanner({ processId: "p-1", exitCode: 0, label: "CMDJOB", lastLine: "  done 42 " })).toEqual([
      { kind: "woken", source: "command", label: "CMDJOB", exitCode: 0, text: "done 42" },
    ]);
    // No code recorded is said as unknown, never as a success; no output, no text.
    expect(commandWakeBanner({ processId: "p-2", exitCode: null, label: "sleep 5" })).toEqual([
      { kind: "woken", source: "command", label: "sleep 5", exitCode: null },
    ]);
  });

  test("a body without a process id is no command's wake and gets no banner", () => {
    expect(commandWakeBanner(undefined)).toEqual([]);
    expect(commandWakeBanner({ exitCode: 0, label: "x" })).toEqual([]);
  });
});

describe("bufferWoken", () => {
  test("a late adoption gets every whole event: past the bound only partial lines are dropped", () => {
    const slot: WokenSlot = { sessionKey: "s", streamHandler: null, lineStartOffset: undefined } as unknown as WokenSlot;
    for (let i = 0; i < 250; i++) {
      bufferWoken(slot, { type: "assistant", i }, () => {});
      bufferWoken(slot, { type: "stream_event", i }, () => {});
    }
    const held = slot.wokenBuffer!.map((h) => (h.event as { type: string }).type);
    expect(held.filter((t) => t === "assistant")).toHaveLength(250);
    expect(held.filter((t) => t === "stream_event").length).toBeLessThan(200);
  });
});
