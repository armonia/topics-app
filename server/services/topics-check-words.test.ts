/** @covers AGENTS-NOW-03 */
import { expect, test } from "bun:test";
import { counted, hourWords, lostWords } from "./topics-check-words";

test("Italian decimals, the singular where there is one, days from two on", () => {
  expect([0.25, 1, 2.5, 47.9, 48, 1100.1].map(lostWords)).toEqual(["0,3 ore perse", "1 ora persa", "2,5 ore perse", "47,9 ore perse", "2 giorni persi", "46 giorni persi"]);
  expect([1, 9].map(hourWords)).toEqual(["1 ora", "9 ore"]);
  expect([1, 8].map((n) => counted(n, "prova verde", "prove verdi"))).toEqual(["1 prova verde", "8 prove verdi"]);
});
