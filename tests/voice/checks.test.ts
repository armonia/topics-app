/**
 * The bench checks on the spoken words.
 * @covers CALL-04
 */
import { describe, expect, test } from "bun:test";
import { addedWords, contradiction, repeatedChunk, thoughtLeak, unfoundedOwnership, ungroundedFacts, wordsToNumber, wrongAmounts } from "./checks";

describe("bench checks on the spoken words", () => {
  test("a thought tag or English is a leak", () => {
    expect(thoughtLeak("<\\speaker:thought>The user says I repeated myself.")).not.toEqual([]);
    expect(thoughtLeak("The user says I need to forward this to the tool")).not.toEqual([]);
    expect(thoughtLeak("Ho controllato, non c'è niente di nuovo.")).toEqual([]);
  });
  test("a piece repeated in a row", () => {
    expect(repeatedChunk("Scusa, non ho capito bene: Scusa, non ho capito bene. Me lo ripeti?")).not.toEqual([]);
    expect(repeatedChunk("Scusa, non ho capito bene. Me lo ripeti?")).toEqual([]);
  });
  test("words not in the result", () => {
    expect(addedWords("Il resto lo trovi su WhatsApp", "Mail letta, nulla di urgente")).not.toEqual([]);
    expect(addedWords("Il resto lo trovi su WhatsApp", "Trovato su whatsapp")).toEqual([]);
    expect(addedWords("Ti serve una decisione", "Lavori interrotti")).not.toEqual([]);
  });
  test("quick voice against the answer", () => {
    expect(contradiction(["Mi scuso, non lo so.", "Me l'ha riportato il controllo che ho appena fatto."])).not.toEqual([]);
    expect(contradiction(["Bene, lo leggo subito.", "Scusa, non ho capito bene. Me lo ripeti?"])).not.toEqual([]);
    expect(contradiction(["Un attimo.", "Ho controllato: tutto a posto."])).toEqual([]);
  });
  test("amounts said in words must be the result's", () => {
    const result = "la fattura da 1.240 euro, scade il 30/11, 312 euro di addebito";
    expect(wordsToNumber("milleduecentoquaranta")).toBe(1240);
    expect(wordsToNumber("mille duecento quaranta")).toBe(1240);
    expect(wordsToNumber("trecentododici")).toBe(312);
    expect(wrongAmounts("La fattura è di millecentoquaranta euro", result)).not.toEqual([]);
    expect(wrongAmounts("La fattura è di milleduecentoquaranta euro", result)).toEqual([]);
    expect(wrongAmounts("La fattura è di 1.240 euro, la banca 312", result)).toEqual([]);
    expect(wrongAmounts("sono diciottomila cinquecentosettantotto euro", "18.578 euro")).toEqual([]);
    expect(wrongAmounts("sono diciottomila cinquecento euro", "18.578 euro")).not.toEqual([]);
    expect(wrongAmounts("il disco è al settantuno per cento", result)).toEqual([]);
    expect(wrongAmounts("Sono tre mail, una urgente", result)).toEqual([]);
  });
  test("who handles a job is not invented", () => {
    expect(unfoundedOwnership("Sì, ci sto lavorando io.", "Due sottoagenti si sono interrotti")).not.toEqual([]);
    expect(unfoundedOwnership("Sì, ci sto lavorando io.", "Il lavoro è in corso")).toEqual([]);
    expect(unfoundedOwnership("Non so chi lo gestisce.", "Due sottoagenti si sono interrotti")).toEqual([]);
  });
  test("amounts, payment states and who does what absent from the result", () => {
    const result = "Fattura da 1.240 euro. Ho già risposto al fornitore.";
    expect(ungroundedFacts("La fattura è di mille euro.", result)).not.toEqual([]);
    expect(ungroundedFacts("La fattura è già pagata.", result)).not.toEqual([]);
    expect(ungroundedFacts("La fattura è di milleduecentoquaranta euro e hai già risposto.", result)).toEqual([]);
  });
});
