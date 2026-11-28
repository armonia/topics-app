/**
 * The gate a migration runs before it writes (case 4 of 28/11: the split of
 * SOUL.md dropped the "Direttive di Attilio" section and nothing noticed).
 * @covers LOSSLESS-05
 */
import { describe, expect, it } from "bun:test";
import { findLostLines } from "./no-line-loss";

const SOUL = [
  "# SOUL",
  "",
  "## Direttive di Attilio",
  "- Le decisioni arrivano nel Punto.",
  "- Mai mail senza conferma.",
  "",
  "## Stile",
  "Diretto e conciso.",
].join("\n");

describe("findLostLines", () => {
  it("a line that reaches no destination is lost, in its order", () => {
    const after = ["## Stile", "Diretto e conciso."].join("\n");
    expect(findLostLines(SOUL, [after])).toEqual([
      "## Direttive di Attilio", "Le decisioni arrivano nel Punto.", "Mai mail senza conferma.",
    ]);
  });

  it("a line moved to any destination, with another bullet or spacing, is kept; the level-1 title never counts", () => {
    const user = ["## Direttive di Attilio", "* Le decisioni  arrivano nel Punto.", "1. Mai mail senza conferma."].join("\n");
    const soul = ["## Stile", "Diretto e conciso."].join("\n");
    expect(findLostLines(SOUL, [soul, user])).toEqual([]);
  });

  it("a drop the caller allowed by name is not a loss, and only that one", () => {
    const after = ["## Stile", "Diretto e conciso.", "## Direttive di Attilio", "- Mai mail senza conferma."].join("\n");
    expect(findLostLines(SOUL, [after], ["Le decisioni arrivano nel Punto."])).toEqual([]);
    expect(findLostLines(SOUL, [after], [])).toEqual(["Le decisioni arrivano nel Punto."]);
  });
});
