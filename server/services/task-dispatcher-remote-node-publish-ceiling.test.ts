/**
 * @covers KANBAN-142
 * The node delivery's publish ceiling must outlive the push it waits for: a shorter one parks a card whose push is
 * still running (13/12/2026: 14 deliveries parked at 30 s while the pre-push hooks took 25-50 s).
 */
import { describe, expect, test } from "bun:test";
import { SPAWN_TIMEOUT } from "../lib/bounded-spawn";
import { NODE_PUBLISH_CEILING_MS } from "./task-dispatcher-remote-node";

describe("node delivery publish ceiling", () => {
  test("waits at least as long as the push's own deadline", () => {
    expect(NODE_PUBLISH_CEILING_MS).toBeGreaterThan(SPAWN_TIMEOUT.commit);
  });

  test("the race in finishLanding uses it, not a literal", async () => {
    const src = await Bun.file(new URL("./task-dispatcher-remote-node.ts", import.meta.url)).text();
    expect(src).toContain("const PUBLISH_CEILING_MS = NODE_PUBLISH_CEILING_MS;");
    expect(src).not.toMatch(/PUBLISH_CEILING_MS = \d/);
  });
});
