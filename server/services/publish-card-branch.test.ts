/** The origin publishes a node's delivery, the node never does.  @covers KANBAN-77 @covers KANBAN-141 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { createNodeBranchPlanter } from "./node-branch-plant";
import { createPublishCardBranch } from "./publish-card-branch";
import { publishDeliveryBranch } from "./publish-delivery-branch";

const sh = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
const onOrigin = (origin: string, branch: string) => sh(origin, "branch", "--list", branch);

describe("publishing a card's branch: node mirror vs origin", () => {
  let dir: string; let origin: string; let mac: string; let node: string; let base: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "publish-card-"));
    origin = join(dir, "origin.git"); mac = join(dir, "mac"); node = join(dir, "node");
    sh(dir, "init", "--bare", "-b", "main", origin);
    sh(dir, "clone", origin, mac);
    writeFileSync(join(mac, "a"), "1");
    sh(mac, "add", "."); sh(mac, "commit", "-m", "base"); sh(mac, "push", "origin", "HEAD:main");
    base = sh(mac, "rev-parse", "HEAD");
    sh(dir, "clone", origin, node);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("on the node, a node-run:* card is never pushed even with a branch ready to go", async () => {
    sh(node, "checkout", "-b", "topics/mirror");
    writeFileSync(join(node, "n"), "node work"); sh(node, "add", "."); sh(node, "commit", "-m", "node work");
    const refusal = await createPublishCardBranch({
      resolveRef: async () => ({ repoPath: node, branch: "topics/mirror" }),
      card: () => ({ claudeTaskId: "node-run:e2855f66", deliveryCommit: sh(node, "rev-parse", "HEAD"), deliveryBranch: "topics/mirror" }),
      publishModeOf: () => "github",
      addComment: () => {},
    })("t-mirror");
    expect(refusal).toBeNull();
    expect(onOrigin(origin, "topics/mirror")).toBe("");
  });

  test("on the Mac, the bundle back from the node is planted and the branch lands on origin", async () => {
    sh(node, "checkout", "-b", "topics/card-x", "main");
    writeFileSync(join(node, "x"), "delivered"); sh(node, "add", "."); sh(node, "commit", "-m", "delivery");
    const tip = sh(node, "rev-parse", "HEAD");
    const bundleFile = join(dir, "x.bundle");
    sh(node, "bundle", "create", bundleFile, `${base}..topics/card-x`);
    const planted = await createNodeBranchPlanter({ repoPathOf: () => mac })
      .plantBranch({ projectId: "p", branch: "topics/card-x", baseSha: base, bundle: new Uint8Array(readFileSync(bundleFile)) });
    expect(planted.planted).toBe(true);
    expect(onOrigin(origin, "topics/card-x")).toBe("");
    const refusal = await createPublishCardBranch({
      resolveRef: async () => ({ repoPath: mac, branch: "topics/card-x" }),
      card: () => ({ claudeTaskId: undefined, deliveryCommit: tip, deliveryBranch: "topics/card-x" }),
      publishModeOf: () => "github",
      addComment: () => {},
      publish: (repo, branch, mode, run, push, _openPr, commit) =>
        publishDeliveryBranch(repo, branch, mode, run, push, async () => ({ ok: true, url: "" }), commit),
    })("t-origin");
    expect(refusal).toBeNull();
    expect(sh(origin, "rev-parse", "topics/card-x")).toBe(tip);
  });

  test("a resumption on a rebased branch is not judged on the sent-back round's commit", async () => {
    sh(mac, "checkout", "-b", "topics/old-round", base);
    writeFileSync(join(mac, "r"), "round one"); sh(mac, "add", "."); sh(mac, "commit", "-m", "round one");
    const oldCommit = sh(mac, "rev-parse", "HEAD");
    sh(mac, "push", "origin", "topics/old-round");
    sh(mac, "checkout", "-b", "main-moved", base);
    writeFileSync(join(mac, "m"), "main moved"); sh(mac, "add", "."); sh(mac, "commit", "-m", "main moved");
    sh(mac, "push", "origin", "HEAD:main");
    // Another content on top: the rebase of round one, amended by the new turn.
    sh(mac, "checkout", "-b", "topics/new-round");
    writeFileSync(join(mac, "r"), "round two"); sh(mac, "add", "."); sh(mac, "commit", "-m", "round one, redone");
    sh(mac, "push", "origin", "topics/new-round");
    const refusal = await createPublishCardBranch({
      resolveRef: async () => ({ repoPath: mac, branch: "topics/new-round" }),
      card: () => ({ claudeTaskId: undefined, deliveryCommit: oldCommit, deliveryBranch: "topics/old-round" }),
      publishModeOf: () => "github",
      addComment: () => {},
      publish: (repo, branch, mode, run, push, _openPr, commit) =>
        publishDeliveryBranch(repo, branch, mode, run, push, async () => ({ ok: true, url: "" }), commit),
    })("t-resumed");
    expect(refusal).toBeNull();
  });

  test("on the recorded branch, a delivery commit that origin lacks is still refused", async () => {
    sh(mac, "checkout", "-b", "topics/kept", base);
    writeFileSync(join(mac, "k"), "kept"); sh(mac, "add", "."); sh(mac, "commit", "-m", "kept");
    const refusal = await createPublishCardBranch({
      resolveRef: async () => ({ repoPath: mac, branch: "topics/kept" }),
      card: () => ({ claudeTaskId: undefined, deliveryCommit: "0".repeat(40), deliveryBranch: "topics/kept" }),
      publishModeOf: () => "github",
      addComment: () => {},
      publish: (repo, branch, mode, run, push, _openPr, commit) =>
        publishDeliveryBranch(repo, branch, mode, run, push, async () => ({ ok: true, url: "" }), commit),
    })("t-kept");
    expect(refusal).toContain("is not on origin");
  });
});
