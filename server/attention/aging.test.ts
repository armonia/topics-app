/** @covers HOLD-32 */
import { describe, expect, test } from "bun:test";
import { agedFinished } from "./aging";
import type { AttentionSnapshot } from "../../shared/attention";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const HOUR = 3_600_000;
const row = (subject: string, state: string, agoHours: number, lit = true): AttentionSnapshot =>
  ({ subject, state, lit, since: new Date(NOW - agoHours * HOUR).toISOString() }) as AttentionSnapshot;

describe("agedFinished", () => {
  test("0 hours means never", () => {
    expect(agedFinished([row("topic:a", "finished", 9999)], NOW, 0)).toEqual([]);
  });
  test("a finished subject older than the limit ages, a younger one does not", () => {
    const out = agedFinished([row("topic:old", "finished", 30), row("topic:new", "finished", 2)], NOW, 24);
    expect(out.map((r) => r.subject)).toEqual(["topic:old"]);
  });
  test("a real question never expires, however old", () => {
    expect(agedFinished([row("topic:q", "needs-you", 9999)], NOW, 1)).toEqual([]);
  });
  test("an already seen subject is left alone", () => {
    expect(agedFinished([row("topic:s", "finished", 99, false)], NOW, 1)).toEqual([]);
  });
});
