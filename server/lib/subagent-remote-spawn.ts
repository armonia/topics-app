/**
 * THE ANDATA LEG of a `spawn_agent` child going to a paired node (SUBAGENT-28:
 * wiring, not a new idea). Every step here is someone else's pure function —
 * `decideRemoteSpawn` (SUBAGENT-25), `snapshotParentAsBundle` (SUBAGENT-26),
 * `pickNodeForChild`/`startRemoteChildRun` (SUBAGENT-27) — this only sequences
 * them and turns "no" at any step into `null`, so the caller's local spawn
 * runs unchanged instead of failing the call. A "no" of one node is not yet a
 * "no": the next free one is asked first.
 */
import { decideRemoteSpawn, type MacOnlyResource } from "./subagent-remote-decision";
import { snapshotParentAsBundle } from "./subagent-bundle";
import { pickNodeForChild, startRemoteChildRun, type ChildNodeCandidate } from "./subagent-remote-run";
import type { CreateRunBody } from "../services/node-client";
import { isPlainBranchName } from "../services/branch-on-origin";
import { longVariantOf, newestOfFamily } from "../../scripts/lib/auth/claude-models";

export interface RemoteChildSpawnInput {
  id: string;
  cwd: string;
  prompt: string;
  name: string;
  model: string | null;
  effort: string | null;
  runtime?: "topics" | "claude-code" | null;
  macOnlyResource?: MacOnlyResource | null;
  macOnlyWord?: string | null;
  machine?: "local" | "node" | null;
  localPlace?: string | null;
  /**
   * `isolation: "worktree"`: the node's checkout is born from this branch of origin, with
   * no snapshot of the parent's work, and the branch comes back to be published.
   */
  isolatedBase?: string | null;
  /** A follow-up: the temporary branch name of the snapshot, since the child's own may exist here. */
  snapshotBranch?: string;
  /** A follow-up: the commit the run starts from, instead of the parent's working tree. */
  startFrom?: string;
  isGitRepo: boolean;
  /** `git remote get-url origin` of `cwd`, or null when the repo has none yet. */
  originUrl: string | null;
  nodes: readonly ChildNodeCandidate[];
  /** Why the parent may not start a child now, asked once a node would take it. Null = it may. */
  refusal?: () => string | null;
  /** Seats as they are now, read again before asking a further node; absent = `nodes`. */
  refreshNodes?: () => readonly ChildNodeCandidate[];
  /** Told why, each time this answers `null`. */
  onStayLocal?: (reason: string) => void;
  /** Called for each node asked, while its run is still starting. */
  holdSeat?: (machineId: string) => void;
  baseUrlOf: (machineId: string) => string | null;
  tokenOf: (machineId: string) => string | null;
  createRun: (input: { baseUrl: string; token: string; body: CreateRunBody }) => Promise<{ runId: string }>;
  /** Override of `MAX_CHILD_BUNDLE_BYTES`, for tests. */
  maxBundleBytes?: number;
  /**
   * The Claude ids the picked node's coding runtimes list (`/api/providers/snapshot` there),
   * null when it cannot be read. Catalogs differ per machine with the CLI installed there
   * (16/11: the cloud node lists `claude-opus-5`, this Mac `claude-opus-5-5`), so an alias
   * is resolved against the node's own list, never this Mac's.
   */
  nodeModels?: (node: { baseUrl: string; token: string }) => Promise<readonly string[] | null>;
}

const MODEL_ALIAS = /^(opus|sonnet|haiku|fable)(\[1m\])?$/i;

/**
 * The model id a node's card accepts for what `spawn_agent` was given. The tool takes the
 * aliases `haiku`, `sonnet`, `opus`, `fable` (with `[1m]`), the node's card wants a full id
 * from its catalog: with `haiku` its dispatcher found no coding agent for the model, failed
 * the launch twice and parked the card, and the child came back lost (16/11, 8 of 8).
 * `undefined` = the node lists no model of that family: it cannot run this child.
 */
export function nodeModelOf(model: string | null, available: readonly string[]): string | null | undefined {
  const m = model ? MODEL_ALIAS.exec(model.trim()) : null;
  if (!m) return model;
  const id = newestOfFamily(m[1]!.toLowerCase(), available);
  if (!id) return undefined;
  return m[2] ? longVariantOf(id, available) : id;
}

export type RemoteChildSpawnResult =
  | { ok: true; machineId: string; runId: string; branch: string }
  | { ok: false; reason: string; status?: number };

/** Prefix of an isolated child's returning branch: what tells the way back to publish it, across restarts. */
export const ISOLATED_CHILD_BRANCH_PREFIX = "topics-child-wt-";

/** Largest parent snapshot a child carries to a node (raw bytes, before base64): 64 MiB. */
export const MAX_CHILD_BUNDLE_BYTES = 64 * 1024 * 1024;

/**
 * Commits of origin's default a child bundle carries along. A node only fetches origin
 * when one of its own cards needs it, so its checkout runs behind main by the merges of
 * the last hours: a bundle cut at the sender's origin/HEAD then lacks its prerequisites
 * and the node refuses it (16/11: every child to the PC). 200 commits of topics-app are
 * a few MB, well under the cap.
 */
export const CHILD_BUNDLE_MARGIN_COMMITS = 200;

/**
 * `nodeModelOf` against the node's own catalog; `undefined` = this node cannot take the
 * child (no model of that family there, or its catalog cannot be read): it stays here,
 * where the alias resolves as it always did, instead of a card the node parks.
 */
async function modelForNode(input: RemoteChildSpawnInput, machineId: string): Promise<string | null | undefined> {
  if (!input.model || !MODEL_ALIAS.test(input.model.trim())) return input.model;
  const baseUrl = input.baseUrlOf(machineId);
  const token = input.tokenOf(machineId);
  if (!baseUrl || !token || !input.nodeModels) return undefined;
  const listed = await input.nodeModels({ baseUrl, token }).catch(() => null);
  return listed ? nodeModelOf(input.model, listed) : undefined;
}

/**
 * A remote child runs as a board card, whose delivery is a short review summary with attachments the
 * parent never receives. The parent reads the card's comments, so the full answer has to be in them.
 */
export const REMOTE_CHILD_ANSWER_RULE = [
  "",
  "",
  "---",
  "Your result goes back to a chat that cannot open attachments, previews or files, and reads only your card comments.",
  "Put the COMPLETE answer (every table, figure and finding the task asks for) as plain text in comment_task comments before you move to review, split over several comments if it is long. Never refer to an attachment or to a 'final message' instead of writing the content. The review summary can stay short.",
].join("\n");

/**
 * `null` means no node takes this spawn (never a candidate, or every free one said
 * no; `onStayLocal` says which): the caller's local path is what runs.
 */
export async function spawnRemoteChild(input: RemoteChildSpawnInput): Promise<RemoteChildSpawnResult | null> {
  const stay = (why: string): null => {
    input.onStayLocal?.(why);
    return null;
  };
  const decision = decideRemoteSpawn({ runtime: input.runtime, isGitRepo: input.isGitRepo, macOnlyResource: input.macOnlyResource, macOnlyWord: input.macOnlyWord, machine: input.machine, localPlace: input.localPlace });
  if (!decision.remote) return stay(decision.reason);
  if (!input.originUrl) return stay("cwd has no git origin, so a node cannot find the project");
  const branch = input.isolatedBase ? `${ISOLATED_CHILD_BRANCH_PREFIX}${input.id}` : `topics-child-${input.id}`;
  if (!isPlainBranchName(branch)) return stay(`"${branch}" is not a plain branch name`);

  const refused = pickNodeForChild(input.nodes) ? input.refusal?.() : null;
  if (refused) return { ok: false, reason: refused, status: 429 };

  const sent = input.snapshotBranch ?? branch;
  const asked = new Set<string>();
  const refusals: string[] = [];
  let unaddressed: string | null = null;
  let bytes: Uint8Array | null = null;
  let nodes = input.nodes;
  for (let node = pickNodeForChild(nodes); node; node = pickNodeForChild(nodes.filter((n) => !asked.has(n.machineId)))) {
    asked.add(node.machineId);
    // Before the first await below: whoever picks next must see this seat taken (SUBAGENT-27).
    input.holdSeat?.(node.machineId);
    const model = await modelForNode(input, node.machineId);
    if (model === undefined) {
      refusals.push(`${node.name} does not list a model for "${input.model}" (or its catalog cannot be read)`);
    } else {
      if (!input.isolatedBase) {
        bytes ??= await snapshotParentAsBundle({ repoPath: input.cwd, snapshotBranch: sent, startFrom: input.startFrom, marginCommits: CHILD_BUNDLE_MARGIN_COMMITS });
        if (!bytes) return stay("the snapshot of the parent's checkout could not be taken");
        // The bundle rides base64 inside one JSON body: an unignored build artefact would make a
        // gigabyte request. Over the cap the child stays here, where it needs no copy at all.
        if (bytes.byteLength > (input.maxBundleBytes ?? MAX_CHILD_BUNDLE_BYTES)) return stay(`the snapshot of the parent's checkout is too large (${bytes.byteLength} bytes)`);
      }
      const body: CreateRunBody = {
        originTaskId: input.id,
        originUrl: input.originUrl,
        text: `${input.prompt}${REMOTE_CHILD_ANSWER_RULE}`,
        description: input.name,
        model,
        effort: input.effort,
        baseBranch: input.isolatedBase || sent,
        ...(bytes ? { branchBundle: Buffer.from(bytes).toString("base64") } : {}),
      };
      try {
        const started = await startRemoteChildRun({ node, body, baseUrlOf: input.baseUrlOf, tokenOf: input.tokenOf, createRun: input.createRun });
        if (started.ok) return { ok: true, machineId: node.machineId, runId: started.runId, branch };
        unaddressed = started.reason;
      } catch (err) {
        // The node said no to this run (it has no checkout of this origin, the bundle does not
        // apply there, or it is down): the next one is asked. Throwing made the route answer 500
        // and the parent's spawn failed outright on the first unknown repo (16/11).
        const why = err instanceof Error ? err.message : String(err);
        console.warn(`[spawn] remote child ${input.id}: ${node.name} refused the run: ${why}`);
        refusals.push(`${node.name} refused the run: ${why}`);
      }
    }
    nodes = input.refreshNodes?.() ?? input.nodes;
  }
  if (refusals.length) return stay(refusals.join("; "));
  if (unaddressed) return { ok: false, reason: unaddressed };
  return stay("no node is online (no paired node with a free seat)");
}
