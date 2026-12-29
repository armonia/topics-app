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
import { getDatabase } from "../db";
import type { AppContext } from "../types";
import { isCloudBaseUrl } from "../providers/claude-cloud/node";
import { isGitRepo, runGit } from "../services/turn-checkpoints";
import type { BundleResult, CreateRunBody, NodeRunComment, NodeRunReport } from "../services/node-client";
import { normalizePromptSnippet } from "./claude-subagent-transcript";
import { emitChildResult } from "./subagent-runtime";
import { countRunningRemoteChildren, getSubagent, insertSubagent, markSubagentRemote, runningSubagents, setSubagentState, type SubagentRow } from "./subagent-store";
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
/** How long a node may stay silent before its child is reported lost. */
export const UNREACHABLE_GIVE_UP_MS = 5 * 60_000;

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

/** What the parent reads when a node stayed silent past the give-up window. */
export function unreachableDetail(nodeName: string, silentMs: number, err: unknown, runId: string): string {
  return `the node ${nodeName} has not answered for ${Math.max(1, Math.round(silentMs / 60_000))} min: ${err instanceof Error ? err.message : String(err)} (run ${runId} may still be there)`;
}

export function createRemoteSubagentWiring(ctx: AppContext, road: () => RemoteRoad, unreachableGiveUpMs = UNREACHABLE_GIVE_UP_MS) {
  const settling = new Set<string>();
  // Failed settles in a row per child, in memory: a restart gives each child its tries again,
  // which only costs a few more polls of a run that is already done.
  const misses = new Map<string, number>();
  // First failed read of the run per child; also in memory, so a restart restarts the clock.
  const unreachableSince = new Map<string, number>();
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
    return { remote, stayed };
  }

  async function startOnNode(input: SpawnRemoteChildAttemptInput, holdSeat: (machineId: string) => void): Promise<SpawnRemoteChildAttemptResult | null> {
    const wantsNode = input.machine === "node";
    // An explicit "node" is never answered with a child of this machine: it starts there or says why not.
    const refused = (why: string, status?: number) => ({ ok: false as const, reason: `machine "node" cannot be honoured: ${why}`, status });
    if (input.runtime === "claude-code" && !wantsNode) return null; // decideRemoteSpawn would say the same, skip the git probe
    // An unknown runtime is the local path's 400 (`childRuntimeFor`), never a remote start.
    if (input.runtime !== undefined && input.runtime !== null && input.runtime !== "topics" && input.runtime !== "claude-code") return null;
    const id = randomUUID();
    const { remote, stayed } = await launchOnNode(id, input, holdSeat);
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
          // The node did not answer. A sleeping PC or a reboot is normal, so this waits much longer
          // than a failed fetch, but not forever: a node gone for good would hold a cap seat.
          const since = unreachableSince.get(row.id) ?? Date.now();
          unreachableSince.set(row.id, since);
          if (Date.now() - since >= unreachableGiveUpMs) {
            finish(row, { failed: true, text: "", detail: unreachableDetail(nodeNameOf(row.remoteMachineId), Date.now() - since, err, runId) });
          }
          return;
        }
      }
      unreachableSince.delete(row.id);
      // Every report, not only the last: a child stopped or lost midway has spent too.
      if (report.usage) recordRemoteChildSpend(getDatabase(), row.id, report.usage);
      // "blocked": the node parked the run itself (`task-dispatcher.ts`'s
      // CHIP_BLOCKED) — it will never come back no matter how many more
      // times this polls it.
      const failed = report.status === "backlog" && (report.dispatchState === "failed" || report.dispatchState === "blocked");
      if (report.status !== "review" && !failed) return; // still running
      if (getSubagent(getDatabase(), row.id)?.state !== "running") return; // already settled by another tick
      const lastText = childAnswerOf(report.comments);
      if (failed) {
        finish(row, { failed: true, text: lastText, detail: report.dispatchError || report.reason || "the node parked the run" });
        return;
      }
      let branch = row.branch;
      if (row.branch) {
        const settled = await settleRemoteChildBranch({
          repoPath: row.cwd, branch: row.branch, deliveredBranch: report.deliveryBranch,
          fetchBundle: () => r.fetchBundle({ baseUrl, token, runId }),
          publish: row.branch.startsWith(ISOLATED_CHILD_BRANCH_PREFIX),
        });
        if (!settled.ok) {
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
      finish({ ...row, branch }, { failed: false, text: lastText });
      // The branch is home: the node's card is archived, so its worktree (~0.9 GB with the
      // dependencies) goes with the node's own GC instead of piling up (16/11: 130 of them on
      // the PC, 12 GB, until its disk floor refused every new child). Best effort: the work
      // is already here, a node that does not answer only keeps a stale card.
      if (r.cancelRun) await r.cancelRun({ baseUrl, token, runId }).catch((err: unknown) => {
        console.warn(`[spawn] remote child ${row.id}: run ${runId} not archived on the node: ${err instanceof Error ? err.message : String(err)}`);
      });
    } finally {
      settling.delete(row.id);
    }
  }

  /** One more failed settle for this child; true once it has failed SETTLE_TRIES times in a row. */
  function bumpMiss(id: string): boolean {
    const n = (misses.get(id) ?? 0) + 1;
    misses.set(id, n);
    return n >= SETTLE_TRIES;
  }

  /** Retires the row and tells the parent, the same way a local child's turn ends (`emitChildResult`). */
  function finish(row: SubagentRow, outcome: { failed: boolean; text: string; detail?: string }): void {
    misses.delete(row.id);
    clearRemoteSilent(getDatabase(), row.id);
    setSubagentState(getDatabase(), row.id, outcome.failed ? "lost" : "retired");
    emitChildResult(row.parentSessionKey, {
      status: outcome.failed ? "failed" : "completed",
      partial: false,
      text: outcome.text,
      ...(outcome.failed ? { reason: { code: "api-error" as const, detail: outcome.detail ?? "the remote run failed" } } : {}),
      agentId: row.id, name: row.name, turn: 1, model: row.model, agentType: row.agentType,
      durationMs: null, cwd: row.cwd,
      // A branch that never landed is not handed to the parent as if it existed.
      branch: outcome.failed ? null : row.branch,
    }, null);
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

  return { childNodeCandidates, trySpawnRemote, moveQueued, settleIfDone, startWatch };
}
