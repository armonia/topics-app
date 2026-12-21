/**
 * The pre-review round runs check:spec-append, so a requirement appended to a shared spec.md is red there.
 *
 * @covers QG-PRE-REVIEW-SPEC-APPEND-01
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { checksVerdict, ownReviewChecks, runReviewChecks } from "./review-checks";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd: string, ...a: string[]) =>
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", env: gitEnv() });

function repo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "spec-append-review-"));
  dirs.push(cwd);
  const script = resolve(import.meta.dir, "../../scripts/check-spec-append.ts");
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { "check:spec-append": `bun run ${script}` } }));
  mkdirSync(join(cwd, "openspec/specs/kanban"), { recursive: true });
  writeFileSync(join(cwd, "openspec/specs/kanban/spec.md"), "### Requirement: KANBAN-A-01 - a\n\nSHALL a.\n");
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "base");
  git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD");
  return cwd;
}

test("a requirement appended to spec.md turns the pre-review red", async () => {
  const cwd = repo();
  writeFileSync(join(cwd, "openspec/specs/kanban/spec.md"), "### Requirement: KANBAN-A-01 - a\n\nSHALL a.\n\n### Requirement: KANBAN-B-01 - b\n\nSHALL b.\n");
  git(cwd, "commit", "-qam", "append");
  const own = ownReviewChecks(cwd);
  expect(own.map((c) => c.name)).toContain("check:spec-append");
  const runs = await runReviewChecks(own, { cwd });
  expect(checksVerdict(runs)).toBe("fail");
});

test("a checkout without the script gets no spec-append check", () => {
  const cwd = mkdtempSync(join(tmpdir(), "spec-append-none-"));
  dirs.push(cwd);
  writeFileSync(join(cwd, "package.json"), "{}");
  expect(ownReviewChecks(cwd)).toEqual([]);
});
