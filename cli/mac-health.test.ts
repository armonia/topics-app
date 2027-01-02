/**
 * @covers CLITRANS-01, CLI-02
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { runMacHealth } from "./mac-health";
import macHealthSource from "./assets/mac-health.py.txt" with { type: "text" };

describe("topics mac-health", () => {
  test("--help exits 0 with usage", () => {
    const r = runMacHealth(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("usage: topics mac-health");
  });
  test("unknown argument exits 2", () => {
    expect(runMacHealth(["--bogus"]).code).toBe(2);
  });
  test("--report without a file exits 2", () => {
    expect(runMacHealth(["--report"]).code).toBe(2);
  });
  test("a program in Application Support keeps its own name", () => {
    const support = "/Users/u/Library/Application Support";
    const probe = [
      "import json, sys",
      "scope = {'__name__': 'probe'}",
      "exec(sys.stdin.read(), scope)",
      // `ps` of this table answers the rows once, then no `comm` line for the pid.
      `rows = "1 0 u 0.0 0:01 0:02 100 ${support}/jarvis-channels/jarvis-channels run\\n2 0 u 0.0 0:01 0:02 100 ${support}/Steam/steamapps/steamclean"`,
      "scope['run'] = lambda args, timeout=30: rows if 'command=' in args[-1] else ''",
      "got = scope['ps_rows']()",
      "print(json.dumps([[scope['_PsjStandIn'].name_for(r)[0], r['exe']] for r in got]))",
    ].join("\n");
    const r = spawnSync("python3", ["-c", probe], { input: macHealthSource, encoding: "utf8", env: { ...process.env, MAC_HEALTH_HOME: "/nonexistent" } });
    expect(JSON.parse(r.stdout || JSON.stringify(r.stderr))).toEqual([
      ["jarvis-channels", `${support}/jarvis-channels/jarvis-channels`],
      ["steamclean", `${support}/Steam/steamapps/steamclean`],
    ]);
  });
  test("the embedded script names no person and no fixed home", () => {
    expect(macHealthSource).not.toContain("Attilio");
    expect(macHealthSource).not.toMatch(/\/Users\/(?!Shared)\w+\//);
    expect(macHealthSource).toContain("MAC_HEALTH_HOME");
  });
});
