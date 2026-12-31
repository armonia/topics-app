// node --test bench/terminal-bench/driver.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { carry, lastTurn, prepare, total, worktreeOf } from "./driver.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const read = (...p) => fs.readFileSync(path.join(...p), "utf8");

function folder(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tbench-")));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const cwd = path.join(root, "app");
  fs.mkdirSync(path.join(cwd, "sub"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "keep.txt"), "one\n");
  fs.writeFileSync(path.join(cwd, "sub/gone.txt"), "x\n");
  return { cwd, tree: path.join(root, "tree") };
}

function card(prepared, tree) {
  git(prepared.cwd, "worktree", "add", "-q", "-b", "card", tree);
  assert.equal(worktreeOf(prepared.cwd, "card"), tree);
  fs.writeFileSync(path.join(tree, "keep.txt"), "two\n");
  fs.rmSync(path.join(tree, "sub/gone.txt"));
  git(tree, "add", "-A");
  git(tree, "commit", "-qm", "The card's work");
  fs.writeFileSync(path.join(tree, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  fs.symlinkSync("keep.txt", path.join(tree, "link"));
}

function landed(cwd) {
  assert.equal(read(cwd, "keep.txt"), "two\n");
  assert.equal(fs.existsSync(path.join(cwd, "sub/gone.txt")), false);
  assert.equal(fs.statSync(path.join(cwd, "run.sh")).mode & 0o777, 0o755);
  assert.equal(fs.readlinkSync(path.join(cwd, "link")), "keep.txt");
}

test("a folder that was no repository gets the work and no repository", (t) => {
  const { cwd, tree } = folder(t);
  const prepared = prepare(cwd);
  card(prepared, tree);
  // What the agent wrote straight into the folder stays, unless the worktree has its own.
  fs.writeFileSync(path.join(cwd, "direct.txt"), "by path\n");
  assert.deepEqual(carry(prepared, tree).sort(), ["keep.txt", "link", "run.sh", "sub/gone.txt"]);
  landed(cwd);
  assert.equal(read(cwd, "direct.txt"), "by path\n");
  assert.equal(fs.existsSync(path.join(cwd, ".git")), false);
});

test("a clean repository of the task takes the commits", (t) => {
  const { cwd, tree } = folder(t);
  git(cwd, "init", "-q", "-b", "trunk");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "Given");
  const prepared = prepare(cwd);
  card(prepared, tree);
  carry(prepared, tree);
  landed(cwd);
  assert.match(git(cwd, "log", "--format=%s", "trunk"), /The card's work\nGiven$/);
  assert.equal(git(cwd, "status", "--porcelain"), "");
});

test("a dirty repository keeps its history and its index", (t) => {
  const { cwd, tree } = folder(t);
  git(cwd, "init", "-q", "-b", "trunk");
  git(cwd, "add", "keep.txt");
  git(cwd, "commit", "-qm", "Given");
  const [head, before] = [git(cwd, "rev-parse", "HEAD"), git(cwd, "ls-files", "-s")];
  const prepared = prepare(cwd);
  card(prepared, tree);
  carry(prepared, tree);
  landed(cwd);
  assert.equal(git(cwd, "rev-parse", "trunk"), head);
  assert.equal(git(cwd, "ls-files", "-s"), before);
});

test("a card that did not deliver changes nothing", (t) => {
  const { cwd, tree } = folder(t);
  const prepared = prepare(cwd);
  card(prepared, tree);
  assert.deepEqual(carry(prepared, null), []);
  assert.equal(read(cwd, "keep.txt"), "one\n");
  assert.equal(fs.existsSync(path.join(cwd, ".git")), false);
});

test("a repository inside the folder is named: the worktree has it empty", (t) => {
  const { cwd } = folder(t);
  git(path.join(cwd, "sub"), "init", "-q");
  git(path.join(cwd, "sub"), "add", "-A");
  git(path.join(cwd, "sub"), "commit", "-qm", "Inner");
  assert.deepEqual(prepare(cwd).nested, ["sub"]);
});

test("tokens are summed over the sessions, and none is not zero", () => {
  assert.equal(total({ sessions: [] }), null);
  const s = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 };
  assert.deepEqual(total({ sessions: [s, s] }), { input: 2, output: 4, cacheRead: 6, cacheWrite: 8, sessions: 2 });
});

test("the end of a turn comes from its last answer", () => {
  assert.deepEqual(lastTurn({ messages: [] }), { turnEnd: null, turnCause: null });
  assert.deepEqual(lastTurn({ messages: [{ role: "user" }, { role: "assistant", endReason: "error", blocks: [{ kind: "error", text: "401" }] }] }),
    { turnEnd: "error", turnCause: "401" });
});
