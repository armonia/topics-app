/**
 * @covers HARNESSUSE-01
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCuts, buildReport, recordDecision } from "../../scripts/harness-usage";

const NOW = Date.parse("2026-12-09T00:00:00Z");
const GUARD = "/h/guard.sh";
const BROKEN = "bun -e broken";

function use(id: string, name: string, input: object, ts: string) {
  return { type: "assistant", timestamp: ts, message: { content: [{ type: "tool_use", id, name, input }] } };
}
function blocked(id: string, command: string, ts: string) {
  return {
    type: "user",
    timestamp: ts,
    message: { content: [{ type: "tool_result", tool_use_id: id, content: `PreToolUse:Bash hook error: [${command}]: Refused: no` }] },
  };
}

function fixture(): { dir: string; settings: string } {
  const dir = mkdtempSync(join(tmpdir(), "harness-usage-"));
  mkdirSync(join(dir, "p"));
  const ts = "2026-12-01T10:00:00Z";
  const lines = [
    // real block: the agent changes the command afterwards
    use("a", "Bash", { command: "pkill x -f" }, ts),
    blocked("a", GUARD, ts),
    use("b", "Bash", { command: "pkill -f x" }, ts),
    // empty block: the agent retries the identical call
    use("c", "Bash", { command: "ls" }, ts),
    blocked("c", "/h/other.sh", ts),
    use("d", "Bash", { command: "ls" }, ts),
    // a hook that could not even run
    { type: "attachment", timestamp: ts, attachment: { type: "hook_non_blocking_error", command: BROKEN, hookEvent: "PreToolUse", exitCode: 127, stderr: "bun: not found" } },
    // outside the window
    { ...blocked("z", "/h/old.sh", "2026-01-01T00:00:00Z") },
  ];
  writeFileSync(join(dir, "p", "s.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const settings = join(dir, "settings.json");
  const hook = (command: string) => ({ hooks: [{ type: "command", command }] });
  writeFileSync(
    settings,
    JSON.stringify({ hooks: { PreToolUse: [hook(GUARD), hook("/h/other.sh"), hook(BROKEN), hook("/h/never.sh")] } }),
  );
  return { dir, settings };
}

describe("harness usage report", () => {
  test("classifies a real block, a block that changed nothing, a failed hook and a silent hook", () => {
    const { dir, settings } = fixture();
    try {
      const r = buildReport({ projectsDir: dir, settingsFiles: [settings], now: NOW });
      const by = Object.fromEntries(r.hooks.map((h) => [h.id, h]));
      expect(by[GUARD].verdict).toBe("stopped");
      expect(by["/h/other.sh"].verdict).toBe("noise");
      expect(by[BROKEN].verdict).toBe("noise");
      expect(by["/h/never.sh"].verdict).toBe("never_fired");
      expect(by["/h/old.sh"]).toBeUndefined();
      expect(by[GUARD].examples[0].detail).toContain("Refused");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a cut is applied only after a recorded decision", () => {
    const { dir, settings } = fixture();
    try {
      const decisions = join(dir, "decisions.json");
      expect(applyCuts([settings], decisions)).toEqual([]);
      expect(readFileSync(settings, "utf8")).toContain("never.sh");
      recordDecision(decisions, "/h/never.sh", "cut");
      expect(applyCuts([settings], decisions)).toEqual(["/h/never.sh"]);
      const after = readFileSync(settings, "utf8");
      expect(after).not.toContain("never.sh");
      expect(after).toContain(GUARD);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
