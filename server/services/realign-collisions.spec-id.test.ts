/**
 * A branch takes the "next" requirement id looking only at `openspec/specs`, but main already
 * has it in an active change. The realign refuses it before any push, naming the id.
 *
 * @covers KANBAN-160
 */
import { describe, test, expect, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTaskAutoMerge } from "./task-automerge";
import { slackMs } from "../../tests/helpers/time-slack";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const BRANCH = "topics/ramo-spec";
const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { env: gitEnv(), cwd, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}

function commit(cwd: string, path: string, body: string, message: string): void {
  const abs = join(cwd, path);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, body);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

const SPEC = "openspec/specs/widget/spec.md";
const DELTA = "openspec/changes/other/specs/widget/spec.md";
const req = (id: string) => `### Requirement: ${id} — Titolo\n\nIl requisito.\n`;

function repo(branchTouchesSpec: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "spec-id-collision-"));
  created.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  commit(dir, SPEC, req("X-142"), "radice");
  git(dir, "switch", "-q", "-c", BRANCH);
  if (branchTouchesSpec) commit(dir, SPEC, req("X-142") + "\n" + req("X-143"), "ramo: X-143");
  else commit(dir, "altro.txt", "x\n", "ramo: altro");
  git(dir, "switch", "-q", "main");
  commit(dir, DELTA, `## ADDED Requirements\n\n${req("X-143")}`, "main: X-143 in una change attiva");
  return dir;
}

const land = (repoPath: string) =>
  createTaskAutoMerge({ resolveTaskMerge: () => ({ repoPath, branch: BRANCH, defaultBranch: "main" }) });

describe("id di requisito già preso in una change attiva", () => {
  test("il ramo aggiunge un id già in una change di main: rifiutato col nome dell'id, ramo intatto", async () => {
    const dir = repo(true);
    const before = git(dir, "rev-parse", BRANCH).trim();
    const res = await land(dir).realign("t1");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toContain("X-143");
    expect(git(dir, "rev-parse", BRANCH).trim()).toBe(before);
  }, slackMs(30_000));

  test("il ramo non tocca openspec: il controllo non parte", async () => {
    const res = await land(repo(false)).realign("t1");
    expect(res.ok).toBe(true);
  }, slackMs(30_000));
});
