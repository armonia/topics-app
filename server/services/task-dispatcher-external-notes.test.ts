/**
 * @covers HOLD-33
 *
 * The external-session notes of the dispatcher live in ONE slot per card: every wording
 * `describeIntruders` can produce, behind either opening, is covered by a `replaces` prefix.
 */
import { describe, expect, test } from "bun:test";
import { describeIntruders, EXTERNAL_SESSION_NOTE_OPENINGS } from "./task-dispatcher-support";

const covered = (note: string) => EXTERNAL_SESSION_NOTE_OPENINGS.some((o) => note.startsWith(o));
const one = [{ cwd: "/r", branch: "main" }];
const many = [{ cwd: "/r", branch: null }, { cwd: "/r2", branch: null }];

describe("external session notes", () => {
  test("both notes, singular and plural, fall in the replaced slot", () => {
    for (const who of [one, many]) {
      expect(covered(`Attenzione: ${describeIntruders(who)} mentre parte questo agent.`)).toBe(true);
      expect(covered(`Dispatch in attesa: ${describeIntruders(who)} e questa board lavora IN-PLACE.`)).toBe(true);
    }
  });
});
