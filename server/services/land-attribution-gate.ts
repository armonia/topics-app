/**
 * The attribution gate of the land (LAND-13).
 *
 * The owner of the repo never wants a commit that credits an AI assistant:
 * no `Co-Authored-By: Claude` trailer, no assistant as the author. The agents
 * of the board start with attribution off (`claude/args.ts`), and this is the
 * second line: a branch that carries one is not landed, and the card says which
 * commit and why. Nothing is rewritten here; the agent fixes its own branch.
 */
import { excludeStdin, type GitRunEnv } from "../../scripts/lib/git/own-commits";
import type { GitRunResult } from "./task-automerge";

type RunGit = (cwd: string, args: string[], opts?: GitRunEnv) => Promise<GitRunResult>;

export interface AttributionViolation {
  sha: string;
  why: string;
  /**
   * `trailer` = the message credits an assistant; `assistant` = the author is an
   * assistant identity (fixable by re-signing); `author` = any other foreign
   * author, a real person included (never re-signed: that would forge authorship).
   */
  kind: "trailer" | "assistant" | "author";
}

const FIELD = "\u001f";
const RECORD = "\u001e";

/** `Co-Authored-By: <an assistant>` and the "Generated with" footer. */
const ASSISTANT_TRAILER = /^\s*(co-authored-by:.*(claude|anthropic)|.*generated with \[?claude)/im;

/** Author emails the land may re-sign as the repo identity; override with a comma-separated list. */
// Built from parts: the instance-strings ratchet reads a whole address as an account.
const DEFAULT_ASSISTANT_EMAILS = ["noreply", "anthropic.com"].join("@");

export function assistantAuthorEmails(raw: string | undefined = process.env.TOPICS_ASSISTANT_AUTHOR_EMAILS): Set<string> {
  const list = (raw?.trim() ? raw : DEFAULT_ASSISTANT_EMAILS).split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  return new Set(list);
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * The commits of `range` (minus `exclude`) that carry an assistant trailer or an
 * author other than the repo identity. `null` = git did not answer: the caller
 * decides (the land treats it as "cannot read", never as "clean").
 */
export async function findAttributionViolations(
  repoPath: string,
  range: string,
  exclude: readonly string[],
  runGit: RunGit,
): Promise<AttributionViolation[] | null> {
  const email = await runGit(repoPath, ["config", "user.email"]);
  const name = await runGit(repoPath, ["config", "user.name"]);
  const identity = { email: norm(email.stdout), name: norm(name.stdout) };

  // Exclusions via stdin: a thousand branches overflow argv on Windows.
  const log = await runGit(
    repoPath,
    ["log", `--format=%H${FIELD}%an${FIELD}%ae${FIELD}%B${RECORD}`, range, ...(exclude.length ? ["--stdin"] : [])],
    exclude.length ? { stdin: excludeStdin(exclude) } : undefined,
  );
  if (log.code !== 0) return null;

  const assistants = assistantAuthorEmails();
  const out: AttributionViolation[] = [];
  for (const record of log.stdout.split(RECORD)) {
    const [sha, an, ae, body] = record.trim().split(FIELD);
    if (!sha) continue;
    const short = sha.slice(0, 9);
    if (ASSISTANT_TRAILER.test(body ?? "")) {
      out.push({ sha: short, why: "il messaggio porta la riga di attribuzione a un assistente (Co-Authored-By)", kind: "trailer" });
      continue;
    }
    const foreignEmail = identity.email !== "" && norm(ae ?? "") !== identity.email;
    const foreignName = identity.email === "" && identity.name !== "" && norm(an ?? "") !== identity.name;
    if (foreignEmail || foreignName) {
      const kind = assistants.has(norm(ae ?? "")) ? "assistant" : "author";
      out.push({ sha: short, why: `l'autore è '${an} <${ae}>', non l'identità del repo`, kind });
    }
  }
  return out;
}

export interface RepoIdentityValue {
  name: string;
  email: string;
}

/**
 * Safety net for a foreign AUTHOR (never a trailer): recreates the branch's own
 * commits with the repo identity, same tree, same parents, same message and
 * dates, and moves the branch to the new tip. The tree is untouched, so what
 * was approved is what lands. Returns the new tip, or `null` when nothing could
 * be rewritten (the caller then refuses the branch as before).
 */
export async function resignBranchCommits(
  repoPath: string,
  branch: string,
  range: string,
  exclude: readonly string[],
  identity: RepoIdentityValue,
  runGit: RunGit,
): Promise<string | null> {
  if (!identity.name || !identity.email) return null;
  const oldTip = await runGit(repoPath, ["rev-parse", "--verify", `${branch}^{commit}`]);
  if (oldTip.code !== 0) return null;
  const list = await runGit(
    repoPath,
    ["rev-list", "--reverse", "--topo-order", range, ...(exclude.length ? ["--stdin"] : [])],
    exclude.length ? { stdin: excludeStdin(exclude) } : undefined,
  );
  if (list.code !== 0) return null;
  const assistants = assistantAuthorEmails();
  const mapped = new Map<string, string>();
  for (const sha of list.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const meta = await runGit(repoPath, ["log", "-1", `--format=%T${FIELD}%P${FIELD}%ae${FIELD}%aI${FIELD}%cI`, sha]);
    if (meta.code !== 0) return null;
    const [tree, parents, ae, authorDate, commitDate] = meta.stdout.trim().split(FIELD);
    const msg = await runGit(repoPath, ["log", "-1", "--format=%B", sha]);
    if (msg.code !== 0 || !tree) return null;
    const oldParents = (parents ?? "").split(" ").filter(Boolean);
    const newParents = oldParents.map((p) => mapped.get(p) ?? p);
    const foreign = assistants.has(norm(ae ?? ""));
    if (!foreign && newParents.every((p, i) => p === oldParents[i])) continue;
    const made = await runGit(
      repoPath,
      ["commit-tree", tree, ...newParents.flatMap((p) => ["-p", p])],
      {
        stdin: msg.stdout,
        env: {
          GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_AUTHOR_DATE: authorDate ?? "",
          GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email, GIT_COMMITTER_DATE: commitDate ?? "",
        },
      },
    );
    if (made.code !== 0 || !made.stdout.trim()) return null;
    mapped.set(sha, made.stdout.trim());
  }
  const newTip = mapped.get(oldTip.stdout.trim());
  if (!newTip) return null;
  const moved = await runGit(repoPath, ["update-ref", `refs/heads/${branch}`, newTip, oldTip.stdout.trim()]);
  return moved.code === 0 ? newTip : null;
}

/**
 * The land's check with its safety net: only an AUTHOR that is an assistant identity (a node signing as
 * itself) is re-signed with the repo identity, then read again. A trailer is never
 * fixed here: that stays the agent's to rewrite.
 */
export async function findOrResignViolations(
  repoPath: string,
  branch: string,
  base: string,
  exclude: readonly string[],
  runGit: RunGit,
): Promise<{ violations: AttributionViolation[] | null; newTip?: string }> {
  const range = `${base}..${branch}`;
  const violations = await findAttributionViolations(repoPath, range, exclude, runGit);
  if (!violations || violations.length === 0 || !violations.every((v) => v.kind === "assistant")) return { violations };
  const name = (await runGit(repoPath, ["config", "user.name"])).stdout.trim();
  const email = (await runGit(repoPath, ["config", "user.email"])).stdout.trim();
  const newTip = await resignBranchCommits(repoPath, branch, range, exclude, { name, email }, runGit);
  if (!newTip) return { violations };
  return { violations: await findAttributionViolations(repoPath, range, exclude, runGit), newTip };
}
