/**
 * THE BOARD WRITES THE TRAILER WHEN THE BRANCH ITSELF SAYS WHICH ONE (spec-flow D24).
 *
 * A node or cloud run is checked for D24 only once its branch is planted here,
 * so every refusal costs a whole round of agent and CI for one line: between
 * 24/12 and 26/12/2026 more than 62 cards came back for it, although the
 * kickoff asks for the trailer. When the branch touches exactly ONE requirement
 * or change there is nothing to ask: the board adds an empty commit declaring it.
 *
 * "Touches" means the branch changed the text of a `### Requirement:` section,
 * or a file of an `openspec/changes/<name>/` folder. On the 300 commits of main
 * before 26/12 this matched the trailer later written in 107 of the 114 single
 * answers, 5 misses being the board's own `_` folder, skipped here. A test's
 * `@covers` tag missed 13 times in 45: it is only listed to the agent, never
 * declared, because a false link is worse than a missing one.
 */
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { runGit } from "../../scripts/lib/git/run-git";
import { defaultBase, workRefRefusalForBranch, type WorkRefDeps } from "./work-ref-gate";

const REQUIREMENT = /^###\s+Requirement:\s*([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+[a-z]?)/;
const ID = /\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+[a-z]?\b/g;
const MAX_HINTS = 10;

const git = (repo: string, args: string[], identity = false) => runGit(repo, args, { timeoutMs: SPAWN_TIMEOUT.query, identity });

/** Every requirement section of the text, blank lines dropped so a neighbour appended below changes nothing. */
function addSections(into: Map<string, string>, text: string): void {
  let id: string | null = null;
  for (const line of text.split("\n")) {
    const head = REQUIREMENT.exec(line);
    if (head) id = head[1]!;
    else if (/^#{1,3}\s/.test(line)) id = null;
    if (id && line.trim()) into.set(id, `${into.get(id) ?? ""}${line.trim()}\n`);
  }
}

/** `candidates` are the trailers the branch speaks for; `hints` the `@covers` tags of its tests. */
async function touched(repo: string, branch: string): Promise<{ candidates: string[]; hints: string[] }> {
  const none = { candidates: [], hints: [] };
  // A stale main would count main's own changes as the branch's: fetch first, compare against what is here if it fails.
  await runGit(repo, ["fetch", "--quiet", "origin", "main"], { timeoutMs: SPAWN_TIMEOUT.write });
  const base = await defaultBase(repo);
  if (!base) return none;
  const fork = await git(repo, ["merge-base", base, branch]);
  const diff = await git(repo, ["diff", "--name-only", "--no-renames", `${base}...${branch}`]);
  if (fork.code !== 0 || diff.code !== 0) return none;
  const read = async (ref: string, path: string) => (await git(repo, ["show", `${ref}:${path}`])).stdout;
  // Read across all the files at once: a requirement moved to its own file is not a changed one.
  const before = new Map<string, string>();
  const after = new Map<string, string>();
  const changes = new Set<string>();
  const hints = new Set<string>();
  for (const path of diff.stdout.split("\n").filter(Boolean)) {
    if (path.startsWith("openspec/specs/") && path.endsWith(".md")) {
      addSections(before, await read(fork.stdout.trim(), path));
      addSections(after, await read(branch, path));
    }
    const change = /^openspec\/changes\/([^/]+)\//.exec(path)?.[1];
    // `_` folders are written by the board itself (the visual proof), and an archived change is not this work.
    if (change && change !== "archive" && !change.startsWith("_")) changes.add(change);
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(path)) {
      for (const tag of (await read(branch, path)).matchAll(/@covers[ \t]+([^\n*]+)/g)) {
        for (const id of tag[1]!.match(ID) ?? []) hints.add(id);
      }
    }
  }
  const candidates = [...after].filter(([id, text]) => before.get(id) !== text).map(([id]) => `Req: ${id}`).sort();
  for (const name of [...changes].sort()) {
    if ((await git(repo, ["cat-file", "-e", `${branch}:openspec/changes/${name}`])).code === 0) candidates.push(`Change: ${name}`);
  }
  return { candidates, hints: [...hints].sort().slice(0, MAX_HINTS) };
}

/** An empty commit with the trailer on top of the branch, kept only when `check-work-ref` turns green on it. */
async function declare(repo: string, branch: string, trailer: string, deps: WorkRefDeps): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const tip = (await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim();
  if (!tip) return null;
  const made = await git(repo, ["commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "chore: declare the requirement this branch changes", "-m", trailer], true);
  const commit = made.stdout.trim();
  if (made.code !== 0 || !commit) return null;
  if (await workRefRefusalForBranch(repo, commit, deps)) return null;
  // `tip` as the expected old value: a branch moved meanwhile is left as it is.
  const moved = await git(repo, ["update-ref", ref, commit, tip]);
  return moved.code === 0 ? commit : null;
}

/**
 * The D24 door of a planted branch: null = nothing to say, `{ tip }` = the board
 * declared the trailer and the delivery goes on from that commit, a string = the
 * refusal for the agent, with what the branch touches.
 */
export async function workRefOrDeclare(repoPath: string, branch: string, deps: WorkRefDeps = {}): Promise<string | { tip: string } | null> {
  const refusal = await workRefRefusalForBranch(repoPath, branch, deps);
  if (!refusal) return null;
  const { candidates, hints } = await touched(repoPath, branch);
  if (candidates.length === 1) {
    const tip = await declare(repoPath, branch, candidates[0]!, deps);
    if (tip) {
      console.log(`[work-ref-gate] ${branch}: declared \`${candidates[0]}\` on ${tip.slice(0, 8)}, the only one the branch touches`);
      return { tip };
    }
  }
  const found = candidates.length
    ? `\nYour branch touches: ${candidates.join(", ")}. The board declares it by itself only when there is exactly one and nothing else is wrong: name the ones this work is about.`
    : hints.length
      ? `\nYour branch changes no requirement and no change folder. The tests you touched say @covers ${hints.join(", ")}: name the one this work is about, if one is.`
      : "";
  return `${refusal}${found}`;
}
