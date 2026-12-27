/** @covers TURN-CEILING-05 */
import { describe, expect, test } from "bun:test";
import { CALM_HEAT, type HeatSnapshot } from "./machine-heat";
import { heatExplained, heatSignal, heatWait, trHeatIt } from "./machine-heat-words";

const NOW = 1_800_000_000_000;
const hot = (over: Partial<HeatSnapshot>): HeatSnapshot => ({ ...CALM_HEAT, level: 3, since: NOW - 60_000, machine: "Mac", ...over });
const build = { name: "swift-build", kind: "compile" as const, project: "arm-tracker", sessionKey: null };

describe("what a hot computer says", () => {
  test("the signal always says what weighs, then the end or how many wait", () => {
    expect(heatSignal(hot({ cause: build, resumeAt: NOW + 4 * 60_000, waiting: 3 }), NOW, trHeatIt)).toBe("Mac carico · compilazione · ~4 min");
    expect(heatSignal(hot({ outside: "Chrome", waiting: 3 }), NOW, trHeatIt)).toBe("Mac carico · Chrome · 3 in attesa");
    expect(heatSignal(hot({ cause: { ...build, name: "ffmpeg", kind: null }, waiting: 1 }), NOW, trHeatIt)).toBe("Mac carico · ffmpeg · 1 in attesa");
    expect(heatSignal(hot({}), NOW, trHeatIt)).toBe("Mac carico · va tutto più piano");
  });
  test("the line of a chat speaks of the chat, never of the computer alone", () => {
    expect(heatWait(hot({ cause: build, resumeAt: NOW + 4 * 60_000 }), NOW, trHeatIt)).toBe("Aspetta la compilazione · ~4 min");
    expect(heatWait(hot({ outside: "Chrome" }), NOW, trHeatIt)).toBe("Aspetta che il Mac si liberi");
  });
  test("the explanation: what, since when, what is held, when it goes on", () => {
    expect(heatExplained(hot({ cause: build, causeSince: NOW - 12 * 60_000, resumeAt: NOW + 4 * 60_000, waiting: 3 }), NOW, trHeatIt))
      .toEqual(["Pesa swift-build di arm-tracker, da 12 min.", "Per questo aspettano 3 lavori.", "Riparte da solo fra circa 4 min."]);
    expect(heatExplained(hot({ outside: "Chrome" }), NOW, trHeatIt)).toEqual(["Pesa Chrome.", "Non è fermo niente: va solo più piano."]);
    expect(heatExplained(hot({ cause: build, waiting: 1 }), NOW, trHeatIt)[2]).toBe("Riparte da solo appena finisce la compilazione.");
  });
});
