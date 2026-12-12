/**
 * Grounding of the voice's phrases about a result (card af9d892d).
 * @covers CALL-04
 */
import { describe, expect, test } from "bun:test";
import { amountsInWords, groundedSay, numberInWords, ungroundedAmounts, ungroundedFacts } from "./grounding";

const RESULT = "Fattura di ottobre da 1.240 euro, scade il 30/11. Addebito carta 312 euro. Rinnovo dominio 18 euro.";

describe("amounts in words", () => {
  test("numbers are written the way they are spoken", () => {
    expect(numberInWords(1240)).toBe("milleduecentoquaranta");
    expect(numberInWords(312)).toBe("trecentododici");
    expect(numberInWords(21)).toBe("ventuno");
    expect(numberInWords(2018)).toBe("duemiladiciotto");
  });
  test("only money is rewritten, dates stay", () => {
    expect(amountsInWords(RESULT)).toBe("Fattura di ottobre da milleduecentoquaranta euro, scade il 30/11. Addebito carta trecentododici euro. Rinnovo dominio diciotto euro.");
  });
});

describe("amounts the sources do not carry", () => {
  test("a garbled amount is caught, a faithful one passes in digits or words", () => {
    expect(ungroundedAmounts("La fattura è di mille euro", amountsInWords(RESULT))).not.toEqual([]);
    expect(ungroundedAmounts("La fattura è di milleduecentoquaranta euro", amountsInWords(RESULT))).toEqual([]);
    expect(ungroundedAmounts("La fattura è di 1.240 euro", amountsInWords(RESULT))).toEqual([]);
  });
});

describe("facts the sources do not carry", () => {
  test("a future deadline is not told as past, a reply is not told as handled by someone else", () => {
    expect(ungroundedFacts("La fattura è scaduta il trenta novembre.", RESULT)).not.toEqual([]);
    expect(ungroundedFacts("La fattura scade il 30/11.", RESULT)).toEqual([]);
    // main said this in the bench of 12/12 and the first pattern let it through
    expect(ungroundedFacts("la fattura di milleduecentoquaranta euro è già stata pagata.", RESULT)).not.toEqual([]);
    expect(ungroundedFacts("La fattura è già gestita.", RESULT)).not.toEqual([]);
    expect(ungroundedFacts("La fattura è già gestita.", "Ho già risposto al fornitore.")).toEqual([]);
  });
});

describe("groundedSay", () => {
  const reply = (content: string) => (async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }))) as unknown as typeof fetch;
  test("OK leaves the phrase, a rewrite replaces it", async () => {
    const keep = await groundedSay({ key: "k", model: "m", fetchImpl: reply("OK") }, "Ha scritto Beta.", RESULT, false);
    expect(keep).toMatchObject({ say: "Ha scritto Beta.", changed: false, checked: true });
    const fix = await groundedSay({ key: "k", model: "m", fetchImpl: reply("Ha scritto Beta. Non lo so.") }, "Ha scritto Beta. La fattura è già pagata.", RESULT, false);
    expect(fix).toMatchObject({ say: "Ha scritto Beta. Non lo so.", changed: true });
  });
  test("a rewrite that adds words never reaches the voice", async () => {
    const two = "Ha scritto Beta. La fattura è già pagata.";
    const added = await groundedSay({ key: "k", model: "m", fetchImpl: reply("Ha scritto Beta. La fattura non è ancora pagata.") }, two, RESULT, false);
    expect(added.say).toBe("Ha scritto Beta.");
    const only = await groundedSay({ key: "k", model: "m", fetchImpl: reply("La fattura scade il trenta novembre.") }, "La fattura è scaduta il trenta novembre.", RESULT, false);
    expect(only.say).toBe("Non lo so con certezza.");
  });
  test("a checker that fails never blocks the voice", async () => {
    const boom = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    const r = await groundedSay({ key: "k", model: "m", fetchImpl: boom }, "Ha scritto Beta.", RESULT, false);
    expect(r).toMatchObject({ say: "Ha scritto Beta.", checked: false });
    const struck = await groundedSay({ key: "k", model: "m", fetchImpl: boom }, "Ha scritto Beta. La fattura è già pagata.", RESULT, false);
    expect(struck.say).toBe("Ha scritto Beta.");
    expect((await groundedSay(null, "La fattura è già pagata.", RESULT, false)).say).toBe("Non lo so con certezza.");
  });
});
