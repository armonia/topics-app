/**
 * git invocations that drop uncommitted or untracked work, read from their
 * arguments: global options (`-C`, `-c`), any option order, long spellings and
 * their abbreviations. The text patterns of `permissions.ts` stay beside this.
 */

/** Global options of git that take the next word as their value. */
const GLOBAL_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
/** Pathspecs that mean "everything". */
const WHOLE_TREE = new Set([".", "./", ":/", ":/.", "*", ":(top)"]);

type Args = { longs: string[]; shorts: string; operands: string[]; dashes: boolean };

/** `values` split into options and operands; `valued` options consume the next word. */
function readArgs(values: (string | null)[], valued: ReadonlySet<string>): Args {
  const out: Args = { longs: [], shorts: "", operands: [], dashes: false };
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined) continue;
    if (!out.dashes && v === "--") { out.dashes = true; continue; }
    if (!out.dashes && v.startsWith("--")) out.longs.push(v.slice(2).split("=")[0]!);
    else if (!out.dashes && v.length > 1 && v.startsWith("-")) out.shorts += v.slice(1);
    else { out.operands.push(v); continue; }
    if (valued.has(v)) i++;
  }
  return out;
}

/** git accepts any unambiguous prefix of a long option; `min` letters keep it unambiguous. */
function hasLong(args: Args, name: string, min: number): boolean {
  return args.longs.some((l) => l.length >= min && name.startsWith(l));
}

/** The index of git's verb in `values`, past the global options; -1 when it cannot be read. */
export function gitVerbIndex(values: (string | null)[]): number {
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined) return -1;
    if (!v.startsWith("-")) return i;
    if (GLOBAL_VALUE_OPTIONS.has(v)) i++;
  }
  return -1;
}

/** The operation `git <values…>` would lose work with, or null. A word that is not literal is null. */
export function gitRefusal(values: (string | null)[]): string | null {
  const at = gitVerbIndex(values);
  if (at < 0) return null;
  const sub = values[at];
  const rest = values.slice(at + 1);
  if (sub === "clean") {
    const args = readArgs(rest, new Set(["-e", "--exclude"]));
    const forced = args.shorts.includes("f") || hasLong(args, "force", 1);
    const dry = args.shorts.includes("n") || hasLong(args, "dry-run", 2);
    return forced && !dry ? "git clean -f" : null;
  }
  if (sub === "reset") return hasLong(readArgs(rest, new Set()), "hard", 2) ? "git reset --hard" : null;
  if (sub === "checkout") {
    const args = readArgs(rest, new Set(["-b", "-B", "--orphan"]));
    if (args.operands.some((o) => WHOLE_TREE.has(o))) return "git checkout -- .";
    // Forced with no `--`: the operand is a branch or a commit, and every local change goes.
    return !args.dashes && (args.shorts.includes("f") || hasLong(args, "force", 1)) ? "git checkout -f" : null;
  }
  if (sub === "switch") {
    const args = readArgs(rest, new Set(["-c", "-C", "--create", "--force-create", "--orphan"]));
    return args.shorts.includes("f") || hasLong(args, "force", 5) || hasLong(args, "discard-changes", 2) ? "git switch --force" : null;
  }
  if (sub === "restore") {
    const args = readArgs(rest, new Set(["-s", "--source"]));
    const indexOnly = (args.shorts.includes("S") || hasLong(args, "staged", 2)) && !(args.shorts.includes("W") || hasLong(args, "worktree", 1));
    return !indexOnly && args.operands.some((o) => WHOLE_TREE.has(o)) ? "git restore ." : null;
  }
  if (sub === "stash") {
    const verb = readArgs(rest, new Set()).operands[0];
    return verb === "clear" || verb === "drop" ? `git stash ${verb}` : null;
  }
  return null;
}

/** The folder `git worktree add` creates, as written, or null. */
export function gitWorktreePath(values: (string | null)[]): string | null {
  const at = gitVerbIndex(values);
  if (at < 0 || values[at] !== "worktree" || values[at + 1] !== "add") return null;
  return readArgs(values.slice(at + 2), new Set(["-b", "-B", "--reason"])).operands[0] ?? null;
}

/** A word the shell expands to the whole tree, read as `.`; null for any other. */
export function wholeTreeWord(text: string): string | null {
  return /^(\*|\.\/\*|\$PWD\/?|\$\{PWD\}\/?|\$\(pwd\)\/?)$/.test(text.replaceAll('"', "")) ? "." : null;
}
