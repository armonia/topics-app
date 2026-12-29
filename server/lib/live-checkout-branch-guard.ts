/**
 * A board agent must never change the branch of a LIVE checkout.
 *
 * Why it exists: a card session ran `git checkout -b <name>` in the human's own
 * checkout (the one the production server runs from) and committed there, so
 * the server kept running a branch nobody had published. A card's work belongs
 * in its own worktree; the live checkout stays on the branch it was left on.
 *
 * The cure is a `PreToolUse` hook on `Bash`, passed through `--settings` to
 * dispatched sessions only (see `buildClaudeArgs`). It refuses a command that
 * moves HEAD (`git checkout`/`switch` to another branch, a new branch, a
 * detached ref) when the directory it would run in is a main working tree,
 * that is a checkout whose `.git` is the common dir. A linked worktree has its
 * own HEAD, so the agent keeps full use of git there.
 *
 * The same hook also refuses the commands that rewrite the index or the tree of
 * a live checkout (`read-tree`, `checkout-index`, `update-index`, `rm`, `stash`,
 * `clean`, and the `reset` forms that move HEAD or the tree). Why: a review
 * session ran `git read-tree --empty` there believing it used a throwaway index;
 * the live `.git/index` was emptied (10,982 files staged as deleted), the board
 * lands stopped three commits behind and releases ran an old script for two
 * hours. Plain `git reset` and `git reset -- <path>` stay allowed: they rebuild
 * the index from HEAD without touching the tree, which is the repair.
 *
 * `evaluateBranchChange` is self-contained ON PURPOSE: the hook ships as its
 * own source text (`Function.prototype.toString`) in a script file
 * (`writeLiveCheckoutGuard`), so it can reference nothing outside its own body.
 * The command names that file and nothing else: the source inline, base64 and
 * all, was over the 8,191 characters a Windows command line takes, and Claude
 * Code then ran no `Bash` at all.
 */

import { spawnSync } from "node:child_process";

/**
 * The production checkout. Normally the main working tree this server's own
 * source sits in; when start-prod.sh runs the fallback tree it names the live
 * checkout in TOPICS_LIVE_CHECKOUT, and that one is still what must be guarded.
 */
export const PRODUCTION_CHECKOUT_ROOT: string | undefined = process.env.TOPICS_LIVE_CHECKOUT || (() => {
  const r = spawnSync("git", ["-C", import.meta.dir, "rev-parse", "--show-toplevel"], { encoding: "utf-8", timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : undefined;
})();

/** Why a native `bash` must not run: it would move HEAD of the production checkout `productionRoot`. */
export function liveCheckoutRefusal(command: string, cwd: string, productionRoot: string): string | null {
  return evaluateBranchChange({ command, cwd, onlyRoot: productionRoot }, (dir, args) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8", timeout: 5000 });
    return r.status === 0 ? r.stdout : null;
  });
}


export interface BranchGuardInput {
  command: string;
  cwd: string;
  /** When set, only the main working tree at this path counts as live (the native engine passes the production checkout). */
  onlyRoot?: string;
}

/** Runs `git <args>` in `dir`; null when git fails (not a repo, missing dir). */
export type BranchGuardGit = (dir: string, args: string[]) => string | null;

export function evaluateBranchChange(input: BranchGuardInput, git: BranchGuardGit): string | null {
  const isAbsolute = (p: string): boolean => /^([a-zA-Z]:)?[\\/]/.test(p);
  const join = (base: string, rel: string): string => (isAbsolute(rel) ? rel : `${base.replace(/[\\/]+$/, "")}/${rel}`);
  const unquote = (t: string): string => t.replace(/^(['"])(.*)\1$/, "$2");
  const liveTop = (dir: string): string | null => {
    const out = git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]);
    if (!out) return null;
    const [gitDir, common, top] = out.split(/\r?\n/).map((l) => l.trim());
    if (!gitDir || !common || gitDir !== common) return null;
    if (input.onlyRoot && top !== input.onlyRoot.replace(/[\\/]+$/, "")) return null;
    return top;
  };
  // `cd ~/x` and `cd $HOME/x` must reach the live checkout like its absolute path does.
  const expandHome = (p: string): string => p.replace(/^(~|\$HOME|\$\{HOME\})(?=$|[\\/])/, process.env.HOME ?? "~");
  const normalize = (p: string): string => {
    const out: string[] = [];
    for (const part of p.replace(/\\/g, "/").split("/")) {
      if (part === "..") out.pop();
      else if (part !== "." && part !== "") out.push(part);
    }
    return "/" + out.join("/");
  };
  const movesHead = (args: string[]): boolean => {
    const sub = args[0];
    if (sub !== "checkout" && sub !== "switch") return false;
    const rest = args.slice(1);
    // File restores never move HEAD.
    if (rest.includes("--") && !rest.some((a) => /^-[bBcC]$|^--orphan$|^--detach$/.test(a))) return false;
    const flags = rest.filter((a) => a.startsWith("-"));
    if (flags.some((a) => /^(-p|--patch|--ours|--theirs|--merge)$/.test(a))) return false;
    const positional = rest.filter((a) => !a.startsWith("-"));
    if (flags.some((a) => /^-[bBcC]/.test(a) || a === "--orphan" || a === "--detach" || a === "-d")) return true;
    if (positional.length === 0) return false;
    // `git checkout .` restores the tree; anything else here names a ref.
    if (sub === "checkout" && positional.length === 1 && positional[0] === ".") return false;
    return true;
  };
  // Commands that rewrite the index or the tree of the checkout they run in.
  // `tempIndex`: GIT_INDEX_FILE is set, so index-only commands touch a scratch index.
  const rewritesIndexOrTree = (args: string[], tempIndex: boolean, top: string, where: string): boolean => {
    const sub = args[0];
    const rest = args.slice(1);
    if (sub === "read-tree" || sub === "update-index") return !tempIndex;
    if (sub === "checkout-index") {
      // `--prefix=<dir>` writes the files under <dir>, outside the tree when <dir> is.
      const at = rest.findIndex((a) => a === "--prefix" || a.startsWith("--prefix="));
      if (at < 0) return true;
      const value = rest[at] === "--prefix" ? rest[at + 1] : rest[at].slice("--prefix=".length);
      if (!value || /[$`]/.test(value)) return true;
      const target = normalize(join(where, expandHome(value)));
      const root = normalize(top);
      return target === root || target.startsWith(root + "/");
    }
    if (sub === "rm") return true;
    if (sub === "stash") return !["list", "show"].includes(rest[0]);
    if (sub === "clean") return !rest.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$|^--dry-run$/.test(a));
    if (sub === "reset") {
      const dash = rest.indexOf("--");
      const before = dash < 0 ? rest : rest.slice(0, dash);
      if (before.some((a) => /^--(hard|soft|keep|merge)$/.test(a))) return true;
      // A path list never moves HEAD; without it a positional other than HEAD names a commit.
      if (dash >= 0) return false;
      return before.some((a) => !a.startsWith("-") && a !== "HEAD" && a !== "@");
    }
    return false;
  };

  // A heredoc body is data for another program, never a command: drop it.
  const stripHeredocs = (command: string): string => {
    const kept: string[] = [];
    let delimiter: string | null = null;
    let allowTabs = false;
    for (const line of command.split("\n")) {
      if (delimiter !== null) {
        const candidate = allowTabs ? line.replace(/^\t+/, "") : line;
        if (candidate.replace(/\r$/, "") === delimiter) delimiter = null;
        continue;
      }
      kept.push(line);
      const opener = line.match(/<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([\w.-]+))/);
      if (opener && !line.includes("<<<")) {
        allowTabs = opener[1] === "-";
        delimiter = opener[2] ?? opener[3] ?? opener[4];
      }
    }
    return kept.join("\n");
  };

  let dir = input.cwd;
  // `export GIT_INDEX_FILE=...` in an earlier segment covers the later ones.
  let exportedIndex = false;
  for (const segment of stripHeredocs(input.command).split(/&&|\|\||;|\||\n/)) {
    const tokens = (segment.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(unquote);
    if (tokens[0] === "cd" && tokens[1]) {
      dir = join(dir, expandHome(tokens[1]));
      continue;
    }
    if (tokens[0] === "export" && tokens.some((t) => /^GIT_INDEX_FILE=./.test(t))) exportedIndex = true;
    // `x=$(git ...)` and a backtick put git in the same token as the opener.
    const at = tokens.findIndex((t) => t === "git" || /^.*[(`]git$/.test(t));
    if (at < 0) continue;
    const tempIndex = exportedIndex || tokens.slice(0, at).some((t) => /^GIT_INDEX_FILE=./.test(t));
    let where = dir;
    let i = at + 1;
    while (i < tokens.length && tokens[i].startsWith("-")) {
      if (tokens[i] === "-C" && tokens[i + 1]) {
        where = join(where, expandHome(tokens[i + 1]));
        i += 2;
      } else if (tokens[i] === "-c") {
        i += 2;
      } else {
        i += 1;
      }
    }
    const args = tokens.slice(i);
    const moves = movesHead(args);
    const rewrites = !moves && args.length > 0 && ["read-tree", "update-index", "checkout-index", "rm", "stash", "clean", "reset"].includes(args[0]);
    if (!moves && !rewrites) continue;
    const top = liveTop(where);
    if (top === null) continue;
    if (moves) {
      return (
        "Refused: this is a live checkout, and a board agent never changes its branch. "
        + "Work in your own worktree (the working directory you were started in) and commit there."
      );
    }
    if (rewritesIndexOrTree(args, tempIndex, top, where)) {
      return (
        `Refused: \`git ${args[0]}\` here would rewrite the index or the tree of a live checkout (the one the production server runs from). `
        + "To read a file at a commit use `git show <sha>:<file>`; to inspect a merge use `git merge-tree --write-tree` and `git archive <tree> | tar -x -C <dir>`, which never touch the index; "
        + "for a scratch index run `GIT_INDEX_FILE=$(mktemp) git read-tree ...`; or do the work in your own worktree. "
        + "Plain `git reset` and `git reset -- <path>` stay allowed (they rebuild the index from HEAD)."
      );
    }
  }
  return null;
}

/** The hook script: reads the hook JSON, exits 2 to refuse. */
export function liveCheckoutGuardSource(): string {
  return `
const evaluate = ${evaluateBranchChange.toString()};
const { spawnSync } = await import("node:child_process");
const data = JSON.parse(await Bun.stdin.text());
const reason = evaluate(
  { command: String(data?.tool_input?.command ?? ""), cwd: String(data?.cwd ?? process.cwd()) },
  (dir, args) => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
    return r.status === 0 ? r.stdout : null;
  },
);
if (reason) { console.error(reason); process.exit(2); }
`;
}

/** The hook command. Forward slashes and single quotes: the CLI runs it in a POSIX shell, Git Bash on Windows. */
export function liveCheckoutGuardCommand(scriptPath: string): string {
  return `bun '${scriptPath.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
}

export function liveCheckoutGuardSettings(scriptPath: string) {
  return {
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command: liveCheckoutGuardCommand(scriptPath) }] }],
    },
  };
}
