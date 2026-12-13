/**
 * The jcode close-claim hook, run as jcode runs it: one process per event, env only, exit code ignored.
 * @covers HOOKS-07
 * The warning reaches the model through `post_tool_feedback` stdout on the step after the bad report.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function hook(env: Record<string, string>) {
  const p = Bun.spawnSync(["bun", "scripts/close-claim-guard-hook.ts"], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdin: "ignore",
  });
  return { code: p.exitCode, out: p.stdout.toString() };
}

const BAD = "Fix pronto. 88b4acf6 non atterrata, 66b985fb in attesa dell'ok a vista.\nPuoi chiuderla.";

describe("close-claim-guard-hook", () => {
  const dir = mkdtempSync(join(tmpdir(), "close-claim-"));
  const base = (event: string, session: string) => ({
    CLOSE_CLAIM_STATE_DIR: dir,
    JCODE_HOOK_EVENT: event,
    JCODE_HOOK_SESSION_ID: session,
  });

  test("a bad report at turn end is fed back to the model on its next tool call, once", () => {
    const end = hook({ ...base("turn_end", "s1"), JCODE_HOOK_LAST_ASSISTANT_TEXT: BAD });
    expect(end.code).toBe(0);
    const feedback = hook(base("post_tool_feedback", "s1"));
    expect(feedback.out).toContain("[close-claim]");
    expect(feedback.out).toContain("non atterrat");
    expect(hook(base("post_tool_feedback", "s1")).out).toBe("");
    rmSync(dir, { recursive: true, force: true });
  });
  test("reads the JSON payload when the text variable is absent, and the person is notified", () => {
    const log = join(dir, "n.log");
    hook({
      ...base("turn_end", "s2"),
      JCODE_HOOK_PAYLOAD: JSON.stringify({ last_assistant_text: "Not yet tested. You can close it." }),
      CLOSE_CLAIM_LOG: log,
    });
    expect(hook(base("post_tool_feedback", "s2")).out).toContain("[close-claim]");
    expect(Bun.file(log).size).toBeGreaterThan(0);
  });
  test("clean reports and «non chiuderla» leave nothing to feed back; sessions are isolated", () => {
    hook({ ...base("turn_end", "s3"), JCODE_HOOK_LAST_ASSISTANT_TEXT: "Fatto, test exit 0. Puoi chiuderla." });
    hook({ ...base("turn_end", "s4"), JCODE_HOOK_LAST_ASSISTANT_TEXT: "88b4acf6 in attesa. Non chiuderla: aspetta l'ok." });
    hook({ ...base("turn_end", "s5"), JCODE_HOOK_LAST_ASSISTANT_TEXT: BAD });
    expect(hook(base("post_tool_feedback", "s3")).out).toBe("");
    expect(hook(base("post_tool_feedback", "s4")).out).toBe("");
    expect(hook(base("post_tool_feedback", "s6")).out).toBe("");
    expect(hook(base("post_tool_feedback", "s5")).out).toContain("[close-claim]");
  });
  test("a technical question at the end is sent back, a spend question passes", () => {
    hook({ ...base("turn_end", "s7"), JCODE_HOOK_LAST_ASSISTANT_TEXT: "Ho trovato due strade.\nVuoi che lo faccia io?" });
    hook({ ...base("turn_end", "s8"), JCODE_HOOK_LAST_ASSISTANT_TEXT: "Il piano costa 20 euro al mese.\nLo attivo?" });
    hook({ ...base("turn_end", "s9"), JCODE_HOOK_LAST_ASSISTANT_TEXT: "Fatto, test exit 0." });
    expect(hook(base("post_tool_feedback", "s7")).out).toContain("[decide-yourself]");
    expect(hook(base("post_tool_feedback", "s8")).out).toBe("");
    expect(hook(base("post_tool_feedback", "s9")).out).toBe("");
  });
});
