import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BundleResult } from "../../services/node-client";

type Git = (args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * The bundle of the delivered branch, against a commit the checkout ALREADY has: the base is the
 * merge-base between the branch tip and the checkout's HEAD, not origin's HEAD at launch
 * (a checkout behind origin would not have it, and the plumbing would refuse).
 * Temporary bare repo with the checkout's objects borrowed: the checkout is left untouched.
 */
export async function deliveryBundle(input: {
  repo: string | null | undefined;
  originUrl: string;
  branch: string;
  git: Git;
}): Promise<{ base: string; result: BundleResult }> {
  const { repo, originUrl, branch, git } = input;
  if (!repo) throw new Error("questo progetto non ha un checkout su questa macchina");
  const dir = await mkdtemp(join(tmpdir(), "topics-cloud-bundle-"));
  try {
    const must = async (args: string[], cwd: string, what: string) => {
      const r = await git(args, cwd);
      if (r.code !== 0) throw new Error(`${what}: ${r.stderr.trim() || `exit ${r.code}`}`);
      return r.stdout.trim();
    };
    const objects = await must(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo, "checkout illeggibile");
    const localHead = await must(["rev-parse", "HEAD"], repo, "HEAD del checkout");
    // In the throwaway repo only: no automatic maintenance and none of the user's hooks. It borrows
    // the whole checkout, and a `reference-transaction` hook run per ref costs thousands of processes.
    const scratch = ["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null"];
    const inScratch = (args: string[], what: string) => must([...scratch, ...args], dir, what);
    await must([...scratch, "init", "--bare", "-q", dir], tmpdir(), "repo temporaneo");
    await writeFile(join(dir, "objects/info/alternates"), join(objects, "objects") + "\n");
    // `--no-tags`: with the objects already borrowed, git would follow every tag of the repo.
    await inScratch(["fetch", "-q", "--no-tags", originUrl, `+refs/heads/${branch}:refs/heads/${branch}`], `fetch del ramo ${branch}`);
    const base = await inScratch(["merge-base", `refs/heads/${branch}`, localHead], "il ramo non ha storia in comune col checkout");
    const tip = await inScratch(["rev-parse", `refs/heads/${branch}`], "punta del ramo");
    if (tip === base) return { base, result: { empty: true } };
    const file = join(dir, "out.bundle");
    await inScratch(["bundle", "create", file, `refs/heads/${branch}`, `^${base}`], "bundle");
    return { base, result: { empty: false, bytes: new Uint8Array(await readFile(file)) } };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
