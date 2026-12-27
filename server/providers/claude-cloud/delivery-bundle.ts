import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BundleResult } from "../../services/node-client";
import { PROOF_DIR } from "../../services/cloud-visual-proof";

type Git = (args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface ProofPicture { name: string; bytes: Uint8Array }

const MAX_PICTURES = 12;
const MAX_PICTURE_BYTES = 8 * 1024 * 1024;

/**
 * The pictures the session committed under `PROOF_DIR` in `base..tip`, read from
 * the history: the next commit removes them, so the tip alone has none. The
 * newest version of each path wins. Regular files only, never a symlink.
 */
async function proofPictures(git: Git, dir: string, scratch: string[], range: string): Promise<ProofPicture[]> {
  const log = await git([...scratch, "-c", "core.quotePath=false", "log", "--no-renames", "--diff-filter=AM", "--name-only", "--format=commit %H", range, "--", PROOF_DIR], dir);
  if (log.code !== 0) return [];
  const newest = new Map<string, string>();
  let sha = "";
  for (const line of log.stdout.split("\n")) {
    if (line.startsWith("commit ")) sha = line.slice(7).trim();
    else if (/\.(png|jpe?g|webp|gif)$/i.test(line) && !newest.has(line)) newest.set(line, sha);
  }
  const out: ProofPicture[] = [];
  const tree = join(dir, "proof-tree");
  await mkdir(tree, { recursive: true });
  for (const [path, commit] of [...newest].sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, MAX_PICTURES)) {
    const entry = await git([...scratch, "ls-tree", "-l", commit, "--", path], dir);
    const [mode, , , size] = entry.stdout.split(/\s+/);
    if (entry.code !== 0 || !mode?.startsWith("100") || !(Number(size) > 0 && Number(size) <= MAX_PICTURE_BYTES)) continue;
    // Checked out to a file: the runner returns text, which would corrupt the bytes.
    const co = await git([...scratch, "--git-dir", dir, "--work-tree", tree, "checkout", commit, "--", path], dir);
    if (co.code !== 0) continue;
    out.push({ name: path.slice(PROOF_DIR.length + 1).replaceAll("/", "-"), bytes: new Uint8Array(await readFile(join(tree, path))) });
  }
  return out;
}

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
}): Promise<{ base: string; result: BundleResult; pictures: ProofPicture[] }> {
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
    if (tip === base) return { base, result: { empty: true }, pictures: [] };
    // A picture that cannot be read is a picture that did not arrive: the delivery itself goes on.
    const pictures = await proofPictures(git, dir, scratch, `${base}..${tip}`).catch(() => []);
    const file = join(dir, "out.bundle");
    await inScratch(["bundle", "create", file, `refs/heads/${branch}`, `^${base}`], "bundle");
    return { base, result: { empty: false, bytes: new Uint8Array(await readFile(file)) }, pictures };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
