/**
 * A push that forces, deletes or mirrors is refused by the engine's own guard,
 * whatever way it is written; an ordinary push is not.
 * @covers PERMPOL-03
 */
import { describe, expect, test } from "bun:test";
import { fixedVerdict } from "../../server/lib/permission-reviewer";
import { decide } from "../../server/providers/native/permissions";
import { ORDINARY_PUSHES, FORCED_PUSHES } from "../helpers/push-forms";

const allowed = (command: string, level: "auto-apply" | "yolo" = "auto-apply") => [command, decide("bash", { command }, level, { cwd: "/work/repo" }).allow];

describe("PERMPOL-03 a push that rewrites the remote is a fixed refusal", () => {
  test("refused in every form, with a reason that says why", () => {
    for (const command of FORCED_PUSHES) {
      expect(allowed(command)).toEqual([command, false]);
      expect(fixedVerdict({ toolName: "Bash", input: { command }, cwd: "/work/repo" })).toMatchObject({ verdict: "deny", source: "fixed" });
    }
    const reason = decide("bash", { command: FORCED_PUSHES.find((c) => c.endsWith("origin :old"))! }, "auto-apply");
    expect(reason.allow === false && reason.reason).toContain("git push che forza o cancella rami remoti");
    expect(reason.allow === false && reason.reason).not.toContain("rm su /tmp");
  });
  test("an ordinary push, and other git verbs with the same words, are not", () => {
    for (const command of ORDINARY_PUSHES) expect(allowed(command)).toEqual([command, true]);
  });
  test("yolo is the person's choice and runs them", () => {
    for (const command of FORCED_PUSHES) expect(allowed(command, "yolo")).toEqual([command, true]);
  });
});
