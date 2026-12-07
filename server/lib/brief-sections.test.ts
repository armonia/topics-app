/**
 * @covers SCHED-04
 */
import { describe, expect, test } from "bun:test";
import { collectSections, parseSections } from "./brief-sections";

describe("brief sections", () => {
  test("parseSections drops malformed entries and defaults the timeout", () => {
    expect(parseSections(null)).toEqual([]);
    expect(parseSections({ sections: [{ command: "" }, 3, { command: "a" }, { name: "b", command: "b", timeoutSec: 5 }] })).toEqual([
      { name: "a", command: "a", timeoutSec: 30 },
      { name: "b", command: "b", timeoutSec: 5 },
    ]);
  });

  test("collectSections keeps only non-empty successful output, in order", async () => {
    const outputs: Record<string, { code: number; stdout: string } | Error> = {
      one: { code: 0, stdout: " first \n" },
      empty: { code: 0, stdout: "  " },
      bad: { code: 1, stdout: "nope" },
      boom: new Error("spawn"),
      two: { code: 0, stdout: "second" },
    };
    const sections = Object.keys(outputs).map((command) => ({ name: command, command, timeoutSec: 1 }));
    const blocks = await collectSections(sections, async (command) => {
      const o = outputs[command]!;
      if (o instanceof Error) throw o;
      return o;
    });
    expect(blocks).toEqual(["first", "second"]);
  });
});
