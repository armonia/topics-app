/**
 * The hook entry point: JSON on stdin, exit 2 + reason on stderr.
 * @covers HOOKS-02
 */
import { describe, expect, test } from "bun:test";

function hook(command: string, env: Record<string, string>) {
  const p = Bun.spawnSync(["bun", "scripts/offload-guard-hook.ts"], {
    stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "bash", tool_input: { command }, cwd: "/tmp" })),
    env: { ...process.env, TOPICS_HOME: "/nonexistent-topics-home", ...env },
  });
  return { code: p.exitCode, err: p.stderr.toString() };
}

describe("offload-guard-hook", () => {
  test("is off with no configuration", () => {
    expect(hook("npm test", {}).code).toBe(0);
  });
  test("refuses a suite once a routing command is set", () => {
    const r = hook("npm test", { OFFLOAD_GUARD_COMMAND: "offload" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("offload -- <command>");
  });
});
