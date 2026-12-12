/**
 * @covers HARNESSUSE-01
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCuts, buildReport, hookGroupId, listTranscripts, recordDecision, unappliedCuts } from "../../scripts/harness-usage";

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
      expect(by["guard.sh"].verdict).toBe("stopped");
      expect(by["other.sh"].verdict).toBe("noise");
      expect(by["bun -e broken..."].verdict).toBe("noise");
      expect(by["never.sh"].verdict).toBe("never_fired");
      expect(by["old.sh"]).toBeUndefined();
      expect(by["guard.sh"].examples[0].detail).toContain("Refused");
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
      recordDecision(decisions, "never.sh", "cut");
      expect(applyCuts([settings], decisions)).toEqual(["/h/never.sh"]);
      const after = readFileSync(settings, "utf8");
      expect(after).not.toContain("never.sh");
      expect(after).toContain(GUARD);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a transcript untouched since the window start is skipped by mtime, and a cut with no hook is reported as not applied", () => {
    const { dir, settings } = fixture();
    try {
      expect(listTranscripts(dir, NOW - 30 * 86_400_000)).toHaveLength(1);
      const old = new Date("2026-01-01T00:00:00Z");
      utimesSync(join(dir, "p", "s.jsonl"), old, old);
      expect(listTranscripts(dir, NOW - 30 * 86_400_000)).toEqual([]);
      const decisions = join(dir, "decisions.json");
      recordDecision(decisions, "never.sh", "cut");
      recordDecision(decisions, "Never say X to the user", "cut");
      const removed = applyCuts([settings], decisions);
      expect(unappliedCuts(removed, decisions)).toEqual(["Never say X to the user"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a Stop hook counts as stopping only when it blocks the stop; notification-only output is noise", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-usage-stop-"));
    try {
      mkdirSync(join(dir, "p"));
      const ts = "2026-12-01T10:00:00Z";
      const summary = (command: string, extra: object) => ({
        type: "system",
        subtype: "stop_hook_summary",
        timestamp: ts,
        hookInfos: [{ command }],
        hookErrors: [],
        hookAdditionalContext: [],
        preventedContinuation: false,
        hasOutput: false,
        ...extra,
      });
      const lines = [
        summary('"/c/a/guard.sh" Stop', { preventedContinuation: true, hasOutput: true, hookAdditionalContext: ["tests not run"] }),
        summary('"/c/a/notify.sh" Stop', { hasOutput: true, hookAdditionalContext: ["sent a notification"] }),
        summary('"/d/b/guard.sh" Stop', {}),
        summary('"/c/a/quiet.sh" Stop', {}),
        summary("http://host:1/api/stop", { hasOutput: true, hookErrors: ["HTTP undefined"] }),
        summary("command hook 3", { hasOutput: true }),
      ];
      writeFileSync(join(dir, "p", "s.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
      const r = buildReport({ projectsDir: dir, now: NOW });
      const by = Object.fromEntries(r.hooks.map((h) => [h.id, h]));
      expect(by["guard.sh"].fired).toBe(2);
      expect(by["guard.sh"].stopped).toBe(1);
      expect(by["guard.sh"].verdict).toBe("stopped");
      expect(by["notify.sh"].verdict).toBe("noise");
      expect(by["notify.sh"].stopped).toBe(0);
      expect(by["quiet.sh"].verdict).toBe("noise");
      expect(by["http://<host>/api/stop"].verdict).toBe("noise");
      expect(r.hooks.map((h) => h.id).some((id) => /command hook|callback/.test(id))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hookGroupId folds paths and drops placeholders", () => {
    expect(hookGroupId('"/c/x/post-hook.sh" Stop')).toBe("post-hook.sh");
    expect(hookGroupId("callback")).toBeNull();
    expect(hookGroupId("Stop")).toBeNull();
  });

  test("hookGroupId extracts the real script, hashes prompt hooks, folds compound commands", () => {
    expect(hookGroupId('[ -x "$HOME/.x/notify.sh" ] && "$HOME/.x/notify.sh" Stop')).toBe("notify.sh");
    expect(hookGroupId("bun /a/b/guard.ts --fast")).toBe("guard.ts");
    expect(hookGroupId("python3 /a/check.py")).toBe("check.py");
    expect(hookGroupId("bash -c '/a/run.sh x'")).toBe("run.sh");
    expect(hookGroupId('curl -s -X POST http://localhost:3333/api/x -d "{}"')).toBe("http://<host>/api/x");
    const prompt = hookGroupId("Decidi se la risposta è completa");
    expect(prompt).toMatch(/^prompt-[0-9a-f]{8}$/);
    expect(hookGroupId("Decidi se la risposta è completa")).toBe(prompt);
    expect(hookGroupId("Assicurati che i test passino")).not.toBe(prompt);
  });

  test("a prompt hash id that no settings file declares is dropped", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-usage-prompt-"));
    try {
      mkdirSync(join(dir, "p"));
      const line = { type: "system", subtype: "stop_hook_summary", timestamp: "2026-12-01T10:00:00Z", hookInfos: [{ command: "Decide whether the answer is complete" }], hookErrors: [], hasOutput: true, preventedContinuation: false };
      writeFileSync(join(dir, "p", "s.jsonl"), JSON.stringify(line));
      expect(buildReport({ projectsDir: dir, now: NOW }).hooks.some((h) => h.id.startsWith("prompt-"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an instruction file gets a verdict with proof per line", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-usage-instr-"));
    try {
      mkdirSync(join(dir, "p"));
      const file = join(dir, "CLAUDE.md");
      const body = "- never run `pkill -f` blindly\n- be kind\n- Name: Bot, timezone from `date`\n";
      writeFileSync(file, body);
      const ts = "2026-12-01T10:00:00Z";
      const lines = [
        { type: "attachment", timestamp: ts, attachment: { type: "instructions", files: [{ path: file, content: body }] } },
        { type: "user", timestamp: ts, message: { content: [{ type: "tool_result", tool_use_id: "a", content: "PreToolUse:Bash hook error: [/h/g.sh]: Refused: pkill -f is banned, update the date" }] } },
      ];
      writeFileSync(join(dir, "p", "s.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
      const [instr] = buildReport({ projectsDir: dir, now: NOW }).instructions;
      const [quoted, kind, identity] = instr.rules;
      expect(quoted.verdict).toBe("stopped");
      expect(quoted.examples[0]).toContain("pkill -f");
      expect(kind.verdict).toBe("unmeasurable");
      expect(kind.examples).toHaveLength(1);
      // a short quoted word like `date` must not match unrelated block text
      expect(identity.verdict).toBe("unmeasurable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("blocks in the transcript formats of Stop hooks (hook_blocking_error, Stop hook feedback) count as stopped", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-usage-blocking-"));
    try {
      mkdirSync(join(dir, "p"));
      const ts = "2026-12-01T10:00:00Z";
      const lines = [
        { type: "attachment", timestamp: ts, attachment: { type: "hook_blocking_error", hookEvent: "Stop", hookName: "Stop", blockingError: { blockingError: "tests not run", command: "/h/gate.sh" } } },
        { type: "user", timestamp: ts, message: { role: "user", content: "Stop hook feedback:\n[/h/review.sh]: open question left" } },
        { type: "user", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "Stop hook feedback:\n[/h/review.sh]: still open" }] } },
        { type: "attachment", timestamp: ts, attachment: { type: "hook_success", hookEvent: "Stop", command: "/h/notify.sh", exitCode: 0, stdout: "sent" } },
      ];
      writeFileSync(join(dir, "p", "s.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
      const by = Object.fromEntries(buildReport({ projectsDir: dir, now: NOW }).hooks.map((h) => [h.id, h]));
      expect(by["gate.sh"].verdict).toBe("stopped");
      expect(by["gate.sh"].examples[0].detail).toContain("tests not run");
      expect(by["review.sh"].stopped).toBe(2);
      expect(by["review.sh"].verdict).toBe("stopped");
      expect(by["notify.sh"].verdict).toBe("noise");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("instruction rows come from the transcript when the file is gone, and a retried block is no proof", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-usage-instr2-"));
    try {
      mkdirSync(join(dir, "p"));
      const ts = "2026-12-01T10:00:00Z";
      const missing = join(dir, "gone", "CLAUDE.md");
      const lines = [
        { type: "attachment", timestamp: ts, attachment: { type: "instructions", files: [{ path: missing, content: "- never run `pkill -f` blindly\n- never use `rm -rf` here\n" }] } },
        use("a", "Bash", { command: "pkill -f x" }, ts),
        blocked("a", GUARD, ts),
        use("b", "Bash", { command: "pkill -f x" }, ts),
        use("c", "Bash", { command: "rm -rf y" }, ts),
        { type: "user", timestamp: ts, message: { content: [{ type: "tool_result", tool_use_id: "c", content: `PreToolUse:Bash hook error: [${GUARD}]: Refused: rm -rf is banned` }] } },
        use("d", "Bash", { command: "ls y" }, ts),
      ];
      writeFileSync(join(dir, "p", "s.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
      const [instr] = buildReport({ projectsDir: dir, now: NOW }).instructions;
      expect(instr.rules).toHaveLength(2);
      // the block on pkill was retried unchanged: not proof; the rm block was followed by another action: proof
      expect(instr.rules[0].verdict).toBe("unmeasurable");
      expect(instr.rules[1].verdict).toBe("stopped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
