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
 * `evaluateBranchChange` is self-contained ON PURPOSE: the hook ships as its
 * own source text (`Function.prototype.toString`) inside a `bun -e` command, so
 * it can reference nothing outside its own body.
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
  const isLive = (dir: string): boolean => {
    const out = git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]);
    if (!out) return false;
    const [gitDir, common, top] = out.split(/\r?\n/).map((l) => l.trim());
    if (!gitDir || !common || gitDir !== common) return false;
    return !input.onlyRoot || top === input.onlyRoot.replace(/[\\/]+$/, "");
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
  for (const segment of stripHeredocs(input.command).split(/&&|\|\||;|\||\n/)) {
    const tokens = (segment.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(unquote);
    if (tokens[0] === "cd" && tokens[1]) {
      dir = join(dir, tokens[1]);
      continue;
    }
    const at = tokens.indexOf("git");
    if (at < 0) continue;
    let where = dir;
    let i = at + 1;
    while (i < tokens.length && tokens[i].startsWith("-")) {
      if (tokens[i] === "-C" && tokens[i + 1]) {
        where = join(where, tokens[i + 1]);
        i += 2;
      } else if (tokens[i] === "-c") {
        i += 2;
      } else {
        i += 1;
      }
    }
    if (movesHead(tokens.slice(i)) && isLive(where)) {
      return (
        "Refused: this is a live checkout, and a board agent never changes its branch. "
        + "Work in your own worktree (the working directory you were started in) and commit there."
      );
    }
  }
  return null;
}

/** The `bun -e` source of the hook: reads the hook JSON, exits 2 to refuse. */
function hookSource(): string {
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

/** Base64 keeps the source clear of every shell quoting rule. */
export const LIVE_CHECKOUT_GUARD_CMD =
  `bun -e "eval('(async()=>{'+atob('${Buffer.from(hookSource()).toString("base64")}')+'})()')"`;

export const LIVE_CHECKOUT_GUARD_SETTINGS = {
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command: LIVE_CHECKOUT_GUARD_CMD }] }],
  },
};
