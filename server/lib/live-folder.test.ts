/**
 * @covers KANBAN-07
 * @covers PERMPOL-10
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import "../../tests/setup/bun-test-preload";
import { FILE_TOOLS, liveCheckoutGuardSettings } from "./live-checkout-branch-guard";
import { writeLiveCheckoutGuard } from "./topics-hook-script";

const sh = (cwd: string, cmd: string) => spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf-8" });

let root: string;
let live: string;
let beside: string;
let within: string;
let hook: string;

/** The dispatched hook of a server running from `live`, run as Claude Code runs it. */
function status(tool: string, input: Record<string, unknown>, cwd: string, command = hook): number | null {
  return spawnSync("sh", ["-c", command], {
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd }),
    encoding: "utf-8",
  }).status;
}
const bash = (command: string, cwd: string) => ({ command, status: status("Bash", { command }, cwd) });
const writing = (tool: string, path: string, cwd: string) =>
  ({ tool, path, status: status(tool, { [tool === "NotebookEdit" ? "notebook_path" : "file_path"]: path }, cwd) });

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "live-folder-")));
  live = join(root, "live");
  beside = join(root, "beside");
  within = join(live, "trees", "card");
  sh(root, "git init -q -b main live && cd live && git config user.email t@t && git config user.name t && git commit -q --allow-empty -m init");
  sh(live, `git worktree add -q -b one ${JSON.stringify(beside)} && git worktree add -q -b two ${JSON.stringify(within)}`);
  mkdirSync(join(live, "server"));
  symlinkSync(live, join(root, "link"));
  symlinkSync(join(live, "server", "new.ts"), join(beside, "pointer.ts"));
  const settings = liveCheckoutGuardSettings(writeLiveCheckoutGuard(join(root, "home"), live));
  hook = settings.hooks.PreToolUse[0]!.hooks[0]!.command;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("file tools and the live folder", () => {
  it("is hooked on the four tools that write files", () => {
    const matcher = liveCheckoutGuardSettings("/x").hooks.PreToolUse[0]!.matcher.split("|");
    for (const tool of ["Bash", ...FILE_TOOLS]) expect(matcher).toContain(tool);
    expect(FILE_TOOLS).toEqual(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
  });

  it.each(["Write", "Edit", "MultiEdit", "NotebookEdit"])("refuses %s on a path inside the live folder", (tool) => {
    for (const [path, cwd] of [[join(live, "server", "a.ts"), beside], ["server/a.ts", live], ["../live/server/a.ts", beside],
      [join(root, "link", "server", "a.ts"), beside], ["pointer.ts", beside], [join(live, ".git", "config"), beside]] as const) {
      expect(writing(tool, path, cwd)).toEqual({ tool, path, status: 2 });
    }
  });

  it("reads the case of a path as the file system does", () => {
    const path = join(root, "LIVE", "server", "a.ts");
    // Where the upper-case spelling is the same folder it is refused, elsewhere it is another folder.
    expect(writing("Write", path, beside).status).toBe(existsSync(join(root, "LIVE")) ? 2 : 0);
  });

  it.each(["Write", "Edit", "MultiEdit", "NotebookEdit"])("leaves %s free in a worktree beside or inside", (tool) => {
    for (const [path, cwd] of [[join(beside, "a.ts"), beside], ["a.ts", within], [join(within, "server", "a.ts"), live], [join(root, "other.txt"), live]] as const) {
      expect(writing(tool, path, cwd)).toEqual({ tool, path, status: 0 });
    }
  });
});

describe("git on the live folder", () => {
  it("refuses every spelling of a command that changes it", () => {
    const cases: [string, string][] = [
      ["/usr/bin/git checkout -b x", live],
      [`git --git-dir=${live}/.git --work-tree=${live} checkout -b x`, beside],
      ["(cd ../live; git checkout one)", beside],
      [`pushd ${live} && git checkout one`, beside],
      ["git -C $L checkout one", beside],
      ["bash -c 'git checkout one'", live],
      [`bash -c 'cd ${live} && git stash'`, beside],
      ["git commit -qm x", live],
      ["git merge one", live],
      ["git restore .", live],
      ["git checkout .", live],
      ["git update-ref refs/heads/main HEAD", live],
    ];
    for (const [command, cwd] of cases) expect(bash(command, cwd)).toEqual({ command, status: 2 });
  });

  it("leaves the same work free in a worktree", () => {
    for (const command of ["/usr/bin/git checkout -b x", "git commit -qm x", "git merge main", "git restore .", "git checkout .",
      "bash -c 'git commit -qm x'", `(cd ${within}; git commit -qm x)`, `pushd ${within} && git stash`,
      "cd \"$(git rev-parse --show-toplevel)\" && git commit -qm x"]) {
      expect(bash(command, beside)).toEqual({ command, status: 0 });
      expect(bash(command, within)).toEqual({ command, status: 0 });
    }
  });

  it("leaves reading it free, and text that is no command", () => {
    for (const command of ["git status && git log -1", "/usr/bin/git show HEAD", "git -C $L status", "git branch --show-current",
      "cat <<'EOF' > notes.md\ngit commit -m x\nEOF", "echo 'git commit'", "grep -r git .", "git fetch"]) {
      expect(bash(command, live)).toEqual({ command, status: 0 });
    }
    const message = "git commit -qm \"$(cat <<'EOF'\nfix: a (broken quote' here\nEOF\n)\"";
    expect(bash(message, beside)).toEqual({ command: message, status: 0 });
  });
});

describe("the live branch, from a worktree", () => {
  it("is not moved", () => {
    for (const command of ["git update-ref refs/heads/main HEAD", "git update-ref -m why refs/heads/main HEAD", "git update-ref -d refs/heads/main",
      "git update-ref --stdin", "git update-ref \"$REF\" HEAD", "git symbolic-ref HEAD refs/heads/main", "git branch -M main", "git branch -m main old",
      "git branch -C one main", "git branch -f main HEAD", "git checkout --ignore-other-worktrees main", "git switch --ignore-other-worktrees main",
      "git worktree add -f ../again main"]) {
      expect(bash(command, beside)).toEqual({ command, status: 2 });
    }
  });

  it("leaves the worktree's own branch free", () => {
    for (const command of ["git update-ref refs/heads/one HEAD", "git symbolic-ref HEAD refs/heads/one", "git branch -f other main",
      "git branch -C main copy", "git branch -m renamed", "git worktree add -b again ../again main", "git worktree list", "git push origin HEAD:main"]) {
      expect(bash(command, beside)).toEqual({ command, status: 0 });
    }
  });
});

describe("a live folder that cannot be identified", () => {
  it("refuses, and leaves reading free", () => {
    const settings = liveCheckoutGuardSettings(writeLiveCheckoutGuard(join(root, "home-gone"), join(root, "gone")));
    const gone = settings.hooks.PreToolUse[0]!.hooks[0]!.command;
    expect(status("Write", { file_path: "a.ts" }, beside, gone)).toBe(2);
    expect(status("Bash", { command: "git checkout -b x" }, beside, gone)).toBe(2);
    expect(status("Bash", { command: "git status" }, beside, gone)).toBe(0);
  });
});

describe("a hook that fails", () => {
  it("refuses the call, whatever the exit code was", () => {
    const missing = liveCheckoutGuardSettings(join(root, "absent.mjs")).hooks.PreToolUse[0]!.hooks[0]!.command;
    expect(status("Bash", { command: "ls" }, beside, missing)).toBe(2);
    expect(status("Write", { file_path: "a.ts" }, beside, missing)).toBe(2);
    expect(spawnSync("sh", ["-c", hook], { input: "not json", encoding: "utf-8" }).status).toBe(2);
  });
});
