/** @covers RGATE-08 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { installLiveCheckoutHook } from "./live-checkout-hook";

const root = mkdtempSync(join(tmpdir(), "live-hook-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// The isolation pins core.hooksPath through GIT_CONFIG_*, which would beat the very setting under test.
const hookEnv = () => Object.fromEntries(Object.entries(gitEnv()).filter(([k]) => !k.startsWith("GIT_CONFIG_COUNT") && !/^GIT_CONFIG_(KEY|VALUE)_/.test(k)));
const run = (dir: string, args: string[]) => spawnSync("git", ["-C", dir, ...args], { env: hookEnv(), encoding: "utf8" });
const git = (dir: string, args: string[]) => {
  const r = run(dir, args);
  return r.status === 0 ? r.stdout.trim() : null;
};
const head = (dir: string) => run(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();

function makeRepo(name: string): string {
  const repo = join(root, name);
  mkdirSync(repo);
  run(repo, ["init", "-q", "-b", "main"]);
  run(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "a"]);
  run(repo, ["branch", "card"]);
  return repo;
}

describe("live checkout hook", () => {
  test("the main checkout cannot leave main, whoever asks", () => {
    const repo = makeRepo("live");
    expect(installLiveCheckoutHook(repo, git)).toBe("installed");
    for (const args of [["checkout", "card"], ["checkout", "-b", "x"], ["checkout", "--detach"], ["switch", "card"], ["switch", "-c", "y"]]) {
      expect(run(repo, args).status).not.toBe(0);
      expect(head(repo)).toBe("main");
    }
    expect(run(repo, ["checkout", "main"]).status).toBe(0);
    expect(run(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "b"]).status).toBe(0);
  });

  test("a linked worktree stays free, and a second install changes nothing", () => {
    const repo = makeRepo("live2");
    installLiveCheckoutHook(repo, git);
    expect(installLiveCheckoutHook(repo, git)).toBe("unchanged");
    const wt = join(root, "wt");
    expect(run(repo, ["worktree", "add", "-q", wt, "card"]).status).toBe(0);
    expect(run(wt, ["checkout", "-b", "free"]).status).toBe(0);
    expect(head(wt)).toBe("free");
    expect(installLiveCheckoutHook(wt, git)).toBe("skipped");
  });

  test("without the hook the same checkout moves (the test is not vacuous)", () => {
    const repo = makeRepo("bare");
    expect(run(repo, ["checkout", "card"]).status).toBe(0);
  });

  test("hooks of a previous hooksPath survive", () => {
    const repo = makeRepo("chain");
    const old = join(root, "old-hooks");
    mkdirSync(old);
    writeFileSync(join(old, "post-checkout"), "#!/bin/sh\nexit 0\n");
    run(repo, ["config", "core.hooksPath", old]);
    installLiveCheckoutHook(repo, git);
    expect(existsSync(join(repo, ".git", "topics-hooks", "post-checkout"))).toBe(true);
    expect(run(repo, ["checkout", "card"]).status).not.toBe(0);
  });
});
