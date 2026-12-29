/** @covers CHAT-TOOL-16 */
import { describe, expect, test } from "bun:test";
import { heldLine, splitHeldLine, withHeldLine } from "./held-command";

describe("the held line of a running tail", () => {
  test("goes under the output and comes back out of it", () => {
    for (const output of ["", "r1", "r1\nr2"]) {
      expect(splitHeldLine(withHeldLine(output, heldLine("frozen", 1_798_424_793_753)))).toEqual({ output, held: { state: "frozen", since: 1_798_424_793_753 } });
    }
    expect(splitHeldLine(heldLine("queued", 5))).toEqual({ output: "", held: { state: "queued", since: 5 } });
  });

  test("nothing holds the command: the tail is the output", () => {
    expect(withHeldLine("r1\n", undefined)).toBe("r1\n");
    expect(splitHeldLine("r1\n")).toEqual({ output: "r1\n" });
    // Only the last line says it: one the command printed on the way is output.
    expect(splitHeldLine("[topics: frozen since 5]\nr1").held).toBeUndefined();
  });
});
