/**
 * @covers FSEVENTSD-01
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFseventsdSeatBrake, fseventsdAlarmActive, reduceSeatsForAlarm } from "./fseventsd-alarm";

function logWith(lines: object[]): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "fsev-"));
  const path = join(dir, "log.jsonl");
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return { path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("fseventsd alarm", () => {
  test("off without a path, on a missing file, on a healthy last row", () => {
    expect(fseventsdAlarmActive(undefined)).toBe(false);
    expect(fseventsdAlarmActive("/nonexistent/x.jsonl")).toBe(false);
    const l = logWith([{ ts: 1000, allarme: "x" }, { ts: 1300 }]);
    expect(fseventsdAlarmActive(l.path, 1300_000)).toBe(false);
    l.done();
  });
  test("fresh alarm row is active, a stale one is not", () => {
    const l = logWith([{ ts: 1000, allarme: "memoria 1200 MB" }]);
    expect(fseventsdAlarmActive(l.path, 1100_000)).toBe(true);
    expect(fseventsdAlarmActive(l.path, 1000_000 + 16 * 60_000)).toBe(false);
    l.done();
  });
  test("seats halve, floor 1; notice once per episode and re-arms", () => {
    expect(reduceSeatsForAlarm(7, true)).toBe(3);
    expect(reduceSeatsForAlarm(1, true)).toBe(1);
    expect(reduceSeatsForAlarm(7, false)).toBe(7);
    const bad = logWith([{ ts: 1000, allarme: "x" }]);
    const ok = logWith([{ ts: 1000 }]);
    let path = bad.path;
    const notes: string[] = [];
    const brake = createFseventsdSeatBrake({ path: () => path, notify: (t) => notes.push(t), now: () => 1000_000 });
    expect(brake(6)).toBe(3);
    expect(brake(6)).toBe(3);
    expect(notes.length).toBe(1);
    path = ok.path;
    expect(brake(6)).toBe(6);
    path = bad.path;
    brake(6);
    expect(notes.length).toBe(2);
    bad.done(); ok.done();
  });
});
