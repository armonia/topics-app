/**
 * What the caller hears: thought never spoken, no doubles.
 * @covers CALL-04
 */
import { describe, expect, test } from "bun:test";
import { ackFits, spokenText } from "./call-rules";

describe("spokenText", () => {
  test("the model's thought never reaches the transcript, even split over chunks", () => {
    expect(spokenText("<\\speaker:thought>The user says I repeated myself.</speaker:thought> Hai ragione.").trim()).toBe("Hai ragione.");
    expect(spokenText("<\\speaker:thought>The user says I repeated myself and I need the tool")).toBe("");
    expect(spokenText("Ok, vediamo <spea")).toBe("Ok, vediamo ");
  });
  test("a piece said twice in a row is kept once", () => {
    expect(spokenText("Scusa, non ho capito bene: Scusa, non ho capito bene: mi hai chiesto del preventivo?")).toBe("Scusa, non ho capito bene: mi hai chiesto del preventivo?");
    expect(spokenText("Va bene, va bene, ci penso io.")).toBe("Va bene, va bene, ci penso io.");
  });
});

describe("ackFits", () => {
  test("no apology, no confession, no unprompted «hai ragione»", () => {
    expect(ackFits("Mi scuso, non lo so.", "che è un problema")).toBe(false);
    expect(ackFits("Scusa, non ho capito bene.", "vedi le mail")).toBe(false);
    expect(ackFits("Hai ragione, ci sto lavorando.", "eh no lo capirai")).toBe(false);
    expect(ackFits("Hai ragione, ci sto lavorando.", "mi hai fatto aspettare")).toBe(true);
    expect(ackFits("Un attimo, vediamo.", "che ne pensi")).toBe(true);
    expect(ackFits("Ok, apro le mail.", "vedi le mail")).toBe(false);
    expect(ackFits("Mh.", "che ne pensi")).toBe(true);
  });
});
