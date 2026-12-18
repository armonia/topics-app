/**
 * THE CARD'S PULL REQUEST, AS GITHUB SEES IT: open and in the merge queue, merged, or neither.
 *
 * Two cards on 18/12 lost a night to a board that did not ask. Card 5f72fa4e (PR #4097) was in the
 * merge queue when the local land declared it failed for a `gates:fast` red measured on a Mac at load
 * 60-100: the card went back to its agent while the queue merged the pull request (0ca07234f8), and it
 * stayed "in progress", land "unlanded", work on main. Card 7a60e80e (PR #4007, second in the queue)
 * had origin/main merged into its branch and pushed (fea626e583): the new head took it out of the queue.
 *
 * So two questions are asked of GitHub before the board touches such a card:
 *   - in the merge queue (`mergeQueueEntry` not null): the merge group decides. No realign, no push,
 *     no local gate, and the land waits;
 *   - MERGED into the default branch: the card is done, whatever column it sits in, and its thread
 *     names the commit on main.
 *
 * The answer has the shape of `gh pr view --json state,mergedAt,mergeQueueEntry,mergeCommit`. The
 * reader asks GraphQL for the same fields of the branch's newest pull request, because a `gh` older
 * than the field (2.89 lists no `mergeQueueEntry`) refuses the `--json` form outright.
 */
import { githubPort, spawnCapped, type Got } from "./ci-evidence";

/** One pull request in the shape `gh pr view --json` prints (GraphQL field names). */
export interface CardPullRequestJson {
  number?: number;
  state?: string;
  mergedAt?: string | null;
  mergeQueueEntry?: { state?: string; position?: number } | null;
  mergeCommit?: { oid?: string } | null;
  /** Present when the GraphQL reader asked it; `gh pr view` without it leaves the base unknown. */
  baseRefName?: string;
}

export interface CardPullRequest {
  number: number | null;
  state: "OPEN" | "CLOSED" | "MERGED";
  mergedAt: string | null;
  /** `mergeQueueEntry` is not null: GitHub's merge group owns the land. */
  inMergeQueue: boolean;
  /** The commit the merge put on the base branch, when merged. */
  mergeCommit: string | null;
  /** The base is the repository's default branch; `null` when the answer did not say. */
  intoDefault: boolean | null;
}

/** Normalizes one answer. `null` = not a pull request (no `state`). */
export function parseCardPullRequest(raw: CardPullRequestJson | null | undefined, defaultBranch?: string | null): CardPullRequest | null {
  if (!raw || typeof raw.state !== "string") return null;
  const state = raw.state === "MERGED" || raw.state === "CLOSED" ? raw.state : "OPEN";
  return {
    number: typeof raw.number === "number" ? raw.number : null,
    state,
    mergedAt: raw.mergedAt ?? null,
    // A merged or closed pull request has left the queue whatever a stale field says.
    inMergeQueue: state === "OPEN" && raw.mergeQueueEntry != null,
    mergeCommit: raw.mergeCommit?.oid?.trim() || null,
    intoDefault: raw.baseRefName && defaultBranch ? raw.baseRefName === defaultBranch : null,
  };
}

/** The merge queue owns this card's land: an open pull request with a `mergeQueueEntry`. */
export function queuedOnGithub(pr: Got<CardPullRequest | null> | null | undefined): pr is { ok: true; value: CardPullRequest } {
  return !!pr && pr.ok && !!pr.value && pr.value.inMergeQueue;
}

/** The pull request is merged into the default branch (or a base nobody named), with a commit to cite. */
export function mergedOnGithub(pr: Got<CardPullRequest | null> | null | undefined): pr is { ok: true; value: CardPullRequest & { mergeCommit: string } } {
  return !!pr && pr.ok && !!pr.value && pr.value.state === "MERGED" && pr.value.intoDefault !== false && !!pr.value.mergeCommit;
}

export type CardPullRequestReader = (cwd: string, branch: string) => Promise<Got<CardPullRequest | null>>;

/**
 * Why the land waits, when GitHub's merge queue holds the branch's pull request; `null` otherwise
 * (no pull request, not queued, or GitHub silent: the land goes on as before). Queued, the merge
 * group decides: no realign merge, whose push would take the PR out of the queue (card 7a60e80e),
 * and no local gate that could send the card back to its agent (card 5f72fa4e, merged anyway).
 */
export async function mergeQueueHold(ask: CardPullRequestReader, repoPath: string, branch: string): Promise<string | null> {
  const pr = await ask(repoPath, branch).catch((e: unknown): Got<CardPullRequest | null> => ({ ok: false, error: String(e) }));
  if (!queuedOnGithub(pr)) return null;
  const which = pr.value.number ? `#${pr.value.number}` : `di '${branch}'`;
  return `PR ${which} nella merge queue di GitHub: decide il gruppo di merge. Niente riallineamento, niente push e nessun cancello locale finché è in coda`;
}

const QUERY = "query($o:String!,$n:String!,$b:String!){repository(owner:$o,name:$n){defaultBranchRef{name} pullRequests(headRefName:$b,first:1,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state mergedAt baseRefName mergeQueueEntry{state position} mergeCommit{oid}}}}}";

/** The newest pull request of `branch` on the checkout's origin. A lookup that fails is `ok: false`, never "no pull request". */
export async function readCardPullRequest(cwd: string, branch: string, run: typeof spawnCapped = spawnCapped): Promise<Got<CardPullRequest | null>> {
  const name = branch.replace(/^origin\//, "").trim();
  if (!name) return { ok: true, value: null };
  const slug = await githubPort().repo(cwd);
  if (!slug.ok) return slug;
  const [owner, repo] = slug.value.split("/");
  const r = await run(["gh", "api", "graphql", "-f", `query=${QUERY}`, "-f", `o=${owner}`, "-f", `n=${repo}`, "-f", `b=${name}`], cwd);
  if (r.code !== 0) return { ok: false, error: `gh api graphql exited ${r.code}: ${(r.err || r.out).trim().slice(0, 300)}` };
  try {
    const parsed = JSON.parse(r.out) as { data?: { repository?: { defaultBranchRef?: { name?: string } | null; pullRequests?: { nodes?: CardPullRequestJson[] } } | null } };
    const nodes = parsed.data?.repository?.pullRequests?.nodes;
    if (!nodes) return { ok: false, error: "gh api graphql: no pull requests in the answer" };
    return { ok: true, value: parseCardPullRequest(nodes[0], parsed.data?.repository?.defaultBranchRef?.name ?? null) };
  } catch (e) {
    return { ok: false, error: `gh api graphql: unreadable answer (${e instanceof Error ? e.message : String(e)})` };
  }
}
