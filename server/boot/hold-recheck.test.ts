/**
 * The 90 s recheck pass lifts a Codex wall the usage hub says is over: the
 * wiring of releaseCodexHoldIfUsageFreed into the pass boot's timer runs.
 *
 * @covers RESUME-04
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearProviderHold, providerHold, setProviderHold } from "../lib/provider-hold";
import { recheckProviderHolds } from "./hold-recheck";

const HOUR = 3_600_000;
const saved = { history: process.env.TOPICS_USAGE_HISTORY_DIR, codexHome: process.env.CODEX_HOME };
let dir = "";

function restore(name: "TOPICS_USAGE_HISTORY_DIR" | "CODEX_HOME", value: string | undefined): void {
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
}
function codexWeek(pct: number, atMs: number): void {
  const t = Math.floor(atMs / 1000);
  writeFileSync(join(dir, "history.jsonl"), JSON.stringify({ t, s: { "codex|acct|7d": pct }, r: { "codex|acct|7d": t + 5 * 24 * 3600 } }) + "\n");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hold-recheck-"));
  // No Codex login file here: the login watch has nothing to compare and stays out of it.
  process.env.CODEX_HOME = dir;
  process.env.TOPICS_USAGE_HISTORY_DIR = dir;
  clearProviderHold(); clearProviderHold("codex");
});
afterEach(() => {
  clearProviderHold(); clearProviderHold("codex");
  restore("TOPICS_USAGE_HISTORY_DIR", saved.history);
  restore("CODEX_HOME", saved.codexHome);
  rmSync(dir, { recursive: true, force: true });
});

describe("provider hold recheck pass", () => {
  test("a Codex week read at 7% after the wall lifts the Codex hold, and the pass says so", async () => {
    const setAt = Date.now() - 4 * 24 * HOUR;
    setProviderHold({ untilMs: Date.now() + 24 * HOUR, window: "usage_limit", reason: "Codex plan usage limit reached", provider: "codex" }, setAt);
    codexWeek(7, Date.now() - 60_000);
    const lines: string[] = [];
    await recheckProviderHolds(l => lines.push(l));
    expect(providerHold(Date.now(), "codex")).toBeNull();
    expect(lines.join("\n")).toContain("Codex usage read since the wall is under 100%");
  });

  test("a Codex week still at 100% keeps the hold", async () => {
    const setAt = Date.now() - 4 * 24 * HOUR;
    setProviderHold({ untilMs: Date.now() + 24 * HOUR, window: "usage_limit", reason: "Codex plan usage limit reached", provider: "codex" }, setAt);
    codexWeek(100, Date.now() - 60_000);
    const lines: string[] = [];
    await recheckProviderHolds(l => lines.push(l));
    expect(providerHold(Date.now(), "codex")).not.toBeNull();
    expect(lines).toEqual([]);
  });
});
