/**
 * The default engine and fallback order of every board, on the reserved '*' row:
 * `getBoardSettings` hands them to a board that has no value of its own.
 *
 * @covers MP-DISPATCH-02
 */
import { test, expect, describe } from "bun:test";
import { freshDb, svc } from "./tasks-test-db";

const BOARD = "board-without-row";
const GLOBAL = { dispatchModel: "claude-code:auto", dispatchFallbackOrder: ["claude"] };

describe("global default engine and fallback order", () => {
  test("a board with no row inherits both from the '*' row", () => {
    const s = svc(freshDb());
    s.updateBoardSettings("*", GLOBAL);
    expect(s.getBoardSettings(BOARD)).toMatchObject(GLOBAL);
  });

  test("a board with a row but no value of its own inherits them too", () => {
    const s = svc(freshDb());
    s.updateBoardSettings("*", GLOBAL);
    s.updateBoardSettings(BOARD, { dispatchEffort: "high" });
    expect(s.getBoardSettings(BOARD)).toMatchObject(GLOBAL);
  });

  test("a board with its own values keeps them", () => {
    const s = svc(freshDb());
    s.updateBoardSettings("*", GLOBAL);
    const own = { dispatchModel: "codex:auto", dispatchFallbackOrder: ["codex", "jcode"] };
    s.updateBoardSettings(BOARD, own);
    expect(s.getBoardSettings(BOARD)).toMatchObject(own);
  });

  test("an empty '*' row means auto and the built-in order", () => {
    const s = svc(freshDb());
    const builtIn = { dispatchModel: "auto", dispatchFallbackOrder: null };
    expect(s.getBoardSettings(BOARD)).toMatchObject(builtIn);
    s.updateBoardSettings("*", GLOBAL);
    s.updateBoardSettings("*", { dispatchModel: "auto", dispatchFallbackOrder: [] });
    expect(s.getBoardSettings(BOARD)).toMatchObject(builtIn);
  });
});
