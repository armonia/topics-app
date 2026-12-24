/**
 * A DELIVERY WITH NO COMMIT: what closes it (KANBAN-RECON-01). Two proofs only:
 * the agent's own words carry one (`judgeNoCode`), or name a card of the same
 * board that already did the work and is done (a done card with no commit
 * proves nothing by itself). Never while any commit of the
 * card's branches is outside main, and never over a person.
 */
import { effectiveOwners } from "../../shared/step-owners";
import { earlierBranchesOf } from "./approve-delivery-guard";
import { judgeNoCode } from "./scheduled-review-nocode";
import { threadLinesOf } from "./scheduled-review-sense";
import { known, unknown, type Fact, type NoCodeFact } from "./reconciler/types";
import type { Task, TaskService } from "./tasks";

export interface NoCodeDeps {
  svc: Pick<TaskService, "get" | "list">;
  repoOf(task: Task): Promise<string | null>;
  onMain(repoPath: string, commit: string): Promise<boolean | null>;
  /** A commit of the branch (or `commit`) that is not on main; null = none, undefined = cannot tell. */
  outsideMain(repoPath: string, branch: string, commit: string | null): Promise<string | null | undefined>;
}

/** The agent saying its card repeats another one, by id. */
const DUPLICATE_OF = /^[\s*_>#-]*(?:(?:(?:this|questa)(?:\s+(?:card|consegna|delivery))?|card|la\s+card)\s+)?(?:(?:è|e'|is|it['’]s|it\s+is)\s+)?(?:(?:un|il|an?|the)\s+)?(?:doppione|duplicat[oa]|duplicate)\s+(?:di|della|del|of)\s+(?:(?:la\s+)?card\s+)?`?([0-9a-f]{8}(?:-[0-9a-f]{4}){0,3}(?:-[0-9a-f]{12})?)/i; // allow-italian: matches the agent's words
const ON_DUPLICATES = /doppion|duplicat/i; // allow-italian: matches the agent's words
/** A denial, a doubt or a second thought, wherever it stands in the message: one of them and a person decides. */
const TAKES_BACK = /(?:(?<![\p{L}\p{N}])(?:non|not|no|n[eé]|nemmeno|neanche|neppure|never|cannot|nessun[oa]?|ma|però|tuttavia|invece|anzi|but|however|although|though|instead|actually|forse|credo|penso|probabilmente|sembra(?:va)?|pare(?:va)?|maybe|perhaps|probably|might|seems?|seemed|esclud\p{L}*|smentisc\p{L}*|sbagliat\p{L}*|falso|wrong|mistaken)(?![\p{L}\p{N}])|n['’]t(?!\p{L}))/iu; // allow-italian: matches the agent's words

/** The card the agent's latest message on the subject calls this one a copy of: said outright, and taken back nowhere in it. */
function duplicateSaid(agentLines: string[]): string | undefined {
  const content = agentLines.findLast((line) => ON_DUPLICATES.test(line));
  if (!content || TAKES_BACK.test(content)) return undefined;
  for (const sentence of content.match(/[^.!?;\n]+[.!?;]?/g) ?? []) {
    const id = sentence.endsWith("?") ? undefined : DUPLICATE_OF.exec(sentence)?.[1];
    if (id) return id;
  }
  return undefined;
}

const person = (why: string): Fact<NoCodeFact> => known({ verdict: "person", why });

async function outsideCheck(t: Task, deps: NoCodeDeps): Promise<Fact<NoCodeFact> | null> {
  const branches = [t.deliveryBranch, ...earlierBranchesOf(t)].filter((b): b is string => !!b?.trim());
  if (!branches.length) return null;
  const repo = await deps.repoOf(t);
  if (!repo) return unknown("the card's repository was not found");
  for (const branch of branches) {
    const outside = await deps.outsideMain(repo, branch, branch === t.deliveryBranch ? (t.priorCommit ?? null) : null);
    if (outside === undefined) return unknown("cannot tell whether the whole branch is on main");
    if (outside) return person(`the branch also has commit ${outside.slice(0, 10)}, which is not on main`);
  }
  return null;
}

async function duplicateOf(t: Task, id: string, proof: string | null, deps: NoCodeDeps): Promise<Fact<NoCodeFact>> {
  const short = id.slice(0, 8);
  const twin = (["done", "review", "in_progress", "todo", "backlog"] as const)
    .flatMap((status) => deps.svc.list({ scope: "project", projectId: t.projectId, rootsOnly: true, status }))
    .find((c) => c.id !== t.id && c.id.startsWith(id.toLowerCase()));
  if (!twin) return person(`said to duplicate card ${short}, which is not on this board`);
  const waiting = known<NoCodeFact>({ verdict: "wait", why: `duplicate of card ${short}, which is not done on main yet` });
  if (twin.status !== "done") return waiting;
  if (!twin.deliveryCommit) {
    if (!proof) return person(`said to duplicate card ${short}, which is done with no commit: a person closes it`);
  } else {
    const repo = await deps.repoOf(twin);
    const landed = repo ? await deps.onMain(repo, twin.deliveryCommit) : null;
    if (landed === null) return unknown(`cannot tell whether card ${short} is on main`);
    if (!landed) return waiting;
  }
  return known({ verdict: "close", why: `duplicate of card ${short}, which is done` });
}

/** A person took the card, or somebody chose a person for a step of it. The merge switch being off is no choice about closing. */
function personChosen(t: Task): boolean {
  if (t.ownership?.hold) return true;
  const o = effectiveOwners({
    board: t.ownership?.board ?? {}, card: t.ownership?.card ?? {},
    autoMergeIntent: t.autoMergeIntent ?? "board", boardAutoMerge: true,
  });
  return o.approval !== "ai" || o.review !== "ai" || o.work !== "ai";
}

export async function readNoCode(cardId: string, deps: NoCodeDeps): Promise<Fact<NoCodeFact>> {
  const got = deps.svc.get(cardId);
  if (!got) return unknown("the card is gone");
  const t = got.task;
  if (t.labels.some((l) => l.label === "visibile")) return person("the delivery is to be looked at: a person closes it");
  if (t.autoMergeIntent === "no" || personChosen(t)) return person("this card waits for a person's approval");
  if ((t.deliveryUncommittedFiles ?? 0) > 0) return person("files were left uncommitted in the card's folder");

  const thread = threadLinesOf(got.comments);
  const verdict = judgeNoCode({ title: t.text, description: t.description ?? "", humanAsk: t.humanAsk ?? "", thread, reviewAt: t.reviewAt ?? null });
  if (verdict.kind === "person") return person(`delivered without a commit, a person decides: ${verdict.why}`);
  const said = duplicateSaid(thread.filter((l) => l.role === "agent").slice(-3).map((l) => l.content));
  if (!said && verdict.kind !== "close") return person("delivered without a commit and without proof: a person closes it");

  const outside = await outsideCheck(t, deps);
  if (outside) return outside;
  if (said) return duplicateOf(t, said, verdict.kind === "close" ? verdict.proof : null, deps);
  return known({ verdict: "close", why: verdict.kind === "close" ? verdict.proof : "" });
}
