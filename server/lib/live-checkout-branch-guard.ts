/**
 * A board agent must never change the branch of a LIVE checkout.
 *
 * Why it exists: a card session ran `git checkout -b <name>` in the human's own
 * checkout (the one the production server runs from) and committed there, so
 * the server kept running a branch nobody had published. A card's work belongs
 * in its own worktree; the live checkout stays on the branch it was left on.
 *
 * The cure is a `PreToolUse` hook on `Bash` and on the file tools, passed through `--settings` to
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
 * The production checkout is held to more: no file tool writes in it, and no git
 * command that writes HEAD, the index or the tree runs on it (commit, merge and
 * restore included). What cannot be resolved, and could reach it, is refused.
 *
 * `evaluateBranchChange` is self-contained ON PURPOSE: the hook ships as its
 * own source text (`Function.prototype.toString`) in a script file
 * (`writeLiveCheckoutGuard`), so it can reference nothing outside its own body
 * but the pieces handed to it (`GuardKit`).
 * The command names that file and nothing else: the source inline, base64 and
 * all, was over the 8,191 characters a Windows command line takes, and Claude
 * Code then ran no `Bash` at all.
 */

import { spawnSync } from "node:child_process";
import { evaluateFileWrite, livePlace, NODE_DISK, nodeDisk, type LivePlace } from "./live-folder";
import { lexShell, type ShellPart, type ShellToken } from "./live-shell";

/** The tools of Claude Code that write a file they are given the path of. */
export const FILE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];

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
  /** When set, only the folder at this path counts as live (the native engine passes the production checkout). */
  onlyRoot?: string;
  /** The production checkout, held to the stricter rules; every other main working tree keeps the HEAD and index rules. */
  liveRoot?: string;
}

/** Runs `git <args>` in `dir`; null when git fails (not a repo, missing dir). */
export type BranchGuardGit = (dir: string, args: string[]) => string | null;

/** The other self-contained pieces, handed in: the hook script has no imports to reach them by. */
export interface GuardKit { lex: typeof lexShell; place: LivePlace }

export const GUARD_KIT: GuardKit = { lex: lexShell, place: livePlace(NODE_DISK) };

export function evaluateBranchChange(input: BranchGuardInput, git: BranchGuardGit, kit: GuardKit = GUARD_KIT): string | null {
  const { lex, place } = kit;
  const liveRoot = input.onlyRoot || input.liveRoot || "";
  const namesGit = /git/i.test(input.command);
  const home = process.env.HOME ?? "~";

  const MOVES = "Refused: this is a live checkout, and a board agent never changes its branch. "
    + "Work in your own worktree (the working directory you were started in) and commit there.";
  const rewrite = (sub: string): string =>
    `Refused: \`git ${sub}\` here would rewrite the index or the tree of a live checkout (the one the production server runs from). `
    + "To read a file at a commit use `git show <sha>:<file>`; to inspect a merge use `git merge-tree --write-tree` and `git archive <tree> | tar -x -C <dir>`, which never touch the index; "
    + "for a scratch index run `GIT_INDEX_FILE=$(mktemp) git read-tree ...`; or do the work in your own worktree. "
    + "Plain `git reset` and `git reset -- <path>` stay allowed (they rebuild the index from HEAD).";
  const DOUBT = "Refused: this command names git, and where it runs or what it runs cannot be resolved, so it could touch the live checkout. "
    + "Name the folder by its full path and write the git command out, or work in your own worktree.";
  const LIVE_BRANCH = "Refused: this would move the branch the live checkout is on, which a linked worktree shares with it. Commit on your own branch.";

  /** The words of one simple command, plus what feeds its standard input. */
  interface Command { words: ShellPart[][]; extra: ShellToken[] }
  /** `dirs`: where the shell may stand, null when unknown. `back`: where it stays if a `cd` failed. */
  interface Shell { dirs: (string | null)[]; back: (string | null)[]; stack: (string | null)[]; variables: Map<string, string | null>; env: Map<string, string | null> }
  interface Word { value: string | null; text: string }

  const copy = (s: Shell): Shell => ({ dirs: [...s.dirs], back: [...s.back], stack: [...s.stack], variables: new Map(s.variables), env: new Map(s.env) });
  const union = (a: (string | null)[], b: (string | null)[]): (string | null)[] => {
    const all = [...new Set([...a, ...b])];
    return all.length > 8 ? [null] : all;
  };
  const risk = (s: Shell): boolean => !!liveRoot && s.dirs.some((d) => d === null || place.inside(d, liveRoot));
  const doubt = (s: Shell): string | null => (risk(s) ? DOUBT : null);
  const joined = (base: string | null, tail: string | null): string | null => {
    if (tail === null) return null;
    if (/^([a-zA-Z]:)?[\\/]/.test(tail)) return place.join("/", tail);
    return base === null ? null : place.join(base, tail);
  };

  const expand = (parts: ShellPart[], s: Shell): Word => {
    let value: string | null = "";
    let text = "";
    parts.forEach((part, index) => {
      let piece: string | null = null;
      if (part.kind === "lit") {
        text += part.text;
        piece = part.text;
        if (!part.quoted && /[*?[]|\{[^}]*(,|\.\.)[^}]*\}/.test(part.text)) piece = null;
        if (piece !== null && index === 0 && !part.quoted && piece.startsWith("~")) {
          piece = /^~($|\/)/.test(piece) ? home + piece.slice(1) : null;
        }
      } else if (part.kind === "var") {
        text += `\${${part.name}}`;
        piece = s.variables.get(part.name) ?? null;
      } else {
        text += part.text;
        if (part.kind === "sub") {
          // The few substitutions whose answer is known without running them.
          const said = part.text.replace(/^\$\(|^`|\)$|`$/g, "").trim();
          const here = s.dirs.length === 1 ? s.dirs[0]! : null;
          if (said === "pwd") piece = here;
          else if (said === "mktemp -d") piece = `${(process.env.TMPDIR || "/tmp").replace(/\/+$/, "")}/mktemp.d`;
          else if (said === "git rev-parse --show-toplevel" && here !== null) piece = place.top(here);
        }
      }
      value = value === null || piece === null ? null : value + piece;
    });
    return { value, text };
  };

  const movesHead = (sub: string, rest: (string | null)[]): boolean => {
    if (sub !== "checkout" && sub !== "switch") return false;
    const args = rest.map((a) => a ?? "?");
    // File restores never move HEAD.
    if (args.includes("--") && !args.some((a) => /^-[bBcC]$|^--orphan$|^--detach$/.test(a))) return false;
    const flags = args.filter((a) => a.startsWith("-"));
    if (flags.some((a) => /^(-p|--patch|--ours|--theirs|--merge)$/.test(a))) return false;
    const positional = args.filter((a) => !a.startsWith("-"));
    if (flags.some((a) => /^-[bBcC]/.test(a) || a === "--orphan" || a === "--detach" || a === "-d")) return true;
    if (positional.length === 0) return false;
    // `git checkout .` restores the tree; anything else here names a ref.
    return !(sub === "checkout" && positional.length === 1 && positional[0] === ".");
  };

  /** Whether `git <sub> <rest>` writes HEAD, a ref that HEAD follows, the index or the tree. Unknown subcommands do. */
  const writes = (sub: string, rest: (string | null)[], scratchIndex: boolean): boolean => {
    const has = (re: RegExp) => rest.some((a) => a !== null && re.test(a));
    const first = rest[0] ?? "";
    if (/^(status|log|show|diff|blame|annotate|rev-parse|rev-list|ls-files|ls-tree|ls-remote|cat-file|merge-base|merge-tree|describe|shortlog|grep|for-each-ref|show-ref|show-branch|fetch|push|remote|config|tag|notes|archive|count-objects|fsck|name-rev|var|version|help|check-ignore|check-attr|check-ref-format|cherry|range-diff|diff-tree|diff-index|diff-files|whatchanged|gc|prune|maintenance|repack|pack-refs|commit-graph|verify-commit|verify-tag|hash-object|commit-tree|mktree|write-tree|bundle|worktree|init)$/.test(sub)) return false;
    if (sub === "checkout") return rest.length > 0;
    if (sub === "read-tree" || sub === "update-index") return !scratchIndex;
    if (sub === "stash") return first !== "list" && first !== "show";
    if (sub === "clean") return !has(/^-[a-zA-Z]*n[a-zA-Z]*$|^--dry-run$/);
    if (sub === "reset") {
      const dash = rest.indexOf("--");
      const before = dash < 0 ? rest : rest.slice(0, dash);
      if (before.some((a) => a !== null && /^--(hard|soft|keep|merge)$/.test(a))) return true;
      // A path list never moves HEAD; without it a positional other than HEAD names a commit.
      return dash < 0 && before.some((a) => a === null || (!a.startsWith("-") && a !== "HEAD" && a !== "@"));
    }
    if (sub === "restore") return !has(/^(--staged|-S)$/) || has(/^(--worktree|-W)$/);
    if (sub === "apply") return !has(/^--(check|stat|numstat|summary)$/) || has(/^--(apply|index|cached|3way)$/);
    if (sub === "branch") return has(/^(-[a-zA-Z]*[mMcCf][a-zA-Z]*|--move|--copy|--force)$/);
    if (sub === "symbolic-ref") return has(/^(-d|--delete)$/) || rest.filter((a) => a === null || !a.startsWith("-")).length > 1;
    if (sub === "reflog") return first === "expire" || first === "delete";
    if (sub === "bisect") return first !== "log" && first !== "view";
    if (sub === "sparse-checkout") return first !== "list";
    if (sub === "submodule") return !["", "status", "summary"].includes(first);
    if (sub === "format-patch") return !has(/^--stdout$/);
    return true;
  };

  /** Whether `git <sub> <rest>`, run in another checkout of the live repository, moves the branch the live checkout is on. */
  const movesLiveBranch = (sub: string, rest: (string | null)[], dirs: (string | null)[]): boolean => {
    if (!liveRoot || !/^(update-ref|symbolic-ref|branch|checkout|switch|worktree)$/.test(sub)) return false;
    const flag = (long: string, short: string): boolean =>
      rest.some((a) => a !== null && (a === long || (/^-[a-zA-Z]+$/.test(a) && [...short].some((c) => a.includes(c)))));
    const positional: (string | null)[] = [];
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k]!;
      // The reflog message is the next word.
      if (a === "-m" && sub.endsWith("-ref")) k++;
      else if (a === null || !a.startsWith("-")) positional.push(a);
    }
    const full = git(liveRoot, ["symbolic-ref", "--quiet", "HEAD"])?.trim();
    if (!full) return false;
    const short = full.replace(/^refs\/heads\//, "");
    const named = (a: string | null | undefined): boolean => a === null || a === full || a === short;
    // A ref of the main checkout, spelled from another one.
    const mainRef = (a: string | null | undefined): boolean => !!a?.startsWith("main-worktree/");
    const moves = sub === "update-ref" ? flag("--stdin", "") || !positional[0] || positional[0] === full || mainRef(positional[0])
      : sub === "symbolic-ref" ? positional.length > 1 && (named(positional[1]) || mainRef(positional[0]))
      : sub === "branch" ? (flag("--move", "mM") ? positional.some(named)
        : flag("--copy", "cC") ? positional.length > 0 && named(positional[positional.length - 1])
        : flag("--force", "f") && named(positional[0]))
      : sub === "worktree" ? positional[0] === "add" && flag("--force", "f") && positional.slice(1).some(named)
      : flag("--ignore-other-worktrees", "") && positional.some(named);
    if (!moves) return false;
    const common = (dir: string) => git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const live = common(liveRoot);
    return dirs.some((d) => d === null || (live !== null && common(d) === live));
  };

  const judge = (words: ShellPart[][], env: Map<string, string | null>, s: Shell): string | null => {
    const args = words.map((w) => expand(w, s));
    let dirs = s.dirs;
    let gitDir: string | null | undefined = env.has("GIT_DIR") ? env.get("GIT_DIR")! : undefined;
    let workTree: string | null | undefined = env.has("GIT_WORK_TREE") ? env.get("GIT_WORK_TREE")! : undefined;
    let aliased = false;
    let i = 0;
    while (i < args.length && args[i]!.text.startsWith("-")) {
      const option = args[i]!.text;
      const next = args[i + 1];
      const long = option.match(/^--(git-dir|work-tree)(=|$)/);
      if (option === "-C" && next) {
        if (next.value !== "") dirs = union(dirs.map((d) => joined(d, next.value)), []);
        i += 2;
      } else if (long) {
        const value = long[2] ? (args[i]!.value?.slice(long[0].length) ?? null) : (next?.value ?? null);
        if (long[1] === "git-dir") gitDir = value;
        else workTree = value;
        i += long[2] ? 1 : 2;
      } else if (option === "-c" || option === "--config-env" || option === "--namespace") {
        if (option !== "--namespace" && (next?.value === null || /^alias\./i.test(next?.text ?? ""))) aliased = true;
        i += 2;
      } else {
        i += 1;
      }
    }
    if (i >= args.length) return null;
    const sub = args[i]!.value;
    const rest = args.slice(i + 1).map((a) => a.value);
    // A value that is empty, or a bare line terminator, names no scratch index.
    const index = env.get("GIT_INDEX_FILE");
    const scratchIndex = index === null || /^./.test(index ?? "");

    // `--prefix=<dir>` and a clone destination write under a folder of their own.
    let into: string | null | undefined;
    if (sub === "checkout-index") {
      const at = rest.findIndex((a) => a !== null && (a === "--prefix" || a.startsWith("--prefix=")));
      if (at >= 0) into = (rest[at] === "--prefix" ? rest[at + 1] : rest[at]!.slice("--prefix=".length)) || null;
      else if (args.slice(i + 1).some((a) => a.text.startsWith("--prefix"))) into = null;
    } else if (sub === "clone") {
      const positional: (string | null)[] = [];
      for (let k = 0; k < rest.length; k++) {
        const a = rest[k]!;
        if (a !== null && /^(--depth|--branch|--origin|--reference|--config|--template|--jobs|-[bocj])$/.test(a)) k++;
        else if (a === null || !a.startsWith("-")) positional.push(a);
      }
      into = positional.length > 1 ? positional[1]! : ".";
    }
    const landsIn = (inside: (path: string) => boolean): boolean =>
      dirs.some((d) => {
        const target = joined(d, into!);
        return target === null || inside(target);
      });

    const acts = sub === "checkout-index" || sub === "clone" ? true : sub === null || aliased || writes(sub, rest, scratchIndex);
    const moves = sub !== null && movesHead(sub, rest);

    if (acts && liveRoot) {
      const live = (p: string | null): boolean => p === null || place.inside(p, liveRoot);
      const places = dirs.flatMap((d) => {
        const tree = workTree === undefined ? d : joined(d, workTree);
        if (gitDir !== undefined) return [joined(d, gitDir), tree];
        return workTree === undefined ? [d] : [d, tree];
      });
      const touches = into !== undefined ? landsIn((t) => place.inside(t, liveRoot)) : places.some(live);
      if (touches) {
        if (!place.known(liveRoot)) {
          return `Refused: the live checkout ${liveRoot} cannot be identified on this machine, so nothing can be told apart from it. Report it instead of retrying.`;
        }
        if (sub === null || aliased || places.includes(null) || into === null) return DOUBT;
        return moves || sub === "switch" ? MOVES : rewrite(sub);
      }
    }
    if (sub !== null && movesLiveBranch(sub, rest, dirs)) return LIVE_BRANCH;
    if (!acts || input.onlyRoot || sub === null) return null;
    // Outside the production checkout, any main working tree keeps its HEAD, index and tree.
    if (!moves && !["read-tree", "update-index", "checkout-index", "rm", "stash", "clean", "reset"].includes(sub)) return null;
    for (const d of dirs) {
      if (d === null) continue;
      const out = git(d, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel"]);
      const [own, common, top] = (out ?? "").split(/\r?\n/).map((l) => l.trim());
      if (!own || !common || own !== common) continue;
      if (moves) return MOVES;
      if (sub === "checkout-index" && into !== undefined && into !== null) {
        const target = place.resolve(joined(d, into) ?? d);
        const root = place.resolve(top!);
        if (target !== null && root !== null && target !== root && !target.startsWith(`${root}/`)) continue;
      }
      return rewrite(sub);
    }
    return null;
  };

  const shells = /^(sh|bash|zsh|dash|ksh)$/;
  const interpreters = /^(python[0-9.]*|node|bun|deno|ruby|perl|awk|gawk)$/;
  const wrappers = /^(env|command|exec|nohup|nice|timeout|sudo|doas|xargs|stdbuf|setsid|ionice|builtin|chronic|flock|time|caffeinate|unbuffer|parallel|watch|strace)$/;
  const baseName = (p: string): string => p.replace(/^.*[\\/]/, "").toLowerCase().replace(/\.exe$/, "");
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
  const assigned = (parts: ShellPart[]): { name: string; value: ShellPart[] } | null => {
    const first = parts[0];
    const found = first?.kind === "lit" ? first.text.match(assignment) : null;
    if (!found) return null;
    const head: ShellPart = { ...(first as { kind: "lit"; text: string; quoted: boolean }), text: (first as { text: string }).text.slice(found[0].length) };
    return { name: found[1]!, value: [head, ...parts.slice(1)] };
  };

  const call = (command: Command, env: Map<string, string | null>, s: Shell, at: { before: string; after: string; branch: boolean; depth: number }): string | null => {
    const head = expand(command.words[0]!, s);
    const rest = command.words.slice(1);
    if (head.value === null) return /git/i.test(head.text) ? judge(rest, env, s) : null;
    const name = baseName(head.value);
    const args = rest.map((w) => expand(w, s));
    if (name === "git") return judge(rest, env, s);

    if (name === "cd" || name === "pushd" || name === "popd") {
      // In a pipeline or in the background the shell that moves is a child.
      if (at.before === "|" || at.before === "|&" || at.after === "|" || at.after === "|&" || at.after === "&") return null;
      const target = args.find((a) => !/^-[LPe@n]+$|^--$/.test(a.text));
      let next: (string | null)[];
      if (name === "popd") next = s.stack.length ? [s.stack.pop()!] : [null];
      else if (!target) next = name === "cd" ? [home] : [null];
      else if (target.value === "") return null;
      else if (target.value === "-" || /^[+-][0-9]+$/.test(target.text)) next = [null];
      else next = union(s.dirs.map((d) => joined(d, target.value)), []);
      if (name === "pushd") s.stack.push(s.dirs.length === 1 ? s.dirs[0]! : null);
      const sure = !at.branch && at.before !== "&&" && at.before !== "||" && next.every((d) => d !== null && place.isDir(d));
      if (!sure) s.back = union(s.back, s.dirs);
      s.dirs = next;
      return null;
    }
    if (/^(export|declare|typeset|local|readonly)$/.test(name)) {
      for (const word of rest) {
        const set = assigned(word);
        if (!set) continue;
        const { value } = expand(set.value, s);
        s.variables.set(set.name, value);
        if (set.name.startsWith("GIT_")) s.env.set(set.name, value);
      }
      return null;
    }
    if (name === "unset" || name === "read") {
      for (const a of args) if (!a.text.startsWith("-")) s.variables.set(a.text, null);
      return null;
    }

    const script = (text: string, inner: Shell): string | null =>
      (at.depth > 8 ? doubt(s) : run(lex(text), inner, at.depth + 1));
    if (name === "eval") {
      if (args.some((a) => a.value === null) && namesGit && risk(s)) return DOUBT;
      return script(args.map((a) => a.value ?? a.text).join(" "), s);
    }
    if (shells.test(name)) {
      let inline = false;
      let file = false;
      for (let k = 0; k < args.length; k++) {
        const a = args[k]!;
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a.text)) inline = true;
        else if (/^[-+][oO]$/.test(a.text)) k++;
        else if (!/^[-+]./.test(a.text)) {
          if (!inline) { file = true; break; }
          // The whole script comes from somewhere else.
          if (a.value === null && !rest[k]!.some((p) => p.kind === "lit" && p.text.trim()) && namesGit && risk(s)) return DOUBT;
          return script(a.value ?? a.text, copy(s));
        }
      }
      if (inline || file) return null;
      for (const extra of command.extra) {
        if (extra.kind === "doc") return script(extra.body, copy(s));
        if (extra.kind === "here") return script(expand(extra.parts, s).value ?? expand(extra.parts, s).text, copy(s));
      }
      return namesGit ? doubt(s) : null;
    }
    if (interpreters.test(name)) {
      const flag = args.findIndex((a) => /^(-[a-zA-Z]*[ce]|--eval|--print)$/.test(a.text));
      const code = [
        ...(flag >= 0 ? [args[flag + 1]?.text ?? ""] : /awk$/.test(name) ? args.map((a) => a.text) : []),
        ...command.extra.map((e) => (e.kind === "doc" ? e.body : e.kind === "here" ? expand(e.parts, s).text : "")),
      ].join("\n");
      if (!/\bgit\b/.test(code)) return null;
      return liveRoot && code.includes(liveRoot) ? DOUBT : doubt(s);
    }
    if (name === "find") {
      for (let k = 0; k < args.length; k++) {
        if (!/^-(exec|ok)(dir)?$/.test(args[k]!.text)) continue;
        let end = k + 1;
        while (end < args.length && args[end]!.text !== ";" && args[end]!.text !== "+") end++;
        if (end === k + 1) continue;
        const inner = copy(s);
        if (args[k]!.text.endsWith("dir")) inner.dirs = union(s.dirs, [null]);
        const reason = call({ words: rest.slice(k + 1, end), extra: [] }, env, inner, at);
        if (reason) return reason;
        k = end;
      }
      return null;
    }
    if (wrappers.test(name)) {
      const inner = copy(s);
      const passed = new Map(env);
      for (let k = 0; k < args.length; k++) {
        const a = args[k]!;
        const moved = a.text.match(/^--chdir=/);
        if (name === "env" && (a.text === "-C" || a.text === "--chdir" || moved)) {
          const value = moved ? (a.value?.slice(moved[0].length) ?? null) : (args[k + 1]?.value ?? null);
          inner.dirs = union(inner.dirs.map((d) => joined(d, value)), []);
          if (!moved) k++;
          continue;
        }
        if (name === "env" && (a.text === "-S" || a.text === "--split-string")) return script(args[k + 1]?.text ?? "", inner);
        const set = assigned(rest[k]!);
        if (set) { passed.set(set.name, expand(set.value, s).value); continue; }
        const word = a.value === null ? a.text : baseName(a.value);
        const runs = a.value === null ? /git/i.test(a.text) : word === "git" || shells.test(word) || interpreters.test(word) || word === "eval";
        if (!runs) continue;
        return call({ words: rest.slice(k), extra: command.extra }, passed, inner, at);
      }
    }
    return null;
  };

  const exec = (command: Command, s: Shell, before: string, after: string, depth: number): string | null => {
    const inner = (tokens: ShellToken[]): string | null => (depth > 8 ? doubt(s) : run(tokens, copy(s), depth + 1));
    const substitutions = (parts: ShellPart[]): ShellToken[][] =>
      parts.flatMap((p) => (p.kind === "sub" ? [p.tokens] : p.kind === "odd" ? p.subs : []));
    const nested = [
      ...command.words.flatMap(substitutions),
      ...command.extra.flatMap((e) => (e.kind === "doc" ? e.subs : e.kind === "here" || e.kind === "target" ? substitutions(e.parts) : [])),
    ];
    for (const tokens of nested) {
      const reason = inner(tokens);
      if (reason) return reason;
    }
    let words = command.words;
    let branch = false;
    while (words.length) {
      const only = words[0]!.length === 1 && words[0]![0]!.kind === "lit" ? (words[0]![0] as { text: string }).text : "";
      if (!/^(if|then|elif|else|fi|while|until|do|done|!|time|\{|\}|coproc)$/.test(only)) break;
      if (/^(then|elif|else|do)$/.test(only)) branch = true;
      words = words.slice(1);
    }
    if (words.length && expand(words[0]!, s).text === "for") {
      if (words[1]) s.variables.set(expand(words[1], s).text, null);
      return null;
    }
    const env = new Map(s.env);
    let k = 0;
    const sets: { name: string; value: string | null }[] = [];
    for (; k < words.length; k++) {
      const set = assigned(words[k]!);
      if (!set) break;
      const { value } = expand(set.value, s);
      sets.push({ name: set.name, value });
      env.set(set.name, value);
    }
    if (k >= words.length) {
      // An assignment that may not happen leaves the value unknown.
      for (const set of sets) s.variables.set(set.name, branch || before === "&&" || before === "||" ? null : set.value);
      return null;
    }
    return call({ words: words.slice(k), extra: command.extra }, env, s, { before, after, branch, depth });
  };

  const run = (tokens: ShellToken[], s: Shell, depth: number): string | null => {
    const outer: Shell[] = [];
    let command: Command = { words: [], extra: [] };
    let before = "";
    for (let i = 0; i <= tokens.length; i++) {
      const token = tokens[i];
      if (token && token.kind !== "op") {
        if (token.kind === "word") command.words.push(token.parts);
        else command.extra.push(token);
        continue;
      }
      const op = token ? token.op : "";
      if (command.words.length || command.extra.length) {
        const reason = exec(command, s, before, op, depth);
        if (reason) return reason;
        command = { words: [], extra: [] };
      }
      if (op === "(") {
        outer.push(s);
        s = copy(s);
      } else if (op === ")" && outer.length) {
        s = outer.pop()!;
      } else if (op === ";" || op === "\n" || op === "||" || op === "&" || op === ";;") {
        s.dirs = union(s.dirs, s.back);
        s.back = [];
      }
      before = op;
    }
    return null;
  };

  const variables = new Map<string, string | null>([["HOME", home], ["PWD", input.cwd], ["TMPDIR", process.env.TMPDIR || "/tmp"]]);
  return run(lex(input.command), { dirs: [input.cwd], back: [], stack: [], variables, env: new Map() }, 0);
}

/** The hook script: reads the hook JSON, exits 2 to refuse. */
export function liveCheckoutGuardSource(liveRoot: string = PRODUCTION_CHECKOUT_ROOT ?? ""): string {
  return `
const lex = ${lexShell.toString()};
const disk = ${nodeDisk.toString()};
const placeOf = ${livePlace.toString()};
const evaluateWrite = ${evaluateFileWrite.toString()};
const evaluate = ${evaluateBranchChange.toString()};
const { spawnSync } = await import("node:child_process");
const place = placeOf(disk(await import("node:fs")));
const liveRoot = ${JSON.stringify(liveRoot)};
const data = JSON.parse(await Bun.stdin.text());
const cwd = String(data?.cwd ?? process.cwd());
const fileTool = ${JSON.stringify(FILE_TOOLS)}.includes(data?.tool_name);
const reason = fileTool
  ? evaluateWrite({ path: data?.tool_input?.file_path ?? data?.tool_input?.notebook_path, cwd, liveRoot }, place)
  : evaluate(
    { command: String(data?.tool_input?.command ?? ""), cwd, liveRoot },
    (dir, args) => {
      const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
      return r.status === 0 ? r.stdout : null;
    },
    { lex, place },
  );
if (reason) { console.error(reason); process.exit(2); }
`;
}

/**
 * The hook command. Forward slashes and single quotes: the CLI runs it in a
 * POSIX shell, Git Bash on Windows. The CLI lets the tool run on any exit but 2,
 * so every other failure (no bun, a broken script, a signal) becomes 2.
 */
export function liveCheckoutGuardCommand(scriptPath: string): string {
  const quoted = (p: string): string => `'${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`;
  // The bun running this server when it is one: a hook shell may not have it in PATH.
  const bun = /(^|[\\/])bun(\.exe)?$/i.test(process.execPath) ? quoted(process.execPath) : "bun";
  return `${bun} ${quoted(scriptPath)}; s=$?; case $s in 0|2) exit $s;; esac; `
    + "echo 'Refused: the live checkout guard did not run, so this call is refused to board agents.' >&2; exit 2";
}

export function liveCheckoutGuardSettings(scriptPath: string) {
  return {
    hooks: {
      PreToolUse: [{
        matcher: ["Bash", ...FILE_TOOLS].join("|"),
        hooks: [{ type: "command" as const, command: liveCheckoutGuardCommand(scriptPath) }],
      }],
    },
  };
}
