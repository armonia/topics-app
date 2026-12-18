/**
 * @covers USAGE-28
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeReadingOf, latestReadings } from "./quota-readings";

describe("latestReadings", () => {
  test("keeps the newest sample per account and window, in any file order", () => {
    const rows = latestReadings([
      { t: 300, s: { "claude|a@x|7d": 40 } },
      { t: 100, s: { "claude|a@x|7d": 10, "claude|a@x|5h": 5 } },
      { t: 200, s: { "codex|a@x|7d": 7, "claude|a@x|API": 0 } },
    ]);
    const claude = rows.find((r) => r.provider === "claude")!;
    expect(claude.week).toEqual({ pct: 40, t: 300 });
    // No reset recorded: the window's first reading plus five hours, fixed for the window.
    expect(claude.fiveH).toEqual({ pct: 5, t: 100, resetsAtMs: 100_000 + 5 * 3_600_000 });
    expect(rows.find((r) => r.provider === "codex")!.week?.pct).toBe(7);
    expect(rows).toHaveLength(2);
  });
});

describe("claudeReadingOf", () => {
  const NOW = 1_800_000_000_000;
  const historyWith = (lines: object[]) => {
    const dir = mkdtempSync(join(tmpdir(), "readings-"));
    const file = join(dir, "history.jsonl");
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return { file, done: () => rmSync(dir, { recursive: true, force: true }) };
  };

  test("finds the account by its email label, ahead of a stale reading under the switcher name", () => {
    const h = historyWith([
      { t: NOW / 1000 - 40 * 86_400, s: { "claude|auto-4|7d": 2 } },
      { t: NOW / 1000 - 60, s: { "claude|dev3@example.com|7d": 100 } },
    ]);
    try {
      expect(claudeReadingOf({ label: "dev3@example.com", name: "auto-4" }, NOW, h.file)?.sevenDay).toBe(100);
    } finally { h.done(); }
  });

  test("a reading from two days ago does not count", () => {
    const h = historyWith([{ t: NOW / 1000 - 2 * 86_400, s: { "claude|dev3@example.com|7d": 100 } }]);
    try {
      expect(claudeReadingOf({ label: "dev3@example.com", name: "auto-4" }, NOW, h.file)).toBeNull();
    } finally { h.done(); }
  });
});
