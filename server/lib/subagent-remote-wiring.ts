/**
 * SUBAGENT-28: the route wiring of SUBAGENT-25/26/27, kept out of
 * `routes/terminal.ts` (already at its own size ceiling — `check-bloat`).
 * Everything each step does is someone else's pure function; this is the
 * sequencing AND the two places a remote child's life touches the route:
 * its spawn and, once the node is done, its settlement.
 */
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getDatabase } from "../../scripts/lib/db/db";
import type { AppContext } from "../types";
import { isCloudBaseUrl } from "../providers/claude-cloud/node";
import { isGitRepo, runGit } from "../services/turn-checkpoints";
import { isNodeError, type BundleResult, type CreateRunBody, type NodeRunComment, type NodeRunReport } from "../services/node-client";
import { normalizePromptSnippet } from "./claude-subagent-transcript";
import { emitChildResult } from "./subagent-runtime";
import {
  clearRemoteSilent, countRunningRemoteChildren, getSubagent, insertSubagent, markRemoteSilent, markSubagentRemote,
  endRemoteRun, remoteMandateOf, resumeRemoteRun, reviveRemoteChild, runningSubagents, setRemoteMandate, SUBAGENT_RESUME_WINDOW_MS, type SubagentRow,
} from "./subagent-store";
import { settleRemoteChildBranch } from "./subagent-remote-return";
import { isChildVoice } from "./subagent-remote-read";
import { pickNodeForChild, type ChildNodeCandidate } from "./subagent-remote-run";
import { ISOLATED_CHILD_BRANCH_PREFIX, spawnRemoteChild } from "./subagent-remote-spawn";
import { moveQueuedChild, queuedNativeChildren } from "./native-subagents";
import { BROWSER_WORK, localPlaceOf, mandateTieOf, readBrowserWords, relativeToCheckout, type MacOnlyResource } from "./subagent-remote-decision";
import { uncarriedMention } from "./subagent-remote-carried";
import { stayLocalMatch } from "../services/stay-local-sweep";
import { PLAYWRIGHT_BROWSERS_TOOL } from "../services/machine-capabilities";
import { recordRemoteChildSpend, spawnCapVerdict } from "./native-subagent-spend";

export interface RemoteRoad {
  baseUrlOf: (machineId: string) => string | null;
  tokenOf: (machineId: string) => string | null;
  readRun: (input: { baseUrl: string; token: string; runId: string }) => Promise<NodeRunReport>;
  /** Archives the run on the node once its branch is home (`DELETE /api/nodes/runs/:id`). */
  cancelRun?: (input: { baseUrl: string; token: string; runId: string }) => Promise<void>;
  createRun: (input: { baseUrl: string; token: string; body: CreateRunBody }) => Promise<{ runId: string }>;
  fetchBundle: (input: { baseUrl: string; token: string; runId: string }) => Promise<BundleResult>;
  codingModels?: (input: { baseUrl: string; token: string }) => Promise<string[]>;
}

export interface SpawnRemoteChildAttemptInput {
  cwd: string;
  prompt: string;
  name: string;
  model: string | null;
  modelSource: string;
  modelNote?: string;
  effort: string | null;
  agentType: string | null;
  /** `body.runtime` as the caller sent it: anything but "topics"/absent stays on the local path, which owns the 400. */
  runtime?: unknown;
  /** The caller's explicit `machine`: "local" pins the child here, "node" gets a node or a refusal. */
  machine?: "local" | "node" | null;
  isolation?: "inherit" | "worktree";
  runtimeReason: "asked" | "default";
  parentSessionKey: string;
  /**
   * Why this machine cannot start the child now (heat, ceiling, cap, memory): only what the
   * MANDATE names of this machine keeps it here, wherever its checkout is (SUBAGENT-42).
   */
  macBlocked?: string | null;
  /** Told why, each time the child stays on this machine. */
  onStayLocal?: (reason: string) => void;
}

/** One watch per process: a second router replaces the first, or two would move the same queued child. */
let stopActiveWatch: (() => void) | null = null;

/** How long a queued child waits before a node that did not take it is asked again. */
export const QUEUED_RETRY_MS = 5 * 60_000;

/** Failed settles in a row (bundle not arriving, adopt refused, node unpaired) before the parent hears "failed": ~1 min at the 5 s watch. */
export const SETTLE_TRIES = 12;
/**
 * The ceiling on a silent node: until then its child is waiting, not failed. A busy, sleeping
 * or rebooting node comes back with the run still there (28/12: two children lost after 5 min
 * on a PC at 100% CPU).
 */
export const UNREACHABLE_GIVE_UP_MS = 24 * 60 * 60_000;
/** How much of an answer a follow-up's new run is told again. */
const CARRIED_ANSWER_CHARS = 8_000;

const JARVIS_WORK = /\bjarvis\b|\bimessage\b|\bwhatsapp\b|\bgmail\b|\bcalendar\b/i;
const SESSION_WORK = /\bsession_(list|read|send)\b|\btopics-term\b|\btmux\b/i;
/**
 * A prompt that needs `gh` itself: reading a PR's CI checks, an issue, a
 * release, a workflow run. Just "CI" or "PR" is too common in an ordinary
 * code-review prompt to mean this; the GitHub CLI's own name or one of its
 * subcommands is the signal (SUBAGENT-28, 19/11: a child collecting CI reds
 * for a PR landed on a node without `gh`'s login and came back with nothing).
 */
const GH_WORK = /\bgh\s+(pr|issue|run|api|release|repo|auth|workflow|check)\b|\bgithub cli\b/i;

/**
 * What only this Mac can hand the child, read off the spawn prompt and profile the same way a card's
 * pin is (`stayLocalMatch`, `stay-local-sweep.ts`), plus the four a child reaches far more often
 * than a card: a browser pane, Jarvis's channels, a live terminal session, and `gh`'s own login
 * (not a card-only credential — it is kept out of the git bundle a child carries, so it is just as
 * missing for a card's run on a node, which today has no detection of its own either). Words, not
 * certainty: a prompt that merely mentions one stays here, which costs a local child, never a
 * broken remote one. `gh` is looked for first: it is the one an explicit "node" does not lift, so
 * another word of the prompt must not hide it. On a full machine the browser words are read more
 * closely (`readBrowserWords`): forbidden and headless ones do not hold.
 */
export function macOnlyMatchOf(prompt: string, agentType: string | null, macFull = false): { resource: MacOnlyResource; word: string } | null {
  const text = `${prompt}\n${agentType ?? ""}`;
  const rules: [MacOnlyResource, RegExp][] = [["gh", GH_WORK], ["browser", BROWSER_WORK], ["jarvis", JARVIS_WORK], ["session", SESSION_WORK]];
  for (const [resource, rule] of rules) {
    const word = macFull && resource === "browser" ? readBrowserWords(text).holds : rule.exec(text)?.[0];
    if (word) return { resource, word };
  }
  const word = stayLocalMatch({ text });
  return word == null ? null : { resource: "macos", word };
}

/**
 * What the child answered, out of the node's card comments: the agent's delivery, else its
 * last word. The node's own services write after it (16/11: the verifier's "preview not
 * attached" note was the last comment, and the parent read that as the child's answer).
 */
export function childAnswerOf(comments: readonly NodeRunComment[]): string {
  const byAgent = comments.filter(isChildVoice);
  const delivery = byAgent.filter((c) => c.kind === "delivery").at(-1);
  if (!delivery) return (byAgent.at(-1) ?? comments.at(-1))?.content ?? "";
  // The card's delivery is a short review summary and the server caps a comment's length, so a child
  // told to give its whole answer writes it in comments before the delivery. Those come first, or the
  // parent would get only the summary and lose the tables and figures it asked for.
  const before = byAgent.filter((c) => c.kind === "comment" && comments.indexOf(c) < comments.indexOf(delivery));
  return [...before, delivery].map((c) => c.content).join("\n\n");
}

export type SpawnRemoteChildAttemptResult =
  | { ok: true; agentId: string; name: string; cwd: string | null; branch: string; machine: string }
  | { ok: false; reason: string; status?: number };

function withAnswer(mandate: string, answer: string): string {
  return `${mandate}\n\nYour answer to it:\n${answer.slice(0, CARRIED_ANSWER_CHARS)}`;
}

/** The node answered and does not know the run: unlike silence, waiting changes nothing. */
function isRunGone(err: unknown): boolean {
  return isNodeError(err) && err.reason === "not_found" && /run not found/i.test(err.message);
}

/** How a report says the run is over: delivered, or parked by the node for good. Null = still at work. */
export function endingOf(report: NodeRunReport): "delivered" | "parked" | null {
  if (report.status === "review") return "delivered";
  // "blocked": the node parked the run itself (`task-dispatcher.ts`'s CHIP_BLOCKED), it never comes back.
  return report.status === "backlog" && (report.dispatchState === "failed" || report.dispatchState === "blocked") ? "parked" : null;
}

/** What `read_agent` and `list_agents` say of a child whose node is silent. */
export function waitingForNode(nodeName: string, since: number, now = Date.now()): string {
  return `waiting for the node ${nodeName}: silent for ${Math.max(0, Math.round((now - since) / 60_000))} min, its run may still be going (given up after ${UNREACHABLE_GIVE_UP_MS / 3_600_000} h)`;
}

/** `note`: what of the earlier run did not come along, said to the parent and to the new run. */
export type FollowUpResult = { ok: true; machine: string; note?: string } | { ok: false; status: number; reason: string };

/** What the parent reads when a node stayed silent past the give-up window. */
export function unreachableDetail(nodeName: string, silentMs: number, err: unknown, runId: string): string {
  return `the node ${nodeName} has not answered for ${Math.max(1, Math.round(silentMs / 60_000))} min: ${err instanceof Error ? err.message : String(err)} (run ${runId} may still be there)`;
}

export function createRemoteSubagentWiring(ctx: AppContext, road: () => RemoteRoad, unreachableGiveUpMs = UNREACHABLE_GIVE_UP_MS) {
  const settling = new Set<string>();
  // Failed settles in a row per child, in memory: a restart gives each child its tries again,
  // which only costs a few more polls of a run that is already done.
  const misses = new Map<string, number>();
  // One follow-up at a time per child: two would start two runs for one row.
  const followingUp = new Set<string>();
  // A branch being planted and adopted, per child: a follow-up reads the tip once it is done.
  const landing = new Map<string, Promise<void>>();
  // Seats of runs still starting, per node: their rows are written only once the node answers,
  // so without this a burst reads the same free seat for every child (SUBAGENT-27).
  const starting = new Map<string, number>();

  function nodeNameOf(machineId: string): string {
    return ctx.machineStore.list().find((m) => m.id === machineId)?.name ?? machineId;
  }

  /** Paired nodes only, online, with a free seat (SUBAGENT-27): never the cloud machine, which has no door for a bare child run. */
  function childNodeCandidates(tool?: string): ChildNodeCandidate[] {
    return ctx.machineStore.list()
      .filter((m) => m.status === "online" && !!m.baseUrl && !isCloudBaseUrl(m.baseUrl))
      .filter((m) => !tool || !!m.capabilities?.tools.includes(tool))
      .map((m) => ({
        machineId: m.id, name: m.name, online: true,
        slots: m.slots ?? 1,
        load: countRunningRemoteChildren(getDatabase(), m.id) + (starting.get(m.id) ?? 0),
      }));
  }

  /** Runs `launch` with the seats it takes held until it is over: by then the row has taken them over. */
  async function withSeats<T>(launch: (holdSeat: (machineId: string) => void) => Promise<T>): Promise<T> {
    const held: string[] = [];
    const holdSeat = (machineId: string) => {
      held.push(machineId);
      starting.set(machineId, (starting.get(machineId) ?? 0) + 1);
    };
    try {
      return await launch(holdSeat);
    } finally {
      for (const machineId of held) starting.set(machineId, starting.get(machineId)! - 1);
    }
  }

  /** `null` = never eligible (`spawnRemoteChild` said no): the caller's local spawn runs unchanged. */
  async function trySpawnRemote(input: SpawnRemoteChildAttemptInput): Promise<SpawnRemoteChildAttemptResult | null> {
    return withSeats((holdSeat) => startOnNode(input, holdSeat));
  }

  /** The branch of origin an isolated child is born from, as this checkout knows it. */
  async function originBaseBranch(cwd: string): Promise<string | null> {
    const head = await runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
    if (head.code === 0 && head.stdout.trim().startsWith("origin/")) return head.stdout.trim().slice("origin/".length);
    for (const name of ["main", "master"]) {
      if ((await runGit(["rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`], cwd)).code === 0) return name;
    }
    return null;
  }

  /** Eligibility and the run on a node, with no row written: a new spawn and a child leaving the line share it. */
  async function launchOnNode(id: string, input: SpawnRemoteChildAttemptInput, holdSeat: (machineId: string) => void) {
    const blocked = !!input.macBlocked;
    const home = homedir();
    // What is SENT to the node: its checkout is a copy, where this machine's paths do not exist.
    const prompt = relativeToCheckout(input.prompt, input.cwd, home);
    const ownCheckout = resolve(import.meta.dir, "../..");
    const dataDirs = [ctx.APP_DATA_DIR, join(home, ".topics")].filter((d): d is string => !!d);
    const scratchDirs = ["/tmp", "/private/tmp", tmpdir()];
    const originCheck = await runGit(["remote", "get-url", "origin"], input.cwd);
    const isolated = input.isolation === "worktree";
    const isolatedBase = isolated ? await originBaseBranch(input.cwd) : null;
    let stayed = "";
    if (isolated && !isolatedBase) {
      stayed = "origin's default branch is unknown in this checkout, so a node has nothing to start the worktree from";
      return { remote: null, stayed };
    }
    // A full machine asks the mandate alone: a path of the checkout does not hold the child when the
    // node's copy has that file, and then the words are read off the text the node will get.
    const uncarried = blocked ? await uncarriedMention({ prompt: input.prompt, cwd: input.cwd, home, isolatedBase }) : null;
    const macOnly = macOnlyMatchOf(blocked ? prompt : input.prompt, input.agentType, blocked);
    // Headless work leaves only for a node that reports Playwright's browsers.
    const headless = blocked && !input.machine ? readBrowserWords(`${prompt}\n${input.agentType ?? ""}`).playwright : null;
    const tool = headless ? PLAYWRIGHT_BROWSERS_TOOL : undefined;
    const candidates = () => childNodeCandidates(tool);
    if (headless && !macOnly && !candidates().length) {
      return { remote: null, stayed: `the prompt says "${headless}" and no paired node online reports Playwright's browsers` };
    }
    const remote = await spawnRemoteChild({
      id, cwd: input.cwd, prompt, name: input.name, model: input.model, effort: input.effort,
      runtime: input.runtime as "topics" | "claude-code" | undefined, isGitRepo: await isGitRepo(input.cwd),
      macOnlyResource: macOnly?.resource, macOnlyWord: macOnly?.word,
      machine: input.machine ?? null,
      localPlace: blocked
        ? uncarried
          ? `the prompt names ${uncarried}, which the node's copy does not have`
          : mandateTieOf(prompt, [ownCheckout, ...dataDirs, ...scratchDirs, home])
        : localPlaceOf({ cwd: input.cwd, prompt: input.prompt, ownCheckout, dataDirs, scratchDirs }),
      isolatedBase,
      originUrl: originCheck.code === 0 && originCheck.stdout ? originCheck.stdout : null,
      nodes: candidates(), refreshNodes: candidates, holdSeat,
      onStayLocal: (why) => { stayed = why; },
      // The parent's spend ceiling holds on the node road as on the local one.
      refusal: () => {
        const v = spawnCapVerdict(getDatabase(), input.parentSessionKey);
        return v.over ? v.detail : null;
      },
      baseUrlOf: road().baseUrlOf, tokenOf: road().tokenOf, createRun: road().createRun, nodeModels: road().codingModels,
    });
    return { remote, stayed, prompt };
  }

  async function startOnNode(input: SpawnRemoteChildAttemptInput, holdSeat: (machineId: string) => void): Promise<SpawnRemoteChildAttemptResult | null> {
    const wantsNode = input.machine === "node";
    // An explicit "node" is never answered with a child of this machine: it starts there or says why not.
    const refused = (why: string, status?: number) => ({ ok: false as const, reason: `machine "node" cannot be honoured: ${why}`, status });
    if (input.runtime === "claude-code" && !wantsNode) return null; // decideRemoteSpawn would say the same, skip the git probe
    // An unknown runtime is the local path's 400 (`childRuntimeFor`), never a remote start.
    if (input.runtime !== undefined && input.runtime !== null && input.runtime !== "topics" && input.runtime !== "claude-code") return null;
    const id = randomUUID();
    const { remote, stayed, prompt } = await launchOnNode(id, input, holdSeat);
    if (!remote) {
      input.onStayLocal?.(stayed);
      return wantsNode ? refused(stayed) : null;
    }
    if (!remote.ok) return remote;
    insertSubagent(getDatabase(), {
      id, parentSessionKey: input.parentSessionKey, name: input.name, model: input.model, agentType: input.agentType,
      effort: input.effort, promptSnippet: normalizePromptSnippet(input.prompt), cwd: input.cwd, branch: remote.branch,
      claudeSessionId: null, createdAt: new Date().toISOString(), runtimeReason: input.runtimeReason,
    });
    markSubagentRemote(getDatabase(), id, { machineId: remote.machineId, runId: remote.runId });
    setRemoteMandate(getDatabase(), id, prompt ?? input.prompt);
    // An isolated child's checkout is on the node: the parent's folder is not its `cwd`.
    return { ok: true, agentId: id, name: input.name, cwd: input.isolation === "worktree" ? null : input.cwd, branch: remote.branch, machine: nodeNameOf(remote.machineId) };
  }

  // A node that refused a queued child is not asked again at every tick.
  const notBefore = new Map<string, number>();
  let movingQueued = false;

  /** A child already in line leaves it for a node with a free seat (SUBAGENT-42). */
  async function moveQueued(): Promise<void> {
    if (movingQueued) return;
    movingQueued = true;
    try {
      for (const { row, prompt } of queuedNativeChildren()) {
        if (!pickNodeForChild(childNodeCandidates())) return;
        if ((notBefore.get(row.id) ?? 0) > Date.now()) continue;
        await withSeats(async (holdSeat) => {
          let runId: { machineId: string; runId: string } | null = null;
          const outcome = await moveQueuedChild(row.id, async () => {
            const { remote } = await launchOnNode(row.id, {
              cwd: row.cwd, prompt, name: row.name, model: row.model, modelSource: "default", effort: row.effort,
              agentType: row.agentType, isolation: row.branch ? "worktree" : "inherit", runtimeReason: "default",
              parentSessionKey: row.parentSessionKey, macBlocked: "the child is waiting its turn here",
            }, holdSeat);
            if (!remote?.ok) return null;
            runId = remote;
            setRemoteMandate(getDatabase(), row.id, prompt);
            return remote;
          });
          if (outcome === "stayed") notBefore.set(row.id, Date.now() + QUEUED_RETRY_MS);
          else if (outcome === "stopped" && runId) await cancelOnNode(runId);
        });
      }
    } finally {
      movingQueued = false;
    }
  }

  async function cancelOnNode({ machineId, runId }: { machineId: string; runId: string }): Promise<void> {
    const r = road();
    const baseUrl = r.baseUrlOf(machineId);
    const token = r.tokenOf(machineId);
    if (r.cancelRun && baseUrl && token) await r.cancelRun({ baseUrl, token, runId }).catch(() => {});
  }

  /**
   * Once the node's run reaches `review`, the branch comes back and adopts
   * into the parent (`subagent-remote-return.ts`), the row retires, and the
   * parent is told the same way a local child's turn ends (`emitChildResult`):
   * `read_agent` AND `wait_agent` both see it, since both read off what this
   * feeds. `prefetched` is the report a caller already paid a network call
   * for (`read_agent`'s own poll of the run); without one this fetches its own.
   */
  async function settleIfDone(row: SubagentRow, prefetched?: NodeRunReport): Promise<void> {
    if (!row.remoteMachineId || !row.remoteRunId || settling.has(row.id)) return;
    settling.add(row.id);
    let landed = () => {};
    try {
      const r = road();
      const baseUrl = r.baseUrlOf(row.remoteMachineId);
      const token = r.tokenOf(row.remoteMachineId);
      // The node was unpaired or lost its token: nothing will ever answer for this run, and a
      // row left `running` holds a seat of the per-parent cap for good.
      if (!baseUrl || !token) {
        if (bumpMiss(row.id)) finish(row, { failed: true, text: "", detail: "the node is no longer paired: its run cannot be read" });
        return;
      }
      const runId = row.remoteRunId;
      let report: NodeRunReport;
      if (prefetched) {
        report = prefetched;
      } else {
        try {
          report = await r.readRun({ baseUrl, token, runId });
        } catch (err) {
          const name = nodeNameOf(row.remoteMachineId);
          if (isRunGone(err)) {
            finish(row, { failed: true, text: "", detail: `the node ${name} no longer has run ${runId}: ${(err as Error).message}` });
            return;
          }
          // Silence is not an end: the row stays `running`, waiting for the node, up to the ceiling.
          const since = markRemoteSilent(getDatabase(), row.id);
          if (Date.now() - since >= unreachableGiveUpMs) {
            finish(row, { failed: true, text: "", detail: unreachableDetail(name, Date.now() - since, err, runId) });
          }
          return;
        }
      }
      clearRemoteSilent(getDatabase(), row.id);
      // Every report, not only the last: a child stopped or lost midway has spent too.
      if (report.usage) recordRemoteChildSpend(getDatabase(), row.id, report.usage, Date.now(), runId);
      const ending = endingOf(report);
      // An archived run that is not over was cut on the node: nobody will ever move its card again.
      const cut = !ending && report.archived === true && report.status !== "done";
      if (!ending && !cut) return; // still running
      const failed = ending !== "delivered";
      // Settled, stopped or followed up while the node was being asked.
      const current = () => {
        const now = getSubagent(getDatabase(), row.id);
        return now?.state === "running" && now.remoteRunId === runId;
      };
      if (!current()) return;
      const lastText = childAnswerOf(report.comments);
      if (failed) {
        const why = cut ? `the run ${runId} was archived on the node before it finished` : report.dispatchError || report.reason || "the node parked the run";
        finish(row, { failed: true, text: lastText, detail: why });
        return;
      }
      let branch = row.branch;
      if (row.branch) {
        const settled = await settleRemoteChildBranch({
          repoPath: row.cwd, branch: row.branch, deliveredBranch: report.deliveryBranch,
          fetchBundle: () => r.fetchBundle({ baseUrl, token, runId }),
          publish: row.branch.startsWith(ISOLATED_CHILD_BRANCH_PREFIX),
          // Checked and claimed in one step: a follow-up that starts from here on waits for the branch.
          stillWanted: () => {
            if (!current()) return false;
            landing.set(row.id, new Promise<void>((ok) => { landed = ok; }));
            return true;
          },
        });
        if (!settled.ok) {
          // A run replaced meanwhile: its failure is not the new run's.
          if (!current()) return;
          // A network hiccup must not lose the child's work: the row stays `running` and the next
          // tick fetches again. Only after SETTLE_TRIES does the parent hear it failed, with the
          // reason and the node's run still there to recover by hand.
          console.warn(`[spawn] remote child ${row.id}: branch not landed: ${settled.reason}`);
          if (bumpMiss(row.id)) {
            finish(row, { failed: true, text: lastText, detail: `the child's branch did not come back: ${settled.reason} (run ${runId} on the node still has it)` });
          }
          return;
        }
        if (settled.noBranch) branch = null;
      }
      if (!finish({ ...row, branch }, { failed: false, text: lastText })) return;
      // The branch is home: the node's card is archived, so its worktree (~0.9 GB with the
      // dependencies) goes with the node's own GC instead of piling up (16/11: 130 of them on
      // the PC, 12 GB, until its disk floor refused every new child). Best effort: the work
      // is already here, a node that does not answer only keeps a stale card.
      if (r.cancelRun) await r.cancelRun({ baseUrl, token, runId }).catch((err: unknown) => {
        console.warn(`[spawn] remote child ${row.id}: run ${runId} not archived on the node: ${err instanceof Error ? err.message : String(err)}`);
      });
    } finally {
      landed();
      landing.delete(row.id);
      settling.delete(row.id);
    }
  }

  /** One more failed settle for this child; true once it has failed SETTLE_TRIES times in a row. */
  function bumpMiss(id: string): boolean {
    const n = (misses.get(id) ?? 0) + 1;
    misses.set(id, n);
    return n >= SETTLE_TRIES;
  }

  /**
   * Retires the row and tells the parent, the same way a local child's turn ends (`emitChildResult`).
   * `row` is as it was when the node was asked: `false` when that run is not the child's to end any more.
   */
  function finish(row: SubagentRow, outcome: { failed: boolean; text: string; detail?: string }): boolean {
    if (!endRemoteRun(getDatabase(), row.id, row.remoteRunId!, outcome.failed ? "lost" : "retired")) return false;
    misses.delete(row.id);
    clearRemoteSilent(getDatabase(), row.id);
    // Each run of a follow-up is a turn of its own: the same number would be dropped as already delivered.
    const turn = (getSubagent(getDatabase(), row.id)?.turnsReported ?? 0) + 1;
    const mandate = remoteMandateOf(getDatabase(), row.id);
    if (!outcome.failed && mandate && outcome.text) {
      setRemoteMandate(getDatabase(), row.id, withAnswer(mandate, outcome.text));
    }
    emitChildResult(row.parentSessionKey, {
      status: outcome.failed ? "failed" : "completed",
      partial: false,
      text: outcome.text,
      ...(outcome.failed ? { reason: { code: "api-error" as const, detail: outcome.detail ?? "the remote run failed" } } : {}),
      agentId: row.id, name: row.name, turn, model: row.model, agentType: row.agentType,
      durationMs: null, cwd: row.cwd,
      // A branch that never landed is not handed to the parent as if it existed.
      branch: outcome.failed ? null : row.branch,
    }, null);
    return true;
  }

  /**
   * A lost child's run may still be going, or its work and its answer may still sit on the node,
   * and replacing the run throws them away. `live`: the run is not over, so it stays the child's.
   * `refused`: there is work and it did not come home, so the old run stays. `unrecovered`:
   * there is nothing that can be brought, and whoever goes on has to be told. `answer`: what
   * the run had written.
   */
  async function recoverLostRun(row: SubagentRow, machineId: string, runId: string): Promise<{ live: true } | { refused: string } | { unrecovered: boolean; answer?: string }> {
    const r = road();
    const baseUrl = r.baseUrlOf(machineId);
    const token = r.tokenOf(machineId);
    // Unpaired: the run cannot be read, and it cannot be cancelled either.
    if (!baseUrl || !token) return { unrecovered: true };
    const kept = (why: string) => ({ refused: `its earlier work did not come back from the node ${nodeNameOf(machineId)}: ${why} (run ${runId} is kept, send again)` });
    try {
      const report = await r.readRun({ baseUrl, token, runId });
      if (!endingOf(report) && !report.archived && report.status !== "done") return { live: true };
      const answer = report.comments.some(isChildVoice) ? childAnswerOf(report.comments) : undefined;
      // A `reason` with no branch: the node holds work it will not hand over as it is.
      if (!row.branch || !report.deliveryBranch) return report.reason ? kept(report.reason) : { unrecovered: true, answer };
      const bundle = await r.fetchBundle({ baseUrl, token, runId });
      if (bundle.empty && bundle.baseSha) return { unrecovered: false, answer };
      const settled = await settleRemoteChildBranch({
        repoPath: row.cwd, branch: row.branch, deliveredBranch: report.deliveryBranch,
        fetchBundle: async () => bundle, publish: row.branch.startsWith(ISOLATED_CHILD_BRANCH_PREFIX),
      });
      return settled.ok ? { unrecovered: false, answer } : kept(settled.reason);
    } catch (err) {
      return isRunGone(err) ? { unrecovered: true } : kept(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * `send_to_agent` on a node child whose run is over. A node run takes no more input, so the
   * follow-up is a NEW run for the same child, told the earlier mandate again and started from
   * the branch the child brought home, when there is one.
   */
  async function followUp(row: SubagentRow, input: string): Promise<FollowUpResult> {
    const no = (status: number, reason: string): FollowUpResult => ({ ok: false, status, reason });
    const { id, remoteMachineId, remoteRunId } = row;
    if (!remoteMachineId || !remoteRunId) return no(409, "the sub-agent does not run on a node");
    if (row.state === "running") return no(409, "it runs on a paired node and cannot take more input mid-run: wait for its result, or stop it first");
    if (row.endedAt && Date.now() - Date.parse(row.endedAt) > SUBAGENT_RESUME_WINDOW_MS) return no(410, `it ended more than 24 hours ago (${row.endedAt}); spawn a new one to continue`);
    if (followingUp.has(id)) return no(409, "it is already being resumed: its result will arrive by itself");
    followingUp.add(id);
    try {
      await landing.get(id);
      const isolated = !!row.branch?.startsWith(ISOLATED_CHILD_BRANCH_PREFIX);
      const recovered = row.state === "lost" ? await recoverLostRun(row, remoteMachineId, remoteRunId) : { unrecovered: false, answer: undefined };
      if ("refused" in recovered) return no(502, recovered.refused);
      if ("live" in recovered) {
        misses.delete(id);
        resumeRemoteRun(getDatabase(), id, remoteRunId);
        return no(409, `its run ${remoteRunId} on the node ${nodeNameOf(remoteMachineId)} is still going: it is waited for again and its result will arrive by itself. Nothing was sent: send again once it has`);
      }
      const lost = recovered.unrecovered
        ? `The work of the earlier run ${remoteRunId} was not recovered: its changes may be missing from this checkout.`
        : undefined;
      // The parent never got it: the run was given up before it could be delivered.
      const answer = recovered.answer ? `What the earlier run ${remoteRunId} had answered:\n${recovered.answer}` : undefined;
      const note = [lost, answer].filter(Boolean).join("\n\n") || undefined;
      const tip = row.branch ? await runGit(["rev-parse", "--verify", "-q", `refs/heads/${row.branch}`], row.cwd) : null;
      const earlier = tip?.code === 0 ? tip.stdout.trim() : null;
      const isolatedBase = isolated ? (earlier ? row.branch : await originBaseBranch(row.cwd)) : null;
      if (isolated && !isolatedBase) return no(502, "origin's default branch is unknown in this checkout, so a node has nothing to start from");
      // A run still alive on the node (a child given up while its node was silent) would be handed back as is.
      await cancelOnNode({ machineId: remoteMachineId, runId: remoteRunId });
      const home = homedir();
      const told = remoteMandateOf(getDatabase(), id) ?? row.promptSnippet ?? "";
      const mandate = recovered.answer ? withAnswer(told, recovered.answer) : told;
      const prompt = `${mandate}\n\n---\nThe run above is over. Follow-up from the parent:\n${relativeToCheckout(input, row.cwd, home)}${lost ? `\n\n${lost}` : ""}`;
      const macOnly = macOnlyMatchOf(input, row.agentType);
      const origin = await runGit(["remote", "get-url", "origin"], row.cwd);
      // The node it ran on first: it has the checkout already.
      const candidates = () => childNodeCandidates().sort((a, b) => Number(b.machineId === remoteMachineId) - Number(a.machineId === remoteMachineId));
      let stayed = "";
      const started = await withSeats(async (holdSeat) => {
        const remote = await spawnRemoteChild({
          id, cwd: row.cwd, prompt, name: row.name, model: row.model, effort: row.effort,
          isGitRepo: await isGitRepo(row.cwd), macOnlyResource: macOnly?.resource, macOnlyWord: macOnly?.word, machine: "node",
          isolatedBase, snapshotBranch: `topics-child-${id}-next-${Date.now()}`, startFrom: earlier ?? undefined,
          originUrl: origin.code === 0 && origin.stdout ? origin.stdout : null,
          nodes: candidates(), refreshNodes: candidates, holdSeat,
          onStayLocal: (why) => { stayed = why; },
          refusal: () => {
            const v = spawnCapVerdict(getDatabase(), row.parentSessionKey);
            return v.over ? v.detail : null;
          },
          baseUrlOf: road().baseUrlOf, tokenOf: road().tokenOf, createRun: road().createRun, nodeModels: road().codingModels,
        });
        // Written while the seat is still held: from here on the row holds it.
        if (remote?.ok) {
          misses.delete(id);
          reviveRemoteChild(getDatabase(), id, { ...remote, priorRunId: remoteRunId });
          setRemoteMandate(getDatabase(), id, prompt);
        }
        return remote;
      });
      if (!started) return no(502, stayed);
      if (!started.ok) return no(started.status ?? 502, started.reason);
      return { ok: true, machine: nodeNameOf(started.machineId), note };
    } finally {
      followingUp.delete(id);
    }
  }

  /**
   * `wait_agent` holds a foreground spawn until its result arrives
   * (`holdForeground`): a remote child's result only exists once `settleIfDone`
   * runs, so without a tick of its own a caller that never polls `read_agent`
   * would wait for nothing until the hold's own deadline.
   */
  function startWatch(intervalMs = 5_000): () => void {
    stopActiveWatch?.();
    const timer = setInterval(() => {
      // A tick that lands while the database is closed (shutdown, or a test that
      // closed it) has nothing to settle: skip it instead of throwing from a timer.
      let rows: ReturnType<typeof runningSubagents>;
      try { rows = runningSubagents(getDatabase()); } catch { return; }
      for (const row of rows) {
        if (row.remoteMachineId && row.remoteRunId) settleIfDone(row).catch(() => {});
      }
      moveQueued().catch((err: unknown) => console.warn(`[spawn] moving a queued child to a node: ${err instanceof Error ? err.message : String(err)}`));
    }, intervalMs);
    timer.unref?.();
    stopActiveWatch = () => clearInterval(timer);
    return stopActiveWatch;
  }

  return { childNodeCandidates, trySpawnRemote, moveQueued, settleIfDone, followUp, startWatch };
}
