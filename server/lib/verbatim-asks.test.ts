/** @covers SUBAGENT-41 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { withPersonAsks } from "./verbatim-asks";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");

function db(rows: Array<[key: string, role: string, content: string, clientId: string | null, ts: string]>): Database {
  const d = new Database(":memory:");
  d.run("CREATE TABLE messages (session_key TEXT, role TEXT, content TEXT, client_message_id TEXT, timestamp TEXT, sort_order INTEGER)");
  rows.forEach((r, i) => d.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)", [...r, i]));
  return d;
}

describe("withPersonAsks (SUBAGENT-41)", () => {
  const sample = db([
    ["topic:a", "user", "old request", "00000000-0000-4000-8000-000000000000", "2026-12-18T12:00:00.000Z"],
    ["topic:a", "user", "should the wall bridge not be timed?", "00000000-0000-4000-8000-000000000001", "2026-12-21T11:51:00.000Z"],
    ["topic:a", "user", "A sub-agent you spawned finished a turn", "drive:1", "2026-12-21T11:52:00.000Z"],
    ["topic:a", "assistant", "keep the reps", "00000000-0000-4000-8000-000000000002", "2026-12-21T11:53:00.000Z"],
    ["topic:b", "user", "another chat", "00000000-0000-4000-8000-000000000003", "2026-12-21T11:54:00.000Z"],
    ["topic:a", "user", "and remove the X", "00000000-0000-4000-8000-000000000004", "2026-12-21T11:55:00.000Z"],
  ]);

  test("carries the person's recent words, oldest first, and nothing else", () => {
    const out = withPersonAsks(sample, "topic:a", "Do the panel.", NOW);
    expect(out.startsWith("Do the panel.")).toBe(true);
    expect(out.indexOf("wall bridge")).toBeGreaterThan(0);
    expect(out.indexOf("remove the X")).toBeGreaterThan(out.indexOf("wall bridge"));
    for (const absent of ["old request", "A sub-agent", "keep the reps", "another chat"]) expect(out).not.toContain(absent);
  });

  test("leaves the mandate alone without a chat parent or without words", () => {
    expect(withPersonAsks(sample, "term-1", "x", NOW)).toBe("x");
    expect(withPersonAsks(sample, "topic:none", "x", NOW)).toBe("x");
  });

  test("takes only what people wrote out of a channel turn", () => {
    const channel = db([
      ["topic:a", "user", `<history>old</history>\n<messaggio da="-">\nrun the job\n</messaggio>`, "channels-turn-1", "2026-12-21T11:00:00.000Z"],
      ["topic:a", "user", `<history>${"h".repeat(3000)}</history>\n<messaggio da="Ann">\nmove the panel\n</messaggio>`, "channels-turn-2", "2026-12-21T11:01:00.000Z"],
    ]);
    const out = withPersonAsks(channel, "topic:a", "x", NOW);
    expect(out).toContain("move the panel");
    expect(out).not.toContain("run the job");
    expect(out).not.toContain("<history>");
  });

  test("keeps the newest messages when the budget is full", () => {
    const big = db([1, 2, 3, 4].map((n) => ["topic:a", "user", `m${n} ${"y".repeat(5000)}`, `00000000-0000-4000-8000-00000000000${n}`, "2026-12-21T11:00:00.000Z"]));
    const out = withPersonAsks(big, "topic:a", "x", NOW);
    expect(out).toContain("m4 ");
    expect(out).not.toContain("m1 ");
    expect(out.length).toBeLessThan(7000);
  });
});
