/**
 * The performance voices of the daily check, on real files: the log tail is read from the end,
 * only the wanted lines survive, an old line stays out, and the `(other)` bucket opens no card.
 *
 * @covers CHECK-04
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ciAbstentions, lagFindings, overloadFindings, readLogTail, readPerfInput } from "./topics-check-perf";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const root = mkdtempSync(join(tmpdir(), "topics-check-perf-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const lagLine = (ms: number, under: string, at: number) =>
  `${iso(at)} [LAG] loop stopped ${ms}ms load1=2.0 cpu=+${ms}ms\n${iso(at)} [LAG-PROFILE] x | under: ${under} 90%`;

describe("the log tail", () => {
  test("a log bigger than one chunk gives back only the recent wanted lines", async () => {
    const filler = Array.from({ length: 60_000 }, (_, i) => `${iso(NOW - 3 * 86_400_000 + i)} [info] ${"x".repeat(80)}`).join("\n");
    const recentFiller = Array.from({ length: 60_000 }, (_, i) => `${iso(NOW - 3_600_000 + i)} [info] ${"y".repeat(80)}`).join("\n");
    const path = join(root, "server.log");
    writeFileSync(path, [lagLine(5000, "loadTopics", NOW - 2 * 86_400_000), filler, lagLine(2000, "loadTopics", NOW - 600_000), recentFiller].join("\n"));
    const tail = await readLogTail(path, NOW);
    expect(tail).toContain("loop stopped 2000ms");
    expect(tail).not.toContain("loop stopped 5000ms");
    expect(tail).not.toContain("[info]");
  });

  test("readPerfInput reads the files the settings name, and a missing file is empty", async () => {
    const path = join(root, "named.log");
    writeFileSync(path, Array.from({ length: 6 }, (_, i) => lagLine(2000, "loadTopics", NOW - 1000 - i * 60_000)).join("\n"));
    mkdirSync(join(root, "logs"), { recursive: true });
    writeFileSync(join(root, "logs", "memory-footprint.jsonl"), `${JSON.stringify({ at: iso(NOW - 1000), totalMB: 3000 })}\n`);
    const input = await readPerfInput(root, [path, join(root, "nope.log")], NOW);
    expect(input.serverLog).toContain("loop stopped 2000ms");
    expect(lagFindings(input.serverLog, NOW).map((f) => f.key)).toEqual(["lag:loadTopics"]);
    expect(input.memoryLog).toContain("3000");
  });
});

describe("what is a cause", () => {
  test("the (other) and (no profile) buckets open nothing", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `${iso(NOW - (i + 1) * 60_000)} [LAG] loop stopped 2000ms load1=2.0 cpu=+2000ms`).join("\n");
    expect(lagFindings(lines, NOW)).toEqual([]);
  });
});

describe("the CI speed voice", () => {
  const gh = (title: string) => async (url: string) => {
    if (url.includes("/actions/runs")) return JSON.stringify({ workflow_runs: [{ head_sha: "abcdef0123456789" }] });
    if (url.includes("/check-runs?")) return JSON.stringify({ check_runs: [{ id: 7, output: { annotations_count: 1 } }] });
    return JSON.stringify([{ annotation_level: "warning", title }]);
  };
  test("an abstained speed check is a finding; a normal warning and no repo are not", async () => {
    expect((await ciAbstentions("o/r", gh("Click-to-ink non misurato"))).map((f) => f.key)).toEqual(["ci:speed-abstained"]);
    expect(await ciAbstentions("o/r", gh("Altro avviso"))).toEqual([]);
    expect(await ciAbstentions("", gh("Click-to-ink non misurato"))).toEqual([]);
  });
});

describe("the overloaded machine", () => {
  const heavy = (n: number) => Array.from({ length: n }, (_, i) => `${iso(NOW - (i + 1) * 60_000)} [LAG] loop stopped 2000ms load1=300.0 cpu=+2000ms`).join("\n");
  test("20 stalls at load1=300 open one stable card, 19 open nothing", () => {
    const a = overloadFindings(heavy(20), NOW);
    expect(a.map((f) => f.key)).toEqual(["load:overload"]);
    expect(a[0]!.title).toBe("Il Mac è sovraccarico");
    expect(overloadFindings(heavy(20), NOW + 1000)[0]!.key).toBe(a[0]!.key);
    expect(overloadFindings(heavy(19), NOW)).toEqual([]);
    expect(lagFindings(heavy(20), NOW)).toEqual([]);
  });
});

describe("many stalls, no heavy profile", () => {
  // Each profile stays under the per-profile total: before the count voice nothing fired.
  const spread = (n: number) => Array.from({ length: n }, (_, i) => lagLine(1500, i % 2 ? "system-health.ts" : "dbWork", NOW - 1000 - i * 60_000)).join("\n");

  test("ten stalls in a day are one finding of their own", () => {
    expect(lagFindings(spread(10), NOW).map((f) => f.key)).toEqual(["lag:stalls"]);
  });

  test("nine are not", () => {
    expect(lagFindings(spread(9), NOW)).toEqual([]);
  });
});
