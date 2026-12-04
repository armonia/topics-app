/**
 * THE "THIS MAC ONLY" SWEEP IS A STEP OF THE 5-MINUTE SELF-CHECK ROUND.
 *
 * The sweep tests call `runStayLocalSweep` by hand, so they stay green when the
 * round stops calling it (a pin born after boot would then live until the next
 * restart). The boot cannot be imported by a test, so the wiring is read from
 * source: drop the step from the round and this goes red.
 * @covers KANBAN-116
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const postListen = readFileSync(join(import.meta.dir, "post-listen.ts"), "utf8");

describe("the stay-local sweep is a step of the self-check round", () => {
  test("the startTopicsCheck callback calls runStayLocalSweep before the cures run", () => {
    const start = postListen.indexOf("startTopicsCheck(ctx.db,");
    expect(start).toBeGreaterThan(-1);
    const round = postListen.slice(start, postListen.indexOf("cures.run(sample", start));
    expect(round).toMatch(/runStayLocalSweep\(ctx\.db/);
  });
});
