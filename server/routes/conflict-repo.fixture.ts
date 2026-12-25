/** Real repositories with a bare origin, and cards in review on them: shared by the conflict step's tests. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { createTaskService } from "../services/tasks";
import type { freshDb } from "./tasks-test-support";

export const root = mkdtempSync(join(tmpdir(), "conflict-step-"));
/** For each test file's `afterAll`: the module is loaded once, the files that use it are several. */
export const dropRepos = () => rmSync(root, { recursive: true, force: true });

export function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
export function commit(dir: string, file: string, text: string, message = file): string {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}
let serial = 0;
export function repo(files: Record<string, string>): string {
  mkdirSync(root, { recursive: true });
  const remote = join(root, `o${++serial}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  const dir = join(root, `w${serial}`);
  git(root, "clone", "-q", remote, dir);
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "checkout", "-q", "-B", "main");
  for (const [f, text] of Object.entries(files)) commit(dir, f, text);
  git(dir, "push", "-q", "origin", "main");
  return dir;
}
/** A branch off main with one change, published; main stays checked out. */
export function branch(dir: string, name: string, file: string, text: string, from = "main"): string {
  git(dir, "checkout", "-q", "-b", name, from);
  const sha = commit(dir, file, text);
  git(dir, "push", "-q", "origin", name);
  git(dir, "checkout", "-q", "main");
  return sha;
}
export function moveMain(dir: string, file: string, text: string, message = file): string {
  const sha = commit(dir, file, text, message);
  git(dir, "push", "-q", "origin", "main");
  return sha;
}

/** A card in review carrying `branchName` at `sha`. */
export function card(db: ReturnType<typeof freshDb>, text: string, branchName: string, sha: string) {
  const svc = createTaskService(db);
  const t = svc.create({ projectId: "pX", text });
  db.prepare("UPDATE tasks SET status='review', delivery_branch=?, delivery_commit=? WHERE id = ?").run(branchName, sha, t.id);
  return t.id;
}
