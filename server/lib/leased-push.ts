/**
 * A forced push WITH a lease, to the agent's own branch: the one forced push the
 * permission reviewer may judge. It is not allowed here: it only stops being a
 * fixed refusal, and the model decides. Everything that is not proven stays
 * refused, exactly like a push forced without a lease.
 *
 * Proven means all of these, on the command as the shell parses it:
 *   - one push in the line, and next to it only fetch, rebase, merge, add,
 *     commit, a read, or a `cd` to the folder the agent already works in;
 *   - the lease option, and no other forcing or multi-branch option;
 *   - the destination is the branch checked out in the agent's folder, written
 *     out or resolved by git from its upstream, with no `+` and no other name;
 *   - that branch is not main, master or the default branch of the remote.
 *
 * The native engine has no reviewer behind it, so it never asks this file.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { checkedOutBranch } from "./checked-out-branch";
import { lineCommands, usesLongOption } from "./shell-line";
import { isReadOnlyCommand } from "./shell-read-only";

const LEASE = "--force-with-lease";
const PUSH_OPTIONS = new Set([LEASE, "--force-if-includes", "-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose", "--progress"]);
const KEEPS_BRANCH = new Set(["fetch", "rebase", "merge", "add", "commit"]);

function git(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

const samePlace = (a: string, b: string): boolean => {
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
};

/** The checked-out branch and its remote are the same after this git command as before it. */
function keepsBranch([verb, ...args]: string[]): boolean {
  if (!KEEPS_BRANCH.has(verb ?? "")) return false;
  // `rebase -x` and `fetch --upload-pack` or `ext::` run a command, which could switch branch.
  if (usesLongOption(args, ["--exec", "--upload-pack"]) || args.some((a) => a.includes("::"))) return false;
  // It rewrites the upstream, which is where a push with no refspec goes.
  if (verb === "fetch" && usesLongOption(args, ["--set-upstream"])) return false;
  if (verb !== "rebase") return true;
  // `git rebase <base> <branch>` checks that branch out first.
  return !args.some((a) => /^-[a-zA-Z]*x/.test(a)) && !usesLongOption(args, ["--onto"]) && args.filter((a) => !a.startsWith("-")).length <= 1;
}

function harmlessCompanion(words: string[], cwd: string): boolean {
  if (words[0] === "cd") return words.length === 2 && samePlace(resolve(cwd, words[1]!), cwd);
  return (words[0] === "git" && keepsBranch(words.slice(1))) || isReadOnlyCommand(words, { folder: cwd, located: true, fed: true });
}

const pushMode = (cwd: string): string => git(cwd, ["config", "--get", "push.default"]) ?? "simple";

/** Where git itself would push with no refspec, or null when the settings could send more than one branch. */
function upstreamPush(cwd: string): { remote: string; branch: string } | null {
  if (!["simple", "current", "upstream", "tracking"].includes(pushMode(cwd))) return null;
  const ref = git(cwd, ["rev-parse", "--symbolic-full-name", "@{push}"]);
  const m = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref ?? "");
  return m ? { remote: m[1]!, branch: m[2]! } : null;
}

function pushesOwnBranch(args: string[], cwd: string): boolean {
  const branch = checkedOutBranch(cwd);
  if (!branch || branch === "main" || branch === "master") return false;

  const options = args.filter((a) => a.startsWith("-"));
  const lease = options.filter((a) => a === LEASE || a.startsWith(`${LEASE}=`));
  if (lease.length !== 1) return false;
  const leaseRef = lease[0]!.slice(LEASE.length + 1).split(":")[0]!;
  if (leaseRef && leaseRef !== branch) return false;
  if (!options.every((a) => a === lease[0] || PUSH_OPTIONS.has(a))) return false;

  const [remote, refspec, ...more] = args.filter((a) => !a.startsWith("-"));
  if (more.length > 0) return false;
  const target = refspec === undefined ? upstreamPush(cwd) : { remote: remote!, branch };
  if (!target || target.branch !== branch || (remote !== undefined && target.remote !== remote)) return false;
  if (refspec !== undefined) {
    const own = [branch, `refs/heads/${branch}`];
    const [source, destination, ...rest] = refspec.split(":");
    if (rest.length > 0 || !["HEAD", ...own].includes(source!)) return false;
    // With no destination git may send it to the upstream, whatever its name (`push.default=upstream`).
    if (destination === undefined ? !["simple", "current"].includes(pushMode(cwd)) : !own.includes(destination)) return false;
  }

  // A remote by name, whose own settings neither redirect the push nor mirror every branch.
  if (!(git(cwd, ["remote"]) ?? "").split("\n").includes(target.remote)) return false;
  if (git(cwd, ["config", "--get-all", `remote.${target.remote}.push`]) || git(cwd, ["config", "--get", `remote.${target.remote}.mirror`])) return false;
  // `pushurl` and `pushInsteadOf` send the push to another repository than the one the lease was read from.
  const fetchUrl = git(cwd, ["remote", "get-url", "--all", target.remote]);
  if (fetchUrl === null || git(cwd, ["config", "--get-all", `remote.${target.remote}.pushurl`]) || git(cwd, ["remote", "get-url", "--push", "--all", target.remote]) !== fetchUrl) return false;
  // Unknown default branch: it could be this one, so the refusal stays.
  const head = git(cwd, ["symbolic-ref", `refs/remotes/${target.remote}/HEAD`]);
  return head !== null && head !== `refs/remotes/${target.remote}/${branch}`;
}

export function isLeasedPushToOwnBranch(line: string, cwd: string | null | undefined): boolean {
  if (!cwd || !line.includes(LEASE)) return false;
  const lines = lineCommands(line)?.map((command) => command.words);
  if (!lines) return false;
  const pushes = lines.filter((w) => w[0] === "git" && w[1] === "push");
  const others = lines.filter((w) => w[0] !== "git" || w[1] !== "push");
  return pushes.length === 1 && others.every((w) => harmlessCompanion(w, cwd)) && pushesOwnBranch(pushes[0]!.slice(2), cwd);
}
