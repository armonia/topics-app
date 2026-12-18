/**
 * @covers LAND-05
 * The real git probe behind the approve's delivery guard, on a throwaway origin.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitDeliveryProbe } from "./approve-delivery-guard";

const root = mkdtempSync(join(tmpdir(), "approve-delivery-guard-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const origin = join(root, "origin.git");
const repo = join(root, "repo");
git(root, "init", "--bare", "-b", "main", origin);
git(root, "clone", origin, repo);
git(repo, "checkout", "-b", "main");
writeFileSync(join(repo, "a.txt"), "a");
git(repo, "add", "."); git(repo, "commit", "-m", "base");
git(repo, "push", "origin", "main");
const onMain = git(repo, "rev-parse", "HEAD");
git(repo, "checkout", "-b", "topics/pushed");
writeFileSync(join(repo, "b.txt"), "b");
git(repo, "add", "."); git(repo, "commit", "-m", "work");
git(repo, "push", "origin", "topics/pushed");
const onBranch = git(repo, "rev-parse", "HEAD");
git(repo, "checkout", "-b", "topics/elsewhere", "main");
writeFileSync(join(repo, "c.txt"), "c");
git(repo, "add", "."); git(repo, "commit", "-m", "elsewhere");
const elsewhere = git(repo, "rev-parse", "HEAD");
git(repo, "checkout", "main");

const probe = createGitDeliveryProbe(() => repo);

describe("createGitDeliveryProbe", () => {
  test("ramo pubblicato, commit nel ramo e non in main", async () => {
    expect(await probe("p", "topics/pushed", onBranch)).toEqual({ branchOnOrigin: true, commitInBranch: true, commitInMain: false });
  });
  test("ramo che origin non ha: false, non sconosciuto", async () => {
    const f = await probe("p", "topics/fugitive-cricket", onBranch);
    expect(f.branchOnOrigin).toBe(false);
    expect(f.commitInMain).toBe(false);
  });
  test("commit che vive su un altro ramo: né nel ramo né in main", async () => {
    expect(await probe("p", "topics/pushed", elsewhere)).toEqual({ branchOnOrigin: true, commitInBranch: false, commitInMain: false });
  });
  test("commit già su main", async () => {
    expect((await probe("p", "topics/fugitive-cricket", onMain)).commitInMain).toBe(true);
  });
  test("nessun checkout: tutto sconosciuto", async () => {
    expect(await createGitDeliveryProbe(() => null)("p", "topics/pushed", onBranch))
      .toEqual({ branchOnOrigin: null, commitInBranch: null, commitInMain: null });
  });
});
