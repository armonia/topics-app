/**
 * The jcode turn-end hook, run as jcode runs it: final text in the environment, exit code ignored.
 * @covers HOOKS-02
 */
import { describe, expect, test } from "bun:test";

function hook(env: Record<string, string>) {
  const p = Bun.spawnSync(["bun", "scripts/close-claim-guard-hook.ts"], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdin: "ignore",
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

describe("close-claim-guard-hook", () => {
  test("warns on «puoi chiuderla» with a named wait (last assistant text)", () => {
    const r = hook({
      JCODE_HOOK_LAST_ASSISTANT_TEXT: "Fix pronto. 88b4acf6 non atterrata, 66b985fb in attesa dell'ok a vista.\nPuoi chiuderla.",
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("non atterrat");
    expect(r.err).toContain("non atterrat");
  });
  test("reads the JSON payload when the text variable is absent", () => {
    const r = hook({ JCODE_HOOK_PAYLOAD: JSON.stringify({ last_assistant_text: "Not yet tested. You can close it." }) });
    expect(r.out).toContain("WARNING");
  });
  test("stays silent on a clean report and on an explicit «non chiuderla»", () => {
    expect(hook({ JCODE_HOOK_LAST_ASSISTANT_TEXT: "Fatto, test exit 0. Puoi chiuderla." }).out).toBe("");
    expect(hook({ JCODE_HOOK_LAST_ASSISTANT_TEXT: "88b4acf6 in attesa. Non chiuderla: aspetta l'ok." }).out).toBe("");
    expect(hook({}).out).toBe("");
  });
});
