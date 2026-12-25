/**
 * @covers LAND-05
 * The real git probe behind the approve's delivery guard, on a throwaway origin.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitDeliveryProbe, createGitPriorWorkProbe, deliveryMissingReason, type BranchPull, type PullsOfBranch } from "./approve-delivery-guard";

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
// Card 09047c0e: its code on `topics/burly-stable`, PR #4203 closed unmerged, the branch then deleted
// from origin and from this checkout. Only the pull request's head ref still holds the commit.
git(repo, "checkout", "-b", "topics/burly-stable", "main");
writeFileSync(join(repo, "burly.txt"), "the real work");
git(repo, "add", "."); git(repo, "commit", "-m", "burly work");
const burly = git(repo, "rev-parse", "HEAD");
git(repo, "push", "origin", `${burly}:refs/pull/4203/head`);
// Card b570d9b4: the delivered commit is on main, a second piece of the same branch is not.
git(repo, "checkout", "-b", "topics/two-pieces", "main");
writeFileSync(join(repo, "second.txt"), "second piece");
git(repo, "add", "."); git(repo, "commit", "-m", "second piece");
const second = git(repo, "rev-parse", "HEAD");
git(repo, "push", "origin", "topics/two-pieces");
// An earlier branch still on origin, never landed.
git(repo, "checkout", "-b", "topics/kept", "main");
writeFileSync(join(repo, "kept.txt"), "kept");
git(repo, "add", "."); git(repo, "commit", "-m", "kept work");
git(repo, "push", "origin", "topics/kept");
// An earlier branch whose work main already has through a squash land.
git(repo, "checkout", "-b", "topics/squashed", "main");
writeFileSync(join(repo, "squashed.txt"), "squashed");
git(repo, "add", "."); git(repo, "commit", "-m", "squashed work");
git(repo, "push", "origin", "topics/squashed");
git(repo, "checkout", "main");
git(repo, "branch", "-D", "topics/burly-stable");
writeFileSync(join(repo, "squashed.txt"), "squashed");
git(repo, "add", "."); git(repo, "commit", "-m", "squash of topics/squashed");
git(repo, "push", "origin", "main");
git(repo, "remote", "set-url", "origin", "https://github.com/armonia/sandbox.git");
git(repo, "config", "url." + origin + ".insteadOf", "https://github.com/armonia/sandbox.git");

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
  test("b570d9b4: consegnato su main, un secondo commit del ramo no: l'approvazione è rifiutata", async () => {
    const card = { projectId: "p", deliveryBranch: "topics/two-pieces", deliveryCommit: onMain };
    expect((await probe("p", "topics/two-pieces", onMain)).outsideMain).toBe(second);
    expect(await deliveryMissingReason(card, probe)).toContain(second.slice(0, 12));
  });
  test("nessun checkout: tutto sconosciuto", async () => {
    expect(await createGitDeliveryProbe(() => null)("p", "topics/pushed", onBranch))
      .toEqual({ branchOnOrigin: null, commitInBranch: null, commitInMain: null });
  });
});

describe("createGitPriorWorkProbe", () => {
  const pullsByBranch: Record<string, BranchPull[]> = {
    "topics/burly-stable": [{ number: 4203, state: "closed", merged: false, headSha: burly }],
  };
  const asked: string[] = [];
  const pulls: PullsOfBranch = async (_cwd, slug, branch) => { asked.push(`${slug} ${branch}`); return pullsByBranch[branch] ?? []; };
  const priorWork = createGitPriorWorkProbe(() => repo, undefined, pulls);

  test("09047c0e: consegna vuota su fugitive-cricket, lavoro nella PR #4203 chiusa del ramo burly-stable", async () => {
    const found = await priorWork("p", { deliveryBranch: "topics/fugitive-cricket", earlierBranches: ["topics/burly-stable"], priorCommit: null });
    expect(found?.where).toBe("la PR #4203 del ramo `topics/burly-stable` (chiusa senza merge, 1 commit non su main)");
    expect(asked).toContain("armonia/sandbox topics/burly-stable");
  });
  test("ramo precedente ancora su origin con commit sopra main", async () => {
    const found = await priorWork("p", { deliveryBranch: "topics/x", earlierBranches: ["topics/kept"], priorCommit: null });
    expect(found?.where).toBe("il ramo precedente `topics/kept` (1 commit sopra main)");
  });
  test("prior_commit consegnato prima e non su main", async () => {
    const found = await priorWork("p", { deliveryBranch: "topics/x", earlierBranches: [], priorCommit: burly });
    expect(found?.where).toBe(`il commit ${burly.slice(0, 12)} consegnato in precedenza`);
  });
  test("ramo precedente già su main per squash: non è lavoro orfano", async () => {
    expect(await priorWork("p", { deliveryBranch: "topics/x", earlierBranches: ["topics/squashed"], priorCommit: null })).toBeNull();
  });
  test("una PR MERGIATA del ramo precedente lo porta su main", async () => {
    const tip = git(repo, "rev-parse", "refs/remotes/origin/topics/kept");
    const merged = createGitPriorWorkProbe(() => repo, undefined, async (_c, _s, b) => b === "topics/kept" ? [{ number: 7, state: "closed", merged: true, headSha: tip }] : []);
    expect(await merged("p", { deliveryBranch: "topics/x", earlierBranches: ["topics/kept"], priorCommit: tip })).toBeNull();
  });
  test("card di sola risposta: nessun ramo precedente, nessuna PR, nessun prior_commit", async () => {
    expect(await priorWork("p", { deliveryBranch: "topics/quiet-answer", earlierBranches: [], priorCommit: null })).toBeNull();
  });
  test("GitHub muto e nessun checkout: sconosciuto, non blocca", async () => {
    const mute = createGitPriorWorkProbe(() => repo, undefined, async () => null);
    expect(await mute("p", { deliveryBranch: "topics/fugitive-cricket", earlierBranches: ["topics/burly-stable"], priorCommit: null })).toBeNull();
    expect(await createGitPriorWorkProbe(() => null, undefined, pulls)("p", { deliveryBranch: "a", earlierBranches: ["topics/kept"], priorCommit: null })).toBeNull();
  });
});
