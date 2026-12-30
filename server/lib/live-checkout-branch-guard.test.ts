/**
 * @covers KANBAN-07
 * @covers PERMPOL-10
 */
import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { buildClaudeArgs } from "../providers/claude/args";
import { evaluateBranchChange } from "./live-checkout-branch-guard";
import { writeLiveCheckoutGuard } from "./topics-hook-script";

const sh = (cwd: string, cmd: string) => spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf-8" });
const git = (cwd: string, args: string) => sh(cwd, `git ${args}`);

let root: string;
let live: string;
let linked: string;

// Runs the real hook command exactly as Claude Code does: JSON on stdin.
function runHook(command: string, cwd: string, hook: string = dispatchedHook(true)!, env?: Record<string, string>) {
  return spawnSync("sh", ["-c", hook], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd }),
    encoding: "utf-8",
    env: env ? { ...process.env, ...env } : process.env,
  });
}

// What a dispatched session is launched with: the hook the argv carries.
function dispatchedHook(dispatched: boolean): string | null {
  const args = buildClaudeArgs({
    permissionMode: "bypassPermissions", model: "m", mcpConfigPath: "/x", permissionPromptTool: "t",
    appendSystemPrompt: "", liveCheckoutGuardPath: dispatched ? writeLiveCheckoutGuard(join(root, "home")) : null,
  } as never);
  const i = args.indexOf("--settings");
  if (i < 0) return null;
  const hooks = JSON.parse(args[i + 1]).hooks?.PreToolUse ?? [];
  return hooks.find((h: { matcher: string }) => h.matcher.split("|").includes("Bash"))?.hooks[0].command ?? null;
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "live-guard-")));
  live = join(root, "live");
  linked = join(root, "wt");
  sh(root, `git init -q -b main live && cd live && git config user.email t@t && git config user.name t && git commit -q --allow-empty -m init`);
  git(live, `worktree add -q -b card ${JSON.stringify(linked)}`);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("live checkout branch guard", () => {
  it("reads $? with the lexer's own text and nothing around it, as a compiled server ships it", async () => {
    // Built first: run from source, Bun writes the module's constants into the function and hides a missing one.
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "live-shell.ts")], target: "bun", outdir: join(root, "built") });
    const { lexShell } = await import(built.outputs[0]!.path);
    const tokens = runInNewContext(`(${lexShell.toString()})(command)`, { command: "false; echo $?" });
    expect(JSON.stringify(tokens)).toContain('{"kind":"odd","text":"$?","subs":[]}');
  });

  it("lets a dispatched agent run git checkout -b in the live checkout only without the cure", () => {
    // Without the cure the command goes through and moves HEAD of the live repo.
    expect(dispatchedHook(false)).toBeNull();
    git(live, "checkout -q -b leaked");
    expect(git(live, "branch --show-current").stdout.trim()).toBe("leaked");
    git(live, "checkout -q main");
  });

  it("refuses git checkout -b in the live checkout when the session carries the cure", () => {
    const hook = dispatchedHook(true);
    expect(hook).not.toBeNull();
    const r = runHook("git checkout -b card-x", live, hook!);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("live checkout");
    expect(git(live, "branch --show-current").stdout.trim()).toBe("main");
  });

  // Windows takes 8,191 characters on a command line; over that, Claude Code runs no `Bash` at all.
  it("carries a hook command that names a script and fits the Windows command line", () => {
    const hook = dispatchedHook(true)!;
    expect(hook).toContain("live-checkout-guard.mjs");
    expect(hook.length).toBeLessThan(8191);
    expect(runHook("git status", live, hook).status).toBe(0);
  });

  it("refuses the other ways to move HEAD and the indirect forms", () => {
    for (const c of ["git switch -c x", "git checkout card", "git switch card", "git checkout --detach",
      `git -C ${live} checkout -b x`, `cd ${live} && git checkout -B x`, "echo hi; git checkout card"]) {
      expect(runHook(c, c.includes(live) ? root : live).status).toBe(2);
    }
  });

  it("ignores heredoc bodies but still sees commands around them", () => {
    // Every directory is a live checkout: only the command text decides.
    const liveGit = () => "/r/.git\n/r/.git";
    const check = (command: string) => evaluateBranchChange({ command, cwd: "/r" }, liveGit);
    const body = "cat <<'EOF' > notes.md\ngit checkout main\ngit switch -c x\nEOF";
    expect(check(body)).toBeNull();
    expect(check("cat <<-EOF\n\tgit checkout card\n\tEOF")).toBeNull();
    expect(check(`${body}\ngit checkout card`)).not.toBeNull();
    expect(check("git checkout card <<EOF\nx\nEOF")).not.toBeNull();
  });

  it("leaves a linked worktree and file restores alone", () => {
    expect(runHook("git checkout -b card-y", linked).status).toBe(0);
    expect(runHook("git checkout -- file.txt", live).status).toBe(0);
    expect(runHook("git checkout .", live).status).toBe(0);
    expect(runHook("git status && git log", live).status).toBe(0);
  });

  describe("index and tree rewrites (incident 18/12: git read-tree --empty emptied the live index)", () => {
    // The exact commands of the incident, the first with `~` as the agent typed it.
    const incident = "cd ~/live && git read-tree --empty 2>/dev/null; M=$(git merge-tree --write-tree origin/topics/lonely-saddle 89382277ad); "
      + "git archive $M | tar -x -C /tmp/rev9924";
    const earlier = "git reset --soft origin/main && git read-tree $T && git checkout-index -a -f";
    const status = (c: string, cwd: string) => ({ c, status: runHook(c, cwd).status });

    it("refuses the incident command, `~` and all", () => {
      const r = runHook(incident, "/", dispatchedHook(true)!, { HOME: root });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("live checkout");
      expect(r.stderr).toContain("git show <sha>:<file>");
      expect(r.stderr).toContain("GIT_INDEX_FILE=$(mktemp)");
    });

    it("refuses the 08:56 command and every index or tree rewriter", () => {
      for (const c of [earlier, "git read-tree HEAD", "git checkout-index -a -f", "git update-index --refresh",
        "git rm -r --cached .", "git rm file", "git stash", "git stash push -u", "git clean -fd",
        "git reset --hard", "git reset --soft HEAD~1", "git reset --keep abc123", "git reset --merge",
        "git reset abc123", "git reset --mixed origin/main", `git -C ${live} read-tree --empty`,
        "git checkout-index --prefix=./sub/ -a", "git checkout-index --prefix=$D/ -a"]) {
        expect(status(c, live)).toEqual({ c, status: 2 });
      }
    });

    it("keeps the index repair, read-only forms and what the board does legitimately", () => {
      for (const c of ["git reset", "git reset -q", "git reset HEAD", "git reset -- file.txt", "git reset HEAD -- file.txt",
        "git reset -q HEAD -- a b", "git stash list", "git clean -n", "git clean -nd", "git merge-tree --write-tree HEAD HEAD",
        "git commit -q --allow-empty -m x", "git merge --ff-only HEAD", "git pull --ff-only", "git show HEAD:file.txt",
        "git archive HEAD | tar -t"]) {
        expect(status(c, live)).toEqual({ c, status: 0 });
      }
    });

    it("allows a scratch index and a checkout-index that writes outside the checkout", () => {
      for (const c of ["GIT_INDEX_FILE=$(mktemp) git read-tree HEAD", "GIT_INDEX_FILE=/tmp/idx git update-index --add f",
        "export GIT_INDEX_FILE=$(mktemp) && git read-tree --empty && git update-index --refresh",
        "git checkout-index --prefix=/tmp/out/ -a", "git checkout-index --prefix /tmp/out/ -a",
        `git -C ${live} checkout-index --prefix=${root}/out/ -a`]) {
        expect(status(c, live)).toEqual({ c, status: 0 });
      }
      // A scratch index does not make the tree writable.
      expect(runHook("GIT_INDEX_FILE=$(mktemp) git checkout-index -a -f", live).status).toBe(2);
      expect(runHook(`git checkout-index --prefix=${live}/sub/ -a`, live).status).toBe(2);
      expect(runHook(`git checkout-index --prefix=/tmp/..${live}/x/ -a`, live).status).toBe(2);
    });

    it("lets the same commands run in a linked worktree", () => {
      for (const c of [earlier, incident.replace("~/live", linked), "git read-tree HEAD", "git reset --hard", "git stash",
        "git clean -fd", "git rm -r --cached ."]) {
        expect(status(c, linked)).toEqual({ c, status: 0 });
      }
    });

    it("scopes the native-engine entry point to the production checkout only", () => {
      const run = (dir: string, args: string[]) => {
        const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8", env: gitEnv() });
        return r.status === 0 ? r.stdout : null;
      };
      expect(evaluateBranchChange({ command: "git read-tree --empty", cwd: live, onlyRoot: live }, run)).toContain("live checkout");
      // A main working tree is not the production checkout when that is another folder.
      expect(evaluateBranchChange({ command: "git read-tree --empty", cwd: live, onlyRoot: linked }, run)).toBeNull();
    });
  });
});
