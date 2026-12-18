/** @covers FREE-01 */
import { describe, expect, test } from "bun:test";
import {
  FREE_GATE_FALLBACK_MARK, FREE_GATE_REJECT_MARK, countFreeGateRejections, freeGateOutcome, freeRouteVerdict, isFreeTaskModel, isPrivateBoard,
} from "./free-models";

const board = { id: "topics-app-heb33m" };

describe("freeRouteVerdict", () => {
  test.each([
    ["Tradurre Zeno in 11 lingue", true],
    ["Sweep: trova tutti i call site di getProvider", true],
    ["Aggiornare la documentazione del README", true],
    ["Scrivere i test per il parser delle date", true],
    ["Refactor del modulo board con i test già verdi", true],
    ["Rivedere la sicurezza dei token OAuth", false],
    ["Fare il merge della PR 2101", false],
    ["Migrazione dei dati utenti al nuovo schema", false],
    ["Tradurre le buste paga dei clienti veri", false],
    ["Ridisegnare la pagina prezzi", false],
  ])("%s → free %p", (text, free) => {
    expect(freeRouteVerdict({ board, text }).free).toBe(free);
  });

  test("a private board is never free, whatever the card says", () => {
    for (const id of ["jarvis-private", "jarvis-eyg4lo", "attilio-x9o2nj"]) {
      expect(isPrivateBoard({ id })).toBe(true);
      expect(freeRouteVerdict({ board: { id }, text: "Tradurre il README" }).free).toBe(false);
    }
    expect(isPrivateBoard({ id: "x", incognito: true })).toBe(true);
    expect(isPrivateBoard(board)).toBe(false);
  });

  test("two rejections close the free route", () => {
    expect(freeRouteVerdict({ board, text: "Tradurre il README", gateRejections: 2 }).free).toBe(false);
  });
});

describe("freeGateOutcome", () => {
  test("a red bar is not the gate's business", () => {
    expect(freeGateOutcome({ checksOk: false, verifier: null, priorRejections: 0 })).toEqual({ pass: false, comments: [] });
  });
  test("green bar and an approving paid verifier pass", () => {
    expect(freeGateOutcome({ checksOk: true, verifier: { approve: true, reason: "" }, priorRejections: 0 }).pass).toBe(true);
  });
  test("first rejection stays on the free model, with the reason in the thread", () => {
    const o = freeGateOutcome({ checksOk: true, verifier: { approve: false, reason: "manca la lingua ja" }, priorRejections: 0 });
    expect(o.pass).toBe(false);
    expect(o.fallbackModel).toBeUndefined();
    expect(o.comments[0]).toStartWith(FREE_GATE_REJECT_MARK);
    expect(o.comments[0]).toContain("manca la lingua ja");
  });
  test("second rejection sends the card back to a paid model, reason kept", () => {
    const o = freeGateOutcome({ checksOk: true, verifier: { approve: false, reason: "test finto" }, priorRejections: 1 });
    expect(o.fallbackModel).toBeNull();
    expect(o.comments[1]).toStartWith(FREE_GATE_FALLBACK_MARK);
    expect(o.comments[1]).toContain("test finto");
    expect(countFreeGateRejections(o.comments.map((content) => ({ content })))).toBe(1);
  });
  test("a silent verifier is a rejection, never a pass", () => {
    expect(freeGateOutcome({ checksOk: true, verifier: null, priorRejections: 0 }).pass).toBe(false);
  });
});

test("isFreeTaskModel", () => {
  expect(isFreeTaskModel("jcode:free-auto")).toBe(true);
  expect(isFreeTaskModel("free-auto")).toBe(true);
  expect(isFreeTaskModel("free:auto")).toBe(false);
  expect(isFreeTaskModel("claude-opus-5")).toBe(false);
  expect(isFreeTaskModel(null)).toBe(false);
});

test("freeUsageRows keeps used or capped channels, busiest first", async () => {
  const { freeUsageRows } = await import("./free-models");
  const ch = (id: string, tokens: number, cap = false) => ({ id, requests: tokens ? 1 : 0, tokens, estimated: 0, cap: cap ? { unit: "tokens" as const, limit: 10, period: "day" } : null, remaining: cap ? 10 - tokens : null, benched: null });
  const out = freeUsageRows({ day: "d", total_tokens: 7, channels: [ch("a", 2), ch("b", 0), ch("c", 5, true), ch("d", 0, true)] });
  expect(out.usedTokens).toBe(7);
  expect(out.rows.map((r) => r.id)).toEqual(["c", "a", "d"]);
  expect(freeUsageRows(null)).toEqual({ usedTokens: 0, rows: [] });
});
