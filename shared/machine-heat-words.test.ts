/** @covers TURN-CEILING-05 */
import { describe, expect, test } from "bun:test";
import { CALM_HEAT, type HeatSnapshot } from "./machine-heat";
import { heatExplained, heatLine, heatSignal, heatWait, trHeatIt } from "./machine-heat-words";

const NOW = 1_800_000_000_000;
const hot = (over: Partial<HeatSnapshot>): HeatSnapshot => ({ ...CALM_HEAT, level: 3, since: NOW - 60_000, machine: "Mac", ...over });
const build = { name: "swift-build", kind: "compile" as const, project: "arm-tracker", sessionKey: null };

describe("what a hot computer says", () => {
  test("the signal always says who weighs most, then what is held or when it ends", () => {
    const chrome = { kind: "program" as const, name: "Chrome" };
    expect(heatSignal(hot({ cause: build, resumeAt: NOW + 4 * 60_000 }), NOW, trHeatIt)).toBe("Mac carico · compilazione · ~4 min");
    expect(heatSignal(hot({ heaviest: chrome, waiting: 8 }), NOW, trHeatIt)).toBe("Mac carico · Chrome · 8 chat riprendono da sole, i tuoi messaggi partono subito");
    expect(heatSignal(hot({ heaviest: chrome, waiting: 1 }), NOW, trHeatIt)).toBe("Mac carico · Chrome · 1 chat riprende da sola, i tuoi messaggi partono subito");
    expect(heatSignal(hot({ cause: { ...build, name: "ffmpeg", kind: null }, waiting: 1, paused: [build] }), NOW, trHeatIt)).toBe("Mac carico · ffmpeg · 1 lavoro in pausa riprende da solo");
    expect(heatSignal(hot({}), NOW, trHeatIt)).toBe("Mac carico · va tutto più piano");
  });
  test("in the column it fits whole: who weighs and how long it lasts, or who waits", () => {
    expect(heatLine(hot({ heaviest: { kind: "topics", name: "" }, waiting: 8 }), NOW, trHeatIt)).toBe("Mac carico · 8 chat in attesa");
    expect(heatLine(hot({ heaviest: { kind: "agents", name: "" }, waiting: 2 }), NOW, trHeatIt)).toBe("Mac carico · 2 chat in attesa");
    expect(heatLine(hot({ cause: build, waiting: 1 }), NOW, trHeatIt)).toBe("Mac carico · 1 chat in attesa");
    expect(heatLine(hot({ cause: build, waiting: 1, paused: [build] }), NOW, trHeatIt)).toBe("Mac carico · 1 lavoro in pausa");
    expect(heatLine(hot({ cause: build, waiting: 3, resumeAt: NOW + 4 * 60_000 }), NOW, trHeatIt)).toBe("Mac carico · compilazione · ~4 min");
    expect(heatLine(hot({ cause: build, resumeAt: NOW + 4 * 60_000 }), NOW, trHeatIt)).toBe("Mac carico · compilazione · ~4 min");
    expect(heatLine(hot({}), NOW, trHeatIt)).toBe("Mac carico · va tutto più piano");
  });
  /** @covers TURN-CEILING-08 */
  test("Topics, its agents and the system are named like anybody else", () => {
    const said = (kind: "topics" | "agents" | "system" | "compile", machine: "Mac" | "computer" = "Mac") =>
      heatSignal(hot({ heaviest: { kind, name: "" }, machine }), NOW, trHeatIt);
    expect([said("topics"), said("agents"), said("system"), said("compile"), said("system", "computer")])
      .toEqual(["Mac carico · Topics", "Mac carico · agenti di Topics", "Mac carico · macOS", "Mac carico · compilazione", "Computer carico · il sistema"]);
  });
  test("the line of a chat speaks of the chat, never of the computer alone", () => {
    expect(heatWait(hot({ cause: build, resumeAt: NOW + 4 * 60_000 }), NOW, trHeatIt)).toBe("Aspetta la compilazione · ~4 min");
    expect(heatWait(hot({ heaviest: { kind: "program", name: "Chrome" } }), NOW, trHeatIt)).toBe("Aspetta che il Mac si liberi");
  });
  test("the explanation: what, since when, what is held, when it goes on", () => {
    expect(heatExplained(hot({ cause: build, causeSince: NOW - 12 * 60_000, waiting: 3 }), NOW, trHeatIt))
      .toEqual(["3 chat riprendono da sole, i tuoi messaggi partono subito.", "Pesa di più swift-build di arm-tracker, da 12 min.", "Le chat partono una alla volta, quando finisce la compilazione."]);
    expect(heatExplained(hot({ cause: build, waiting: 3, resumeAt: NOW + 4 * 60_000 }), NOW, trHeatIt).at(-1)).toBe("Si libera fra ~4 min.");
    expect(heatExplained(hot({ heaviest: { kind: "program", name: "Chrome" }, waiting: 1 }), NOW, trHeatIt).at(-1)).toBe("Le chat partono una alla volta, quando il Mac si libera.");
    expect(heatExplained(hot({ heaviest: { kind: "program", name: "Chrome" } }), NOW, trHeatIt)).toEqual(["Non è fermo niente: va solo più piano.", "Pesa di più Chrome."]);
    expect(heatExplained(hot({ cause: build, waiting: 2, paused: [build] }), NOW, trHeatIt).slice(0, 2)).toEqual(["1 chat riprende da sola, i tuoi messaggi partono subito.", "1 lavoro in pausa riprende da solo."]);
  });
});
