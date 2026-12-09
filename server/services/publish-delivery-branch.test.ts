/** The board publishes the card's branch under its own name.  @covers KANBAN-141 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { publishDeliveryBranch } from "./publish-delivery-branch";

const sh = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};

describe("publishDeliveryBranch against a real origin", () => {
  let dir: string; let origin: string; let repo: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "publish-"));
    origin = join(dir, "origin.git"); repo = join(dir, "repo");
    sh(dir, "init", "--bare", "-b", "main", origin);
    sh(dir, "clone", origin, repo);
    writeFileSync(join(repo, "a"), "1");
    sh(repo, "add", "."); sh(repo, "commit", "-m", "base"); sh(repo, "push", "origin", "HEAD:main");
    sh(repo, "fetch", "origin");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("a local-only branch with commits is pushed under its own name", async () => {
    sh(repo, "checkout", "-b", "topics/card-a");
    writeFileSync(join(repo, "b"), "2"); sh(repo, "add", "."); sh(repo, "commit", "-m", "work");
    expect(sh(origin, "branch", "--list", "topics/card-a")).toBe("");
    expect(await publishDeliveryBranch(repo, "topics/card-a")).toBeNull();
    expect(sh(origin, "rev-parse", "topics/card-a")).toBe(sh(repo, "rev-parse", "topics/card-a"));
  });

  test("a branch with nothing beyond main is not pushed", async () => {
    sh(repo, "checkout", "main");
    sh(repo, "branch", "topics/empty");
    expect(await publishDeliveryBranch(repo, "topics/empty")).toBeNull();
    expect(sh(origin, "branch", "--list", "topics/empty")).toBe("");
  });

  test("a push origin refuses comes back as a reason", async () => {
    sh(repo, "checkout", "-b", "topics/card-b", "main");
    writeFileSync(join(repo, "c"), "3"); sh(repo, "add", "."); sh(repo, "commit", "-m", "more");
    writeFileSync(join(origin, "hooks", "pre-receive"), "#!/bin/sh\necho nope >&2\nexit 1\n", { mode: 0o755 });
    const reason = await publishDeliveryBranch(repo, "topics/card-b");
    expect(reason).toContain("could not publish");
    expect(reason).toContain("topics/card-b");
  });

  test("no origin remote: nothing to refuse", async () => {
    const solo = join(dir, "solo");
    sh(dir, "init", "-b", "main", solo);
    expect(await publishDeliveryBranch(solo, "main")).toBeNull();
  });
});
