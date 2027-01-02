/**
 * @covers HOOKS-02
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_OFFLOAD_GUARD_CONFIG, decideOffload, parseOffloadGuardConfig, type OffloadGuardConfig } from "./offload-guard";
import { shellExecText } from "./shell-exec-text";

const config: OffloadGuardConfig = { ...DEFAULT_OFFLOAD_GUARD_CONFIG, offloadCommand: "offload", localOnlyRepos: ["mac-only"] };
const ctx = { loadPerCore: 0.5 };
const run = (command: string, extra: Partial<Parameters<typeof decideOffload>[0]> = {}, c = config, x: Parameters<typeof decideOffload>[2] = ctx) =>
  decideOffload({ command, ...extra }, c, x);

describe("shellExecText", () => {
  test("drops quoted strings, comments and quoted heredoc bodies", () => {
    expect(shellExecText(`echo "run pytest later" # vitest`)).not.toMatch(/pytest|vitest/);
    expect(shellExecText("cat <<'EOF'\nnpm test\nEOF\n")).not.toContain("npm test");
  });
  test("keeps what the shell runs", () => {
    expect(shellExecText(`timeout 5 bash -c "npm test"`)).toContain("npm test");
    expect(shellExecText(`echo "$(vitest run)"`)).toContain("vitest run");
    expect(shellExecText("bash <<EOF\npytest\nEOF\n")).toContain("pytest");
  });
});

describe("decideOffload", () => {
  test("is off without a routing command", () => {
    expect(run("npm test", {}, DEFAULT_OFFLOAD_GUARD_CONFIG).action).toBe("pass");
  });
  test("blocks a suite at any load and names the routed form", () => {
    const v = run("cd app && npm run test");
    expect(v.action).toBe("block");
    expect(v.action === "block" && v.reason).toContain("offload -- <command>");
  });
  test("lets through quoted mentions, agent launchers and routed commands", () => {
    expect(run(`echo "npm test"`).action).toBe("pass");
    expect(run(`codex exec "run npm test"`).action).toBe("pass");
    expect(run("offload -- npm test").action).toBe("pass");
  });
  test("looks inside launched scripts", () => {
    const v = run("bash gate.sh", { cwd: "/w" }, config, { ...ctx, readScript: (p) => (p === "gate.sh" ? "set -e\nvitest run\n" : undefined) });
    expect(v.action).toBe("block");
  });
  test("long computations count only when they say so", () => {
    expect(run("python3 x.py").action).toBe("pass");
    expect(run("python3 x.py", { timeoutMs: 600000 }).action).toBe("block");
    expect(run("bun x.ts", { toolName: "run_command" }).action).toBe("block");
  });
  test("OFFLOAD=local needs a category and a reason", () => {
    expect(run(`OFFLOAD=local OFFLOAD_WHY="service: local postgres" npm test`).action).toBe("pass");
    expect(run(`OFFLOAD=local OFFLOAD_WHY="because" npm test`).action).toBe("block");
    expect(run(`OFFLOAD=local OFFLOAD_WHY="output: a build here" npm test`).action).toBe("block");
  });
  test("local-only repos keep suites but not builds", () => {
    expect(run("npm test", { cwd: "/w/mac-only" }).action).toBe("pass");
    expect(run("npm run build", { cwd: "/w/mac-only" }).action).toBe("block");
  });
  test("type-check passes with a hint, and stops above the load ceiling", () => {
    const v = run("npx tsc --noEmit");
    expect(v.action === "pass" && v.hint).toContain("nice -n 10");
    expect(run("npx tsc --noEmit", {}, config, { loadPerCore: 4 }).action).toBe("block");
    expect(run("tsgo --lsp").action).toBe("pass");
  });
  test("a whole round of gates is held like a type-check", () => {
    for (const command of ["bun run gates:deliver", "bun run gates:fast", "bun gates:ci"]) {
      const v = run(command);
      expect(v.action === "pass" && v.hint).toContain("nice -n 10");
      expect(run(command, {}, config, { loadPerCore: 4 }).action).toBe("block");
    }
    expect(run("bun run check:gates-orfani", {}, config, { loadPerCore: 4 })).toEqual({ action: "pass" });
  });
  test("a loaded machine stops even a permitted local suite", () => {
    expect(run("npm test", { cwd: "/w/mac-only" }, config, { loadPerCore: 4 }).action).toBe("block");
  });
});

describe("parseOffloadGuardConfig", () => {
  test("ignores ill-typed fields", () => {
    const c = parseOffloadGuardConfig({ offloadCommand: " offload ", strainPerCore: "x", localOnlyRepos: [1] });
    expect(c.offloadCommand).toBe("offload");
    expect(c.strainPerCore).toBe(3);
    expect(c.localOnlyRepos).toEqual([]);
  });
});
