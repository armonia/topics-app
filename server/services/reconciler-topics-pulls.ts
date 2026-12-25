/**
 * OPEN PULL REQUESTS NO CARD CARRIES (the "to merge" view). A request opened
 * from a chat has no card, so the board never shows it and nobody merges it:
 * each ready one gets who looks at it and the next step. Read only.
 */
import { judgeRollup } from "./pr-checks-reread";
import type { ReadyPull } from "./reconciler/types";
import type { TaskService } from "./tasks";

export interface OpenPullsDeps {
  svc: Pick<TaskService, "list">;
  repoPath(projectId: string): string | null | undefined;
  run(argv: string[], cwd: string): Promise<{ code: number; out: string; err: string }>;
}

type Listed = {
  number: number; title: string; url: string; headRefName: string; isDraft?: boolean; mergeable?: string;
  reviewDecision?: string; autoMergeRequest?: unknown; author?: { login?: string };
  statusCheckRollup?: Parameters<typeof judgeRollup>[0] | null;
};

const FIELDS = "number,title,url,headRefName,isDraft,mergeable,reviewDecision,autoMergeRequest,author,statusCheckRollup";

export function createOpenPulls(deps: OpenPullsDeps): (projectId: string) => Promise<ReadyPull[] | null> {
  return async (projectId) => {
    const repo = deps.repoPath(projectId);
    if (!repo) return [];
    const origin = await deps.run(["git", "remote", "get-url", "origin"], repo);
    if (origin.code !== 0) return /no such remote/i.test(origin.err) ? [] : null;
    if (!/github\.com/i.test(origin.out)) return [];
    const r = await deps.run(["gh", "pr", "list", "--state", "open", "--limit", "100", "--json", FIELDS], repo);
    if (r.code !== 0) return null;
    // A done or archived card is no longer looked at: only an open one carries its request.
    const open = (["backlog", "todo", "in_progress", "review"] as const)
      .flatMap((status) => deps.svc.list({ scope: "project", projectId, rootsOnly: true, status }));
    const branches = new Set(open.map((t) => t.deliveryBranch).filter(Boolean));
    const carried = (p: Listed) => {
      const tag = /\(card ([0-9a-f]{8})\)/i.exec(p.title)?.[1]?.toLowerCase();
      return branches.has(p.headRefName) || (!!tag && open.some((t) => t.id.startsWith(tag)));
    };
    return (JSON.parse(r.out) as Listed[])
      .filter((p) => !p.isDraft && !p.autoMergeRequest && p.mergeable === "MERGEABLE" && judgeRollup(p.statusCheckRollup ?? []).kind === "green" && !carried(p))
      .map((p) => ({
        number: p.number,
        title: p.title,
        url: p.url,
        owner: p.author?.login ?? "?",
        next: p.reviewDecision === "APPROVED" ? "merge" : p.reviewDecision === "CHANGES_REQUESTED" ? "fix_review" : "review",
      }));
  };
}
