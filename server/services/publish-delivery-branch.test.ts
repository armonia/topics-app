/** The board publishes the card's branch under its own name.  @covers KANBAN-141 @covers KANBAN-142 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { publishDeliveryBranch, publishedByOrigin } from "./publish-delivery-branch";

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
    expect((await publishDeliveryBranch(repo, "topics/card-a", "github", undefined, undefined, async () => ({ ok: true, url: "" }))).refusal).toBeNull();
    expect(sh(origin, "rev-parse", "topics/card-a")).toBe(sh(repo, "rev-parse", "topics/card-a"));
  });

  test("a branch with nothing beyond main is not pushed", async () => {
    sh(repo, "checkout", "main");
    sh(repo, "branch", "topics/empty");
    expect((await publishDeliveryBranch(repo, "topics/empty")).refusal).toBeNull();
    expect(sh(origin, "branch", "--list", "topics/empty")).toBe("");
  });

  test("a push origin refuses comes back as a reason", async () => {
    sh(repo, "checkout", "-b", "topics/card-b", "main");
    writeFileSync(join(repo, "c"), "3"); sh(repo, "add", "."); sh(repo, "commit", "-m", "more");
    sh(origin, "config", "receive.hideRefs", "refs/heads/topics/card-b");
    const { refusal: reason } = await publishDeliveryBranch(repo, "topics/card-b");
    expect(reason).toContain("could not publish");
    expect(reason).toContain("topics/card-b");
    sh(origin, "config", "--unset", "receive.hideRefs");
  });

  test("no origin remote: nothing to refuse", async () => {
    const solo = join(dir, "solo");
    sh(dir, "init", "-b", "main", solo);
    expect((await publishDeliveryBranch(solo, "main")).refusal).toBeNull();
  });

  test("the pull request of the pushed branch is returned for the card", async () => {
    sh(repo, "checkout", "-b", "topics/card-c", "main");
    writeFileSync(join(repo, "d"), "4"); sh(repo, "add", "."); sh(repo, "commit", "-m", "pr");
    const out = await publishDeliveryBranch(repo, "topics/card-c", "github", undefined, undefined, async () => ({ ok: true, url: "https://example.test/pull/7" }));
    expect(out).toEqual({ refusal: null, prUrl: "https://example.test/pull/7" });
  });

  test("a pull request that cannot be opened refuses the review", async () => {
    sh(repo, "checkout", "-b", "topics/card-d", "main");
    writeFileSync(join(repo, "e"), "5"); sh(repo, "add", "."); sh(repo, "commit", "-m", "pr2");
    const out = await publishDeliveryBranch(repo, "topics/card-d", "github", undefined, undefined, async () => ({ ok: false, error: "gh: not logged in" }));
    expect(out.refusal).toContain("pull request could not be opened");
  });

  test("publish-script: the commit must be on the local main, and the branch is never pushed", async () => {
    sh(repo, "checkout", "-b", "topics/card-e", "main");
    writeFileSync(join(repo, "f"), "6"); sh(repo, "add", "."); sh(repo, "commit", "-m", "off main");
    const out = await publishDeliveryBranch(repo, "topics/card-e", "publish-script");
    expect(out.refusal).toContain("not on the local main");
    expect(sh(origin, "branch", "--list", "topics/card-e")).toBe("");
    sh(repo, "checkout", "main"); sh(repo, "merge", "--ff-only", "topics/card-e");
    expect((await publishDeliveryBranch(repo, "topics/card-e", "publish-script")).refusal).toBeNull();
  });

  test("none: nothing is checked", async () => {
    sh(repo, "checkout", "-b", "topics/card-f", "main");
    writeFileSync(join(repo, "g"), "7"); sh(repo, "add", "."); sh(repo, "commit", "-m", "free");
    expect((await publishDeliveryBranch(repo, "topics/card-f", "none")).refusal).toBeNull();
    expect(sh(origin, "branch", "--list", "topics/card-f")).toBe("");
  });

  test("a branch that exists neither locally nor on origin refuses the review", async () => {
    const out = await publishDeliveryBranch(repo, "topics/ghost");
    expect(out.refusal).toContain("neither in this checkout nor on origin");
  });

  test("a recorded delivery commit that origin does not have refuses, one it has passes", async () => {
    sh(repo, "checkout", "-b", "topics/card-g", "main");
    writeFileSync(join(repo, "h"), "8"); sh(repo, "add", "."); sh(repo, "commit", "-m", "first");
    const first = sh(repo, "rev-parse", "HEAD");
    const ok = async () => ({ ok: true as const, url: "" });
    expect((await publishDeliveryBranch(repo, "topics/card-g", "github", undefined, undefined, ok, first)).refusal).toBeNull();
    // A commit made after the push, never published: the card recorded it, origin lacks it.
    writeFileSync(join(repo, "i"), "9"); sh(repo, "add", "."); sh(repo, "commit", "-m", "late");
    const late = sh(repo, "rev-parse", "HEAD");
    const noPush = async () => ({ ok: true as const });
    const out = await publishDeliveryBranch(repo, "topics/card-g", "github", undefined, noPush, ok, late);
    expect(out.refusal).toContain("is not on origin");
  });
});

describe("publishedByOrigin", () => {
  test("a node mirror is published by its origin, never by the node", () => {
    expect(publishedByOrigin({ claudeTaskId: "node-run:e2855f66" })).toBe(true);
  });
  test("a board card of this server is published here", () => {
    expect(publishedByOrigin({ claudeTaskId: undefined })).toBe(false);
    expect(publishedByOrigin({ claudeTaskId: "other:1" })).toBe(false);
  });
});
