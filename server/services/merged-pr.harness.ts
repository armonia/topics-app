/** The squash repository of native/ (one copy), plus the two listings the Bun tests ask of it. */
import { squashRepo as repository, type SquashedPr } from "../../native/server-worktrees/merged-pr.harness";
import type { MergedPrLookup } from "./merged-pr-files";
import type { MergedPrIndex } from "./merged-pr-index";

export type { SquashedPr };

export function squashRepo() {
  return {
    // Commits of now, as these tests had them.
    ...repository({}),
    lookupOf(pr: SquashedPr, over: { intoDefault?: boolean } = {}): MergedPrLookup {
      return async () => ({ ok: true, value: [{ number: 5063, state: "MERGED", mergeCommit: pr.mergeCommit, headRefOid: pr.tip, armed: false, dequeued: false, intoDefault: true, ...over }] });
    },
    /** The bulk listing: the pull request of `pr`, under each of `branches`. */
    indexOf(pr: SquashedPr, branches: string[] = [pr.branch]): MergedPrIndex {
      return async () => ({ ok: true, value: new Map(branches.map((b) => [b, [{ number: 5063, state: "MERGED" as const, mergeCommit: pr.mergeCommit, headRefOid: pr.tip, armed: false, dequeued: false, intoDefault: true }]])) });
    },
  };
}

export type SquashRepo = ReturnType<typeof squashRepo>;
