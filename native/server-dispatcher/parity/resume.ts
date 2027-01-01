/** The resume envelopes of the Rust dispatcher, held to what Bun's `createResume` wrote. */
import { describe, expect, test } from "bun:test";
import type { Driver } from "../driver";
import { cases, digest } from "./cases";

export function resumeCases(driver: Driver): void {
  describe("resume", () => {
    test("the board rules, byte for byte", async () => {
      const got = await driver.call("resume.rules") as Record<string, string>;
      for (const [name, value] of Object.entries(got)) expect({ name, value }).toEqual({ name, value: cases.take(`rule ${name}`) });
    });

    test("buildResume", async () => {
      for (const message of ["fix it", "", "   \n\t ", "\u00a0\ufeff", "\u0085", "  two\nlines  "]) {
        for (const bar of [undefined, null, "", "green"]) {
          const expected = cases.take("buildResume");
          expect(digest(await driver.call("resume.buildResume", { id: "t-1", message, hasBar: !!bar, clock: "CLOCK" }))).toBe(expected);
        }
      }
    });

    test("continue nudge, ordinary and last turn", async () => {
      for (const [attempts, cap] of [[0, 2], [1, 2], [2, 2], [3, 2]] as const) {
        expect(await driver.call("resume.continueNudge", { id: "t-1", lastChance: attempts >= cap })).toBe(cases.take("continueNudge"));
      }
    });

    test("isSqliteBusy, errors that are not busy included", async () => {
      const errors: Array<[string | undefined, string]> = [
        ["SQLITE_BUSY", "x"], ["SQLITE_LOCKED", "x"], [undefined, "Database is LOCKED"], [undefined, "sqlite_busy here"],
        ["SQLITE_CONSTRAINT", "constraint failed"], [undefined, "boom"], [undefined, ""],
      ];
      for (const [code, message] of errors) {
        expect(await driver.call("resume.isSqliteBusy", { code, message })).toBe(cases.take("isSqliteBusy"));
      }
    });
  });
}
