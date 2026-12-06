/**
 * Every node an agent's command starts carries the browser preload.
 *
 * 06/12: a native agent ran `zsh esegui.sh`, the script started node, node
 * started 8 chrome-headless-shell on the Mac. The preload that moves the
 * browser to the PC or the node came only from the Claude Code hook rewriting
 * the command; the native bash has no such hook, so node ran without it.
 *
 * @covers MP-NATENV-01
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { agentBaseEnv, pwPreloadPath } from "./agent-env";

describe("browser preload in the agent's environment", () => {
  const home = mkdtempSync(join(tmpdir(), "preload-home-"));
  const preload = pwPreloadPath({ HOME: home });
  const dir = join(home, ".claude/setup/shared/pw-offload");
  mkdirSync(dir, { recursive: true });
  writeFileSync(preload, "");

  test("the shell of a native agent sees NODE_OPTIONS with preload.cjs", () => {
    const env = agentBaseEnv({ HOME: home, PATH: process.env.PATH });
    const out = spawnSync("/bin/sh", ["-c", "env | grep NODE_OPTIONS"], { env, encoding: "utf8" }).stdout;
    expect(out).toContain("preload.cjs");
  });

  test("the server's own NODE_OPTIONS stays out", () => {
    const env = agentBaseEnv({ HOME: home, NODE_OPTIONS: "--inspect" });
    expect(env.NODE_OPTIONS).toBe(`--require=${preload}`);
  });

  test("no preload file on this machine, no NODE_OPTIONS", () => {
    expect(agentBaseEnv({ HOME: join(home, "nope") }).NODE_OPTIONS).toBeUndefined();
  });

  test("PW_OFFLOAD=off leaves node alone", () => {
    expect(agentBaseEnv({ HOME: home, PW_OFFLOAD: "off" }).NODE_OPTIONS).toBeUndefined();
  });
});
