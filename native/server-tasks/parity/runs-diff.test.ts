/**
 * The diff of a card on real git repositories: Bun against Rust on the same
 * repository. Own commits and other branches are the worktree card's code, given
 * to Rust as Bun computes them.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOwnCommits, otherLocalBranches } from "../../../server/services/own-commits";
import { deliveryCommitRange, landedMergeRange, resolveTaskDiffRange, revsOfRange } from "../../../server/services/task-diff-range";
import { gitDiffFilePatch, serveDiffBlob } from "../../../server/services/task-diff-file";
import { defaultRunGit } from "../../../server/services/own-commits";
import { previewTypeOf } from "../../../shared/preview-kind";
import { startRust } from "./harness";

let rust: ReturnType<typeof startRust>;
const dirs: string[] = [];
beforeAll(() => {
  rust = startRust();
});
afterAll(() => {
  rust?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { env: ENV });
  return p.stdout.toString().trim();
}
function commit(dir: string, file: string, body: string | Uint8Array, msg: string): string {
  writeFileSync(join(dir, file), body);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", msg);
  return git(dir, "rev-parse", "HEAD");
}
function repo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "runs-diff-")));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@t.t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) git(dir, "config", k!, v!);
  commit(dir, "base.txt", "base\n", "base");
  return dir;
}
const card = (dir: string, name: string, from = "main") => git(dir, "checkout", "-q", "-b", name, from);
const main = (dir: string) => git(dir, "checkout", "-q", "main");
const land = (dir: string, branch: string, task: string) => git(dir, "merge", "-q", "--no-ff", "-m", `merge task ${task}: x`, branch);

async function answersFor(dirsAsked: string[]) {
  const own: Record<string, unknown> = {};
  const others: Record<string, unknown> = {};
  for (const dir of dirsAsked) {
    const branches = [...git(dir, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n"), "main", "missing"];
    for (const b of branches) {
      for (const mainRef of ["main", "missing"]) {
        own[`${dir}|${b}|${mainRef}`] = await listOwnCommits(dir, b, { mainRef });
        others[`${dir}|${b}|${mainRef}`] = await otherLocalBranches(dir, b, { mainRef });
      }
    }
  }
  return { own, others };
}

async function same(fn: string, args: Record<string, unknown>, bun: unknown, answers: Record<string, unknown>) {
  const r = await rust.ask({ fn: `runs.diff.${fn}`, args, answers });
  expect(r.ok, `${fn} ${JSON.stringify(args)} ${r.err?.message ?? ""}`).toEqual(JSON.parse(JSON.stringify(bun ?? null)));
}

/** Every anchor of a card, and its pieces one by one. */
async function compare(dir: string, task: string, branch: string | null, commitSha: string | null, expected?: string) {
  const answers = await answersFor([dir]);
  const delivery = { branch, commit: commitSha };
  const anchors = [
    { taskId: task, repoPath: dir, delivery },
    { taskId: task, worktree: { cwd: dir, branch }, repoPath: dir, delivery },
    { taskId: task, worktree: { cwd: dir, branch: null }, delivery },
    { taskId: task, worktree: { cwd: dir, branch }, mainRef: "missing" },
    { taskId: task, repoPath: dir },
  ];
  for (const a of anchors) await same("resolve", a, await resolveTaskDiffRange(a), answers);
  await same("landedMerge", { repo: dir, taskId: task }, await landedMergeRange(dir, task), answers);
  await same("delivery", { repo: dir, delivery }, await deliveryCommitRange(dir, delivery), answers);
  const got = await deliveryCommitRange(dir, delivery);
  if (expected) expect(got?.source ?? (await resolveTaskDiffRange(anchors[1]!))?.source).toBe(expected);
  for (const a of [anchors[0]!, anchors[1]!]) {
    const r = await resolveTaskDiffRange(a);
    if (r) await same("revs", { cwd: r.cwd, range: r.range, live: r.live }, await revsOfRange(defaultRunGit, r.cwd, r.range, r.live), answers);
  }
}

test("the three anchors of a card", async () => {
  let d = repo();
  card(d, "topics/other");
  commit(d, "other.ts", "no\n", "other work");
  card(d, "topics/card", "topics/other");
  const mine = commit(d, "mine.ts", "mine\n", "card work");
  writeFileSync(join(d, "base.txt"), "base\nlive\n");
  await compare(d, "t1", "topics/card", mine, "delivery-commit");
  git(d, "checkout", "-q", "--", "base.txt");

  // Landed by merge, then the branch pruned.
  d = repo();
  card(d, "topics/card");
  const tip = commit(d, "mine.ts", "mine\n", "card work");
  main(d);
  land(d, "topics/card", "t2");
  await compare(d, "t2", "topics/card", tip, "landed-merge");
  git(d, "checkout", "-q", "topics/card");
  await compare(d, "t2", "topics/card", tip);
  writeFileSync(join(d, "untracked.txt"), "x\n");
  await compare(d, "t2", "topics/card", tip);
  rmSync(join(d, "untracked.txt"));
  main(d);
  git(d, "branch", "-q", "-D", "topics/card");
  await compare(d, "t2", null, tip);
  await compare(d, "another", null, tip);

  // Cherry-picked land, delivery closed by a realign merge.
  d = repo();
  card(d, "topics/card");
  commit(d, "mine.ts", "mine\n", "card work");
  main(d);
  commit(d, "gain.ts", "g\n", "main moves");
  git(d, "checkout", "-q", "topics/card");
  git(d, "merge", "-q", "--no-edit", "main");
  const realigned = git(d, "rev-parse", "HEAD");
  await compare(d, "t3", "topics/card", realigned, "delivery-commit");
  commit(d, "after.ts", "a\n", "after realign");
  await compare(d, "t3", "topics/card", git(d, "rev-parse", "HEAD"), "delivery-commit");

  // Delivery inside another card's merge, and held on main by fast-forward.
  d = repo();
  card(d, "topics/a");
  const a = commit(d, "a.ts", "a\n", "a");
  card(d, "topics/b", "topics/a");
  commit(d, "b.ts", "b\n", "b");
  main(d);
  land(d, "topics/b", "b");
  await compare(d, "a", "topics/a", a);
  card(d, "topics/ff");
  const ff = commit(d, "ff.ts", "f\n", "ff");
  main(d);
  git(d, "merge", "-q", "--ff-only", "topics/ff");
  await compare(d, "ff", "topics/ff", ff);
  await compare(d, "ff", "topics/ff", "0".repeat(40));
  await compare(d, "ff", "topics/ff", " ");

  // The root commit is measured from the empty tree; a detached HEAD is not measurable.
  d = repo();
  git(d, "branch", "-q", "-f", "empty-main", "HEAD");
  await same("resolve", { taskId: "t", worktree: { cwd: d, branch: "main" }, mainRef: "missing" }, await resolveTaskDiffRange({ taskId: "t", worktree: { cwd: d, branch: "main" }, mainRef: "missing" }), await answersFor([d]));
  git(d, "checkout", "-q", "--detach");
  await compare(d, "t", null, null);
  const answers = await answersFor([d]);
  for (const [range, live] of [["HEAD", true], ["nope", true], ["main..HEAD", false], ["main...HEAD", false], ["..HEAD", false], ["main..nope", false], ["main", false]] as const) {
    await same("revs", { cwd: d, range, live }, await revsOfRange(defaultRunGit, d, range, live), answers);
  }
}, 120_000);

test("one file of a diff: patch and bytes", async () => {
  const d = repo();
  commit(d, "città.md", "uno\ndue\n", "doc");
  commit(d, "pic.png", new Uint8Array([137, 80, 78, 71, 1, 2, 3]), "pic");
  const base = git(d, "rev-parse", "HEAD");
  card(d, "topics/card");
  git(d, "mv", "città.md", "nuovo.md");
  writeFileSync(join(d, "nuovo.md"), "uno\ndue\ntre\n");
  commit(d, "added.svg", "<svg/>\n", "rename and add");
  const head = git(d, "rev-parse", "HEAD");
  writeFileSync(join(d, "base.txt"), "base\nlive\n");
  writeFileSync(join(d, "new.md"), "untracked\n");
  symlinkSync("/etc/hostname", join(d, "out.md"));
  const paths = ["base.txt", "nuovo.md", "città.md", "pic.png", "added.svg", "new.md", "out.md", "missing.png", "../x.md", "/etc/x.md", "a\0b", "", "*.md", "sub/../x.md", "x.bin"];
  const mime = Object.fromEntries(paths.map((p) => [p, previewTypeOf(p)?.mime ?? null]));
  for (const [range, live] of [[base, true], [`${base}..${head}`, false]] as const) {
    for (const path of paths) {
      for (const options of [{}, { includeUntracked: true, fullContext: true }, { origPath: "città.md" }, { origPath: "../no" }]) {
        await same("patch", { cwd: d, range, path, options }, await gitDiffFilePatch(d, range, path, options), {});
      }
      for (const blob of ["worktree", base, head, "f".repeat(40)]) {
        const target = { cwd: d, range, live };
        const res = await serveDiffBlob(target, path, blob);
        const bytes = await res.text();
        const expected = res.status === 200
          ? { status: 200, headers: Object.fromEntries(res.headers), bytes }
          : { status: res.status, body: JSON.parse(bytes) };
        const r = await rust.ask({ fn: "runs.diff.blob", args: { target, path, blob }, answers: { mime } });
        const got = r.ok as { headers?: Record<string, string> };
        if (got.headers) got.headers = Object.fromEntries(Object.entries(got.headers).map(([k, v]) => [k.toLowerCase(), v]));
        expect(got as unknown, `blob ${path} ${blob}`).toEqual(expected);
      }
    }
  }
  const none = await serveDiffBlob(null, "pic.png", head);
  await same("blob", { target: null, path: "pic.png", blob: head }, { status: none.status, body: await none.json() }, { mime });
}, 120_000);
