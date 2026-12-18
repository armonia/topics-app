/**
 * @covers CLITRANS-01
 */
import { describe, expect, test } from "bun:test";
import { parseCompare, runVis } from "./vis";

describe("topics vis", () => {
  test("--help exits 0 and lists the commands", async () => {
    const r = await runVis(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("side-by-side");
  });

  test("parseCompare reads the fraction magick prints in parentheses", () => {
    expect(parseCompare("654.505 (0.000628944)")).toEqual({ pixels: 654.505, ratio: 0.000628944 });
    expect(parseCompare("12").ratio).toBeNull();
  });

  test("a missing file is an error, an unknown command exits 2", async () => {
    expect((await runVis(["meta", "/nonexistent.png"])).code).toBe(1);
    expect((await runVis(["bogus"])).code).toBe(2);
  });

  test("diff without arguments exits 2", async () => {
    expect((await runVis(["diff"])).code).toBe(2);
  });
});

describe("topics vis watch and giuria", () => {
  test("watch and giuria without arguments print usage", async () => {
    expect((await runVis(["watch"])).code).toBe(2);
    expect((await runVis(["giuria"])).code).toBe(2);
  });
  test("giuria --help is reachable", async () => {
    const r = await runVis(["giuria", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("--atteso");
  });
});
