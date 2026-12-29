/**
 * task-dispatcher-overflow.ts: moving a waiting card to a seat on another machine.
 * 
 * Origin and branch readiness caches, the per-round overflow clocks, machine load
 * and the reassignment away from a forbidden machine.
 */
import { type Task } from "./tasks";
import { BRANCH_NOWHERE_REASON, carriedBranch } from "./branch-on-origin";
import { nodeBlocked, wakeBreaker, wakeProbe } from "./wake-breaker";
import { setCloudPaceHold, setCloudRefusalHold, setNodeWaking } from "./dispatch-block-signal";
import type { CloudRepoRefusal } from "./task-dispatcher-types";
import { defaultLifecycleHooks } from "./lifecycle-hooks";
import { homedir } from "node:os";
import { createSentLedger, effectiveRequires, requiresWithoutPictures, needsMacBridge, effectiveSlots, machineFitsRequires, machineForbidden, machineLacksModel, machineMute, pickNodeToWake, pinBoundNote, pinBoundReason, macOnlyMatch, pickReassignTarget, reassignNote, OVERFLOW_MAX_PER_ROUND, overflowEligible, overflowNoteImmediate, pickOverflowMachine, textHoldNote, verdictHoldNote, TEXT_HOLD_OPENING, type MacBridgeCheck, type OverflowMachine } from "./dispatch-overflow";
import { picturelessRounds } from "./cloud-visual-proof";
import { isPersonWord } from "./red-bounce";
import { capabilityWaitReason, describeMissing, missingCapabilities } from "./machine-capabilities";
import { providerHold } from "../lib/provider-hold";
import { CLOUD_HOLD_KEY } from "../lib/cloud-weekly-limit";
import type { DispatcherCtx } from "./task-dispatcher-context";
import { createCloudQuotaReader, type CloudQuota } from "./cloud-quota";
import { predictCardMb, workKindOf, STEAL_AFTER_MS, STEAL_SKIP_MS } from "./dispatch-fleet-plan";
import { cardObservedPeakGB } from "../lib/card-memory-peaks";

export function createOverflow(ctx: DispatcherCtx) {
  const { clock, delegatedPolicy, deps, floorBlockSent, inFlight, log, memoryHeldCards, overflowBranch, overflowBranchPending, overflowOrigin, overflowOriginPending, overflowRounds, publishBlocks } = ctx.core;

  const phantomBranches = new Map<string, Set<string>>();
  const cloudQuota = deps.cloudQuota ?? createCloudQuotaReader();

  /**
   * Whether the cloud may be chosen and whether it goes first. The weekly verdict
   * (`cloud-quota.ts`, the threshold of Jarvis' placement) decides: `ok` = first,
   * `over` = never, `unknown` (no verdict, read error) = the previous order on the
   * provider hold alone, so a failed read never strands a card.
   */
  function cloudVerdict(): { cloudCredit: boolean; cloudFirst: boolean } {
    let hold = true;
    try { hold = deps.cloudCredit?.() ?? (!providerHold() && !providerHold(Date.now(), CLOUD_HOLD_KEY)); } catch { hold = false; }
    let quota: CloudQuota = "unknown";
    try { quota = cloudQuota(); } catch { quota = "unknown"; }
    return { cloudCredit: hold && quota !== "over", cloudFirst: hold && quota === "ok" };
  }

  /**
   * A card that runs on ANOTHER machine (a paired node, or the Cloud Claude
   * runtime): `remoteLaunch` takes it over and this Mac spends no process, no
   * worktree and no gigabyte on it. Every gate that measures THIS machine's RAM
   * and CPU (the memory floor, the resources budget, the heavy hold, the ramp)
   * describes nothing about it, so they hold local cards only; a full disk, the
   * spend brakes and the plan window still hold it. The machine must answer at
   * an address, the same population `RUNS_HERE_SQL` leaves out of the census: a
   * stale row of this Mac (one per hostname) has none. An unknown local id or
   * address reads as local: the gates stay on rather than open.
   */
  /**
   * Cards sent to each node since its last RAM/CPU reading: they are not in its
   * free RAM yet, so they spend the step that reading opened (MACHINE-35).
   */
  const { withSent, noteSent } = createSentLedger();
  /** The card's pinned machine declares 0 slots: it takes no new card, pinned ones included. */
  function pinnedMachineDrained(task: Task): boolean {
    if (!task.machineId || !deps.overflowMachines) return false;
    try { return deps.overflowMachines().some((m) => m.id === task.machineId && m.slots === 0); } catch { return false; }
  }
  /**
   * The card's pinned machine already runs as many cards as it has seats: the card
   * stays in Todo and no attempt is spent, instead of being claimed, refused at the
   * node and counted as a failed start. Cards of an unknown machine are not held.
   */
  function pinnedMachineFull(task: Task): boolean {
    if (!task.machineId || !deps.overflowMachines) return false;
    try {
      const m = deps.overflowMachines().find((x) => x.id === task.machineId);
      if (!m || m.slots === undefined) return false;
      const running = deps.svc.countRunningOnMachine(task.machineId, task.id);
      // Zero seats is full too: a node with no fresh reading takes no card, pinned ones included.
      return running >= effectiveSlots(withSent(m), running);
    } catch { return false; }
  }
  /**
   * A Todo card pinned to a machine that cannot run it (zero slots, or offline
   * with no way to wake it) moves to an allowed machine, or back here when none
   * is free, instead of waiting for ever. Delegated and mirror cards are bound
   * to their machine and stay. `true` = the card moved.
   */
  const boundNoted = new Set<string>();
  function owesPictureRound(taskId: string): boolean {
    try { return picturelessRounds(deps.svc.get(taskId)?.comments ?? [], isPersonWord) === 1; } catch { return false; }
  }
  function safePaced(t: Task): boolean {
    try { return deps.cloudPaced?.(t) ?? false; } catch { return false; }
  }
  function reassignFromForbidden(
    t: Task,
    settings: { dispatchModel?: string | null },
  ): boolean {
    if (!t.machineId || !deps.overflowMachines) return false;
    if (delegatedPolicy(t) !== undefined || t.claudeTaskId?.startsWith("node-run:")) return false;
    let machines: OverflowMachine[] = [];
    try { machines = deps.overflowMachines(); } catch (err) { log("reassign: machine list failed", err); return false; }
    const pinned = machines.find((m) => m.id === t.machineId);
    const wantedModel = t.model ?? (settings.dispatchModel && settings.dispatchModel !== "auto" ? settings.dispatchModel : null);
    if (!pinned) return false;
    const now = clock();
    // A machine that returned a card of this project without its branch cannot publish for it.
    const blockedFor = (id: string) => nodeBlocked(id) || publishBlocks.isBlocked(id, t.projectId, now);
    const mute = machineMute(pinned, now);
    // MACHINE-20: a card pinned before it declared what it needs must leave a machine that lacks it.
    // A cloud card sent back for its pictures gets one more round there, to read why (`cloud-visual-proof.ts`).
    const needs = pinned.kind === "cloud" && owesPictureRound(t.id) ? requiresWithoutPictures : effectiveRequires;
    const lacksRequires = !machineFitsRequires(pinned, needs({ ...t, description: t.description ?? t.descriptionPreview }));
    if (!(machineForbidden(pinned, blockedFor) || machineLacksModel(pinned, wantedModel) || lacksRequires || mute)) return false;
    // A mute machine keeps the cards that are bound to it, and the thread says why (once per card).
    if (mute && !machineForbidden(pinned, blockedFor) && !machineLacksModel(pinned, wantedModel) && !lacksRequires) {
      const bound = pinBoundReason({ ...t, description: t.description ?? t.descriptionPreview }, pinned, machines.filter((m) => m.id !== pinned.id));
      if (bound) {
        if (!boundNoted.has(t.id)) {
          boundNoted.add(t.id);
          try { deps.svc.addComment({ taskId: t.id, author: "system", kind: "service", content: pinBoundNote(pinned.name, bound) }); } catch (err) { log(`reassign: note on ${t.id} failed`, err); }
        }
        return false;
      }
    }
    const { cloudCredit, cloudFirst } = cloudVerdict();
    const origin = overflowOriginOf(t.projectId);
    // A sleeping node whose last wake failed is no target here either (same rule as the overflow).
    const target = pickReassignTarget(machines.filter((m) => m.id === pinned.id || !wakeFailedAsleep(m)), pinned.id, {
      cloudCredit,
      cloudPaced: safePaced(t),
      cloudFirst,
      githubOrigin: origin.github && !cloudRefusal(t),
      model: t.model ?? (settings.dispatchModel && settings.dispatchModel !== "auto" ? settings.dispatchModel : null),
      load: machineLoad,
      wakeBlocked: blockedFor,
      requires: effectiveRequires({ ...t, description: t.description ?? t.descriptionPreview }),
    });
    try {
      const moved = deps.svc.update({ taskId: t.id, actor: "agent", by: "dispatcher", patch: { machineId: target?.id ?? null } });
      ctx.queue.emit(moved);
      deps.svc.addComment({ taskId: t.id, author: "system", kind: "service", content: reassignNote(pinned.name, target?.name ?? null, mute && !machineForbidden(pinned, blockedFor) ? Math.round((now - (pinned.lastHeartbeatMs ?? now)) / 60_000) : undefined) });
    } catch (err) { log(`reassign: move of ${t.id} failed`, err); return false; }
    log(`reassign: ${t.id} left ${pinned.name}, now ${target?.name ?? "local"}`);
    return true;
  }
  /** The refusal each card last logged: one line per card per refusal, not one per round. */
  const refusalLogged = new Map<string, string>();
  /**
   * Is the cloud known to refuse this card's repository with EVERY account that may launch?
   * Read fresh, never cached with the origin. A refusal that discards the cloud writes its line
   * (the accounts and their expiry): on 17/12/2026 it emptied the cloud all night in silence.
   */
  function cloudRefusal(t: Task): CloudRepoRefusal | null {
    let r: CloudRepoRefusal | null = null;
    try { r = deps.cloudRefusesProject?.(t.projectId) ?? null; } catch { r = null; }
    if (!r || r.accounts.length === 0) { refusalLogged.delete(t.id); return null; }
    const said = r.accounts.map((a) => `${a.account ?? "?"} until ${new Date(a.untilMs).toISOString()}`).join(", ");
    if (refusalLogged.get(t.id) !== said) {
      refusalLogged.set(t.id, said);
      log(`overflow: cloud skipped for ${t.id}: GitHub app refuses ${r.repo} for every account (${said})`);
    }
    return r;
  }
  /** The chip's brake: the repository and when the first refusal expires (the cloud is a choice again). */
  function refusalHold(r: CloudRepoRefusal | null): { repo: string; until: string } | null {
    if (!r) return null;
    return { repo: r.repo, until: new Date(Math.min(...r.accounts.map((a) => a.untilMs))).toISOString() };
  }
  function isRemoteTask(task: Task): boolean {
    if (!task.machineId) return false;
    // «This Mac only» beats a leftover machine from an earlier node run: the card starts here
    // from the next round (a card with a node run alive is not in todo, so it stays remote and is not touched).
    if (task.stayLocal && task.status === "todo") return false;
    // A registry agent's workspace exists only on this machine (the node run body carries no agentId),
    // so a card naming one never counts as remote, whatever machine the board defaults to.
    if (task.agentId) return false;
    let localMachine: string | null = null;
    let address: string | null = null;
    try { localMachine = deps.node?.localMachineId?.() ?? null; } catch { /* Treat an unknown local id conservatively. */ }
    try { address = deps.node?.baseUrlOf(task.machineId) ?? null; } catch { /* Same: no address, no exemption. */ }
    return localMachine !== null && task.machineId !== localMachine && !!address;
  }
  function beginOverflowRound(projectId: string): number {
    const n = (overflowRounds.get(projectId) ?? 0) + 1;
    overflowRounds.set(projectId, n);
    return n;
  }
  function overflowOriginOf(projectId: string): { ok: boolean; github: boolean } {
    const known = overflowOrigin.get(projectId);
    if (known && clock() - known.at < 10 * 60_000) return known;
    const node = deps.node;
    if (node && !overflowOriginPending.has(projectId)) {
      overflowOriginPending.add(projectId);
      Promise.resolve()
        .then(() => node.originUrlOf(projectId))
        .then(async (origin) => {
          const github = !!origin && !!(await Promise.resolve(deps.githubOriginOf?.(projectId)).catch(() => false));
          overflowOrigin.set(projectId, { ok: !!origin, github, at: clock() });
        })
        .catch(() => { overflowOrigin.set(projectId, { ok: false, github: false, at: clock() }); })
        .finally(() => { overflowOriginPending.delete(projectId); });
    }
    return known ?? { ok: false, github: false };
  }
  /**
   * `true` only before this project's origin has EVER resolved (the lookup
   * `overflowOriginOf` just kicked off is still in flight). SURFACED 2026-11-13:
   * a fresh server's first dispatch tick for a project reads `origin.ok` as
   * `false` while that lookup is pending, which is "unknown", not "no origin" -
   * and a card that would otherwise move to a free node/cloud seat fell
   * through to the Mac instead, on the one tick that mattered, because nothing
   * told the caller the difference. Used to make THAT card wait one round for
   * the answer instead of starting locally on a guess.
   */
  function overflowOriginUnresolved(projectId: string): boolean {
    // `overflowOriginOf` is what actually KICKS OFF the lookup (its early
    // return otherwise never runs when a card takes the deferral below
    // instead of reaching `overflowCardToFreeSeat`, which is the only other caller):
    // called here for that side effect too, not only to read the cache.
    overflowOriginOf(projectId);
    return !overflowOrigin.has(projectId);
  }
  /** Is there a seat on some OTHER online machine right now, origin aside -
   *  cheap enough to ask before deciding whether a cold origin cache is worth
   *  waiting out. */
  function anyOverflowSeatElsewhere(localId: string | null, skipMachineIds?: readonly string[] | null): boolean {
    if (!deps.overflowMachines) return false;
    let machines: OverflowMachine[] = [];
    try { machines = deps.overflowMachines().map(withSent); } catch { return false; }
    return machines.some((m) => m.id !== localId && !skipMachineIds?.includes(m.id) && m.online && machineLoad(m.id) < effectiveSlots(m, machineLoad(m.id)));
  }
  function overflowBranchReady(t: Task): boolean | null {
    // A recorded branch that exists nowhere (the working tree is gone and it
    // never reached origin) must not hold the card for ever: the next candidate
    // (`priorBranch`) carries, and with none left the card goes as it is.
    const branch = carriedBranch(t, phantomBranches.get(t.id));
    if (!branch) return true;
    const ensure = deps.node?.ensureBranchOnOrigin;
    // No way to push: the card cannot carry its branch, so it does not leave.
    if (!ensure) return false;
    const known = overflowBranch.get(t.id);
    if (known && known.branch === branch && clock() - known.at < 60_000) return known.ok;
    if (!overflowBranchPending.has(t.id)) {
      overflowBranchPending.add(t.id);
      Promise.resolve()
        .then(() => ensure({ projectId: t.projectId, branch }))
        .then((r) => {
          if (!r.ok && r.reason === BRANCH_NOWHERE_REASON) {
            const set = phantomBranches.get(t.id) ?? new Set<string>();
            set.add(branch);
            phantomBranches.set(t.id, set);
            overflowBranch.delete(t.id);
            log(`overflow: ${t.id} names ${branch}, which exists nowhere: falling back to the next branch it carries`);
            return;
          }
          overflowBranch.set(t.id, { branch, ok: r.ok, reason: r.ok ? "" : r.reason, at: clock() });
          if (!r.ok) log(`overflow: ${t.id} stays, its branch ${branch} cannot reach origin: ${r.reason}`);
        })
        .catch((err) => { overflowBranch.set(t.id, { branch, ok: false, reason: String(err), at: clock() }); })
        .finally(() => { overflowBranchPending.delete(t.id); });
    }
    return null;
  }
  /**
   * The cards a machine is carrying right now: every live card that names it
   * (in Todo or in progress), not only the runs alive in this process. A PC
   * that does not answer, or sleeps, sends its cards back to the queue with a
   * deferral (`deferForSilentNode`): counted by live runs it read as empty and
   * took six cards on two slots, and each wake-up only added more.
   * A run resting over there (a declared wait, a question to a person) gives
   * its seat back in both reads, and takes it again when its chip says it works.
   */
  function machineLoad(machineId: string): number {
    let n = 0;
    let resting: ReadonlySet<string> = new Set();
    try {
      n = deps.svc.countOnMachine(machineId);
      resting = new Set(deps.svc.restingOnMachine(machineId));
    } catch { n = Number.POSITIVE_INFINITY; }
    const prefix = `node:${machineId}:`;
    let live = 0;
    for (const [taskId, slot] of inFlight) {
      if (resting.has(taskId)) continue;
      if (slot.node?.machineId === machineId || slot.sessionKey.startsWith(prefix)) live += 1;
    }
    return Math.max(n, live);
  }
  /** The memory floor held this card in this round. */
  function markMemoryHeld(t: Task, round: number): void {
    memoryHeldCards.set(t.id, { projectId: t.projectId, round });
  }
  /** A card that leaves Todo (or comes back to it) is no longer a held one. */
  function forgetOverflowClock(taskId: string): void {
    memoryHeldCards.delete(taskId);
    overflowBranch.delete(taskId);
    phantomBranches.delete(taskId);
  }
  /** Boards that will not tick this pass hold nothing by memory: their records go. */
  function pruneOverflowClocksOutside(ticking: ReadonlySet<string>): void {
    for (const [id, e] of [...memoryHeldCards]) if (!ticking.has(e.projectId)) forgetOverflowClock(id);
  }
  /** End of a round on `projectId`: a card this round did not mark held loses its record. */
  function pruneOverflowClocks(projectId: string, round: number): void {
    for (const [id, e] of [...memoryHeldCards]) {
      if (e.projectId === projectId && e.round !== round) memoryHeldCards.delete(id);
    }
    for (const id of [...overflowBranch.keys()]) if (!memoryHeldCards.has(id)) overflowBranch.delete(id);
  }
  /**
   * THE OVERFLOW'S MOVE for one local card: as soon as a machine has a free
   * seat for it (`pickOverflowMachine`) the card goes there, whatever this
   * Mac's memory floor is doing. `true` = the card now runs elsewhere, and the
   * caller sends it down the remote lane in this same round. `round.no` is the
   * board's round, `round.moved` its moves so far.
   */
  /**
   * Not a seat: a node whose last wake / node-prep failed with no beat of its own since
   * (online or not). Moving a card there only costs a slot and a wake until it answers again.
   */
  function wakeFailedAsleep(m: OverflowMachine): boolean {
    return m.kind === "node" && wakeBreaker.hasFailed(m.id);
  }
  /**
   * WAKING IS NOT ASSIGNING. A sleeping node never gets a card; the `node-run` hook is run for it
   * alone, at most once per `wakeProbe` interval (backoff while it stays mute), and the card waits
   * in the queue or goes elsewhere. It is given the node only once the node beats.
   */
  function probeSleepingNode(t: Task, machines: readonly OverflowMachine[], model: string | null): void {
    const m = pickNodeToWake(machines, { model, load: machineLoad, due: (id) => wakeProbe.due(id) });
    if (!m || !deps.node) return;
    const hooks = deps.node.hooks ?? defaultLifecycleHooks();
    wakeProbe.begin(m.id);
    let baseUrl = "";
    try { baseUrl = deps.node.baseUrlOf(m.id) ?? ""; } catch { /* the hook still runs, without the address */ }
    log(`overflow: wake probe for ${m.name}, no card moves there until it beats`);
    Promise.resolve(hooks.run("node-run", {
      hook_event_name: "node-run",
      session_id: `wake-probe:${m.id}`,
      cwd: deps.node.projectPathOf?.(t.projectId) ?? "",
      task_id: "",
      project_id: t.projectId,
      machine_id: m.id,
      machine_name: m.name,
      node_base_url: baseUrl,
      origin_url: "",
      git_author_name: "",
      git_author_email: "",
    })).then((r) => { if (!r.ok) wakeBreaker.failure(m.id); })
      .catch((err) => log(`overflow: wake probe for ${m.name} failed to start`, err));
  }
  /** The queue reason of a card kept waiting while a sleeping node is woken: which node, and when the next probe is. */
  function noteNodeWaking(t: Task, machines: readonly OverflowMachine[]): void {
    const m = machines.find((x) => x.kind === "node" && !x.online && x.wakeable && wakeProbe.nextAt(x.id) !== null);
    const at = m ? wakeProbe.nextAt(m.id) : null;
    setNodeWaking(t.id, m && at !== null ? { node: m.name, nextAt: new Date(at).toISOString() } : null);
  }
  /** MACHINE-70: the card's predicted weight in MB, from its measured peak or its kind of work. */
  function predictedMbOf(t: Task, settings: { dispatchModel?: string | null }): number {
    let peakGb: number | null = null;
    try { peakGb = cardObservedPeakGB(t.id); } catch { /* no measure: the kind prices it */ }
    let nativeEngine = false;
    try { nativeEngine = ctx.hold.nativeEngine(t, wantedModelOf(t, settings)); } catch { /* unsure: priced as a CLI card */ }
    return predictCardMb({ kind: workKindOf({ dispatchWeight: t.dispatchWeight, nativeEngine }), measuredPeakMb: peakGb === null ? null : peakGb * 1024 });
  }
  function wantedModelOf(t: Task, settings: { dispatchModel?: string | null }): string | null {
    return t.model ?? (settings.dispatchModel && settings.dispatchModel !== "auto" ? settings.dispatchModel : null);
  }
  /**
   * Whether a machine has what the card needs. `bridged` = the Mac bridge covers
   * the card, picture included: the cloud then needs no browser of its own declared.
   */
  function fitsCard(m: OverflowMachine, card: Parameters<typeof effectiveRequires>[0], bridged: boolean): boolean {
    return machineFitsRequires(m, bridged && m.kind === "cloud" ? requiresWithoutPictures(card) : effectiveRequires(card));
  }
  /**
   * MACHINE-72: whether a machine outside `skip` has a seat this card could use,
   * with the filters the placement applies (Mac bridge, requires, model, predicted
   * weight). The steal of a queued card and the node poll both ask it, so a card is
   * never unpinned for a seat it could not take (it would fall back to the Mac).
   */
  function seatForCard(t: Task, settings: { dispatchModel?: string | null }, skip: readonly string[]): boolean {
    if (!deps.overflowMachines) return false;
    let localId: string | null = null;
    try { localId = deps.node?.localMachineId?.() ?? null; } catch { return false; }
    const card = { ...t, description: t.description ?? t.descriptionPreview ?? null };
    const cloudOnly = needsMacBridge(card, repoOf(t));
    const bridged = cloudOnly && !!macBridgeFor(t)?.covers(card);
    const wantedModel = wantedModelOf(t, settings);
    const cardMb = predictedMbOf(t, settings);
    let candidates: OverflowMachine[] = [];
    try { candidates = deps.overflowMachines().map(withSent); } catch { return false; }
    return candidates.some((m) => m.id !== localId && !skip.includes(m.id) && m.online
      && (!cloudOnly || m.kind === "cloud") && fitsCard(m, card, bridged) && !machineLacksModel(m, wantedModel)
      && machineLoad(m.id) < effectiveSlots(m, machineLoad(m.id), Date.now(), cardMb));
  }
  /**
   * Whether some ONLINE machine outside `skip` satisfies the card's `requires`, load ignored
   * (`seatForCard` also asks for a free seat). Asked before a stalled machine is skipped: when
   * it is the only machine that can run the card, skipping it leaves the card queued with
   * nowhere to go. The local machine counts: a card without a bridge need may run here.
   */
  function machineFitsElsewhere(t: Task, skip: readonly string[]): boolean {
    // No machine list, or it fails: unknown, answered "yes" so the caller skips the machine as it always did.
    if (!deps.overflowMachines) return true;
    let candidates: OverflowMachine[] = [];
    try { candidates = deps.overflowMachines(); } catch { return true; }
    const requires = effectiveRequires({ ...t, description: t.description ?? t.descriptionPreview ?? null }) ?? [];
    if (candidates.some((m) => !skip.includes(m.id) && m.online && machineFitsRequires(m, requires))) return true;
    // The local machine counts too, listed or not: with its capabilities unknown it counts only for a card that requires nothing.
    let localId: string | null = null;
    try { localId = deps.node?.localMachineId?.() ?? null; } catch { /* unknown */ }
    if (!localId || skip.includes(localId)) return false;
    if (!deps.localCapabilities) return requires.length === 0;
    try { return missingCapabilities(deps.localCapabilities(), requires).length === 0; } catch { return false; }
  }
  /**
   * Is there a machine outside `skip` that can take this card AND photograph it: an online node with all it
   * needs, or this machine, whose own browser takes the review shots whether or not it declares one.
   */
  function pictureMachineExists(t: Task, skip: readonly string[]): boolean {
    const card = { ...t, description: t.description ?? t.descriptionPreview ?? null };
    let localId: string | null = null;
    let nodes: OverflowMachine[] = [];
    try { localId = deps.node?.localMachineId?.() ?? null; } catch { /* unknown */ }
    try { nodes = deps.overflowMachines?.().filter((m) => m.id !== localId) ?? []; } catch { return true; }
    if (nodes.some((m) => m.kind === "node" && m.online && !skip.includes(m.id) && fitsCard(m, card, false))) return true;
    const needs = requiresWithoutPictures(card) ?? [];
    if (!deps.localCapabilities) return needs.length === 0;
    try { return missingCapabilities(deps.localCapabilities(), needs).length === 0; } catch { return false; }
  }
  /**
   * MACHINE-72, work stealing: a Todo card the overflow placed on a machine
   * (`overflowedAt`) that still has no room for it after `STEAL_AFTER_MS`, or
   * a cloud card held by the cloud's pace, leaves that machine when another
   * one has a seat. The pin is dropped with a skip on the old machine, then the
   * overflow places the card as it would a new one. A person's pin, a delegated
   * card and a node's mirror stay. `true` = the card left its machine.
   */
  function stealQueued(
    t: Task,
    settings: { dispatchOverflow?: boolean; dispatchStayLocal?: boolean; dispatchModel?: string | null },
    round: { no: number; moved: number; byMachine?: Map<string, number> },
  ): boolean {
    if (!t.machineId || !t.overflowedAt || t.status !== "todo" || !deps.overflowMachines || !deps.node) return false;
    if (delegatedPolicy(t) !== undefined || t.claudeTaskId?.startsWith("node-run:")) return false;
    if (clock() - Date.parse(t.overflowedAt) < STEAL_AFTER_MS) return false;
    const from = t.machineId;
    let pinned: OverflowMachine | undefined;
    try { pinned = deps.overflowMachines().find((m) => m.id === from); } catch { return false; }
    if (!pinned) return false;
    const paced = pinned.kind === "cloud" && safePaced(t);
    if (!paced && !pinnedMachineFull(t)) return false;
    const skip = [...new Set([...(t.overflowSkipMachines ?? []), from])];
    if (!seatForCard(t, settings, skip)) return false;
    let freed: Task;
    try {
      freed = deps.svc.update({ taskId: t.id, actor: "agent", by: "dispatcher", patch: { machineId: null, overflowSkip: { machineId: skip.join(","), until: new Date(clock() + STEAL_SKIP_MS).toISOString() } } });
    } catch (err) { log(`steal: unpin of ${t.id} failed`, err); return false; }
    log(`steal: ${t.id} left ${pinned.name}, ${paced ? "held by the cloud pace" : "no room there"}`);
    if (!overflowCardToFreeSeat(freed, settings, round)) ctx.queue.emit(freed);
    return true;
  }
  function overflowCardToFreeSeat(
    t: Task,
    settings: { dispatchOverflow?: boolean; dispatchStayLocal?: boolean; dispatchModel?: string | null },
    // `onlyAsk`: stop when a seat is found, say it in `seatFound` and move nothing.
    round: { no: number; moved: number; byMachine?: Map<string, number>; onlyAsk?: boolean; seatFound?: boolean },
    // A resume's own branch: the one its live worktree has checked out (it can differ from `prior_branch`).
    liveBranch?: string | null,
  ): boolean {
    if (!deps.overflowMachines || !deps.node) return false;
    // A card RESUMING its work (in progress, no live turn) moves only from a pushed branch: its
    // worktree is not carried. (`claudeTaskId` is an idempotency key of the producers, not a live session.)
    const isResume = t.status === "in_progress";
    const live = isResume ? (liveBranch?.trim() || null) : null;
    // The branch the node starts from: the live worktree's, else the one the card already carries.
    const carried = live ?? carriedBranch(t, phantomBranches.get(t.id));
    if (isResume && !carried) return false;
    if (live) t = { ...t, deliveryBranch: null, priorBranch: live };
    let localId: string | null = null;
    try { localId = deps.node.localMachineId?.() ?? null; } catch { /* unknown: no move */ }
    // A delegated card's authority names THIS machine (`policy.machineId`):
    // moved, it would be parked over there as no longer valid.
    const delegated = delegatedPolicy(t) !== undefined;
    const card = { ...t, delegated, description: t.description ?? t.descriptionPreview };
    const repo = repoOf(t);
    const bridge = macBridgeFor(t);
    if (!localId || !overflowEligible(card, settings, localId, repo, bridge)) {
      memoryHeldCards.delete(t.id);
      if (localId) noteTextHold(t, card, settings, localId, repo);
      return false;
    }
    // Asked from the first round that sees the card, so the answer is in by the time it matters.
    const origin = overflowOriginOf(t.projectId);
    if (!origin.ok) return false;
    // MACHINE-71: the round cap is per target machine, so a full Mac fills every
    // machine with room in one round instead of feeding them one card at a time.
    const byMachine = round.byMachine ??= new Map<string, number>();
    // Its own branch reaches origin first; `null` = the push is under way.
    if (overflowBranchReady(t) !== true) return false;
    let machines: OverflowMachine[] = [];
    // MACHINE-20: a declared card goes only where nothing it needs is missing.
    // A card that leaves only through the Mac bridge goes only to the cloud: the bridge serves cloud sessions.
    const cloudOnly = needsMacBridge(card, repo);
    try { machines = deps.overflowMachines().map(withSent).filter((m) => m.id !== localId && (!cloudOnly || m.kind === "cloud") && !t.overflowSkipMachines?.includes(m.id) && fitsCard(m, card, cloudOnly) && (byMachine.get(m.id) ?? 0) < OVERFLOW_MAX_PER_ROUND); } catch (err) { log("overflow: machine list failed", err); return false; }
    const { cloudCredit, cloudFirst } = cloudVerdict();
    const wantedModel = wantedModelOf(t, settings);
    // The first beat after a wake: the probe series restarts, so the node is not held by an old backoff.
    for (const m of machines) if (m.kind === "node") wakeProbe.settle(m.id);
    const refused = origin.github && machines.some((m) => m.kind === "cloud") ? cloudRefusal(t) : null;
    const target = pickOverflowMachine(machines.filter((m) => !wakeFailedAsleep(m)), {
      cloudCredit,
      cloudPaced: safePaced(t),
      cloudFirst,
      githubOrigin: origin.github && !refused,
      // The model the run would use: the card's, else the board's (`auto` = no choice).
      model: wantedModel,
      // Read after this round's own moves: they are written before the next card is asked.
      load: machineLoad,
      wakeBlocked: (id) => nodeBlocked(id) || publishBlocks.isBlocked(id, t.projectId, clock()),
      cardMb: predictedMbOf(t, settings),
    });
    if (!target) {
      // The most frequent pace case: the card stays in the local queue, and the strip says the cloud's pace is why.
      try { setCloudPaceHold(t.id, safePaced(t) ? (deps.cloudPaceReason?.(t) ?? null) : null); } catch { /* no line, the card still waits */ }
      setCloudRefusalHold(t.id, refusalHold(refused));
      probeSleepingNode(t, machines, wantedModel);
      noteNodeWaking(t, machines);
      return false;
    }
    if (round.onlyAsk) { round.seatFound = true; return false; }
    setNodeWaking(t.id, null);
    setCloudPaceHold(t.id, null);
    setCloudRefusalHold(t.id, null);
    let moved: Task | null = null;
    // A resume leaves in ONE write (unbound, queued, branch recorded): a refusal leaves it in progress, on its topic.
    try {
      moved = deps.svc.overflowToMachine({
        taskId: t.id, machineId: target.id, localMachineId: localId,
        ...(isResume ? { resume: { priorBranch: carried as string } } : {}),
      });
    }
    catch (err) { log(`overflow: move of ${t.id} failed`, err); return false; }
    if (!moved) return false;
    round.moved += 1;
    byMachine.set(target.id, (byMachine.get(target.id) ?? 0) + 1);
    memoryHeldCards.delete(t.id);
    overflowBranch.delete(t.id);
    floorBlockSent.delete(t.id);
    noteSent(target);
    log(`overflow: ${t.id} moved to ${target.name} (${target.kind}), a free seat there`);
    ctx.queue.emit(moved);
    try {
      deps.svc.addComment({
        taskId: t.id,
        author: "system",
        kind: "service",
        content: overflowNoteImmediate(target.name),
      });
    } catch { /* the move stands without its line */ }
    return true;
  }
  /** The Mac bridge's verdict for this card, with its repo as an extra allowed root; absent = bridge off. */
  function macBridgeFor(t: Task): MacBridgeCheck | undefined {
    if (!deps.macBridge) return undefined;
    const root = repoOf(t).root;
    return { covers: (task) => deps.macBridge!.covers(task, root ? [root] : []) };
  }
  /** The card's own project checkout here: a path inside it never holds the card. */
  function repoOf(t: Task): { root: string | null; home: string } {
    let root: string | null = null;
    try { root = deps.repoPathOfTask?.(t.id) ?? null; } catch { /* unknown: every path counts */ }
    return { root, home: homedir() };
  }

  /**
   * THE LINE A PERSON READS when the text rule keeps an undeclared card here:
   * once per card (`once`, a slot that survives a restart), and only when the
   * text rule is the one reason, so a pinned or plan-first card gets no line.
   */
  const textHoldNoted = new Set<string>();
  /** Cards whose verdict is being asked, so a round never asks twice. */
  const verdictAsked = new Set<string>();
  function noteTextHold(
    t: Task,
    card: Parameters<typeof overflowEligible>[0],
    settings: Parameters<typeof overflowEligible>[1],
    localId: string,
    repo: { root: string | null; home: string },
  ): void {
    if (textHoldNoted.has(t.id) || Array.isArray(t.requires)) return;
    if (!overflowEligible({ ...card, requires: [] }, settings, localId, repo)) return;
    // The bridge carries this card to the cloud: no «stays here» line.
    if (overflowEligible(card, settings, localId, repo, macBridgeFor(t))) return;
    const matched = macOnlyMatch(card, repo);
    if (!matched) return;
    let others = false;
    try { others = !!deps.overflowMachines?.().some((m) => m.id !== localId); } catch { /* no line without a list */ }
    if (!others) return;
    // The classifier decides first; the text rule is the fallback when it does not answer.
    if (deps.classifyLocalFiles) {
      if (verdictAsked.has(t.id)) return;
      verdictAsked.add(t.id);
      void settleLocalFilesVerdict(t, card, matched);
      return;
    }
    writeTextHoldNote(t, matched);
  }

  function writeTextHoldNote(t: Task, matched: string): void {
    textHoldNoted.add(t.id);
    try {
      deps.svc.addComment({ taskId: t.id, author: "system", kind: "service", content: textHoldNote(matched), replaces: TEXT_HOLD_OPENING, once: true });
    } catch { /* the hold stands without its line */ }
  }

  /**
   * The verdict is written ONCE, as the card's own `requires`: no (empty list)
   * frees it for a node; yes pins it to this machine's OS, with one line saying why.
   */
  async function settleLocalFilesVerdict(t: Task, card: Parameters<typeof overflowEligible>[0], matched: string): Promise<void> {
    let verdict: boolean | null = null;
    try { verdict = await deps.classifyLocalFiles!({ text: t.text, description: card.description ?? null }); } catch { verdict = null; }
    try {
      if (verdict === false) {
        deps.svc.update({ taskId: t.id, actor: "agent", by: "dispatcher", patch: { requires: [] } });
        return;
      }
      if (verdict === true) {
        let os: string | null = null;
        try { os = deps.localCapabilities?.().os ?? null; } catch { /* unknown */ }
        if (os) deps.svc.update({ taskId: t.id, actor: "agent", by: "dispatcher", patch: { requires: [`os:${os}`] } });
        textHoldNoted.add(t.id);
        deps.svc.addComment({ taskId: t.id, author: "system", kind: "service", content: verdictHoldNote(), replaces: TEXT_HOLD_OPENING, once: true });
        return;
      }
    } catch { /* the hold stands without the write */ }
    writeTextHoldNote(t, matched);
  }

  /**
   * MACHINE-20 on THIS machine: the tokens a declared card needs and this
   * machine lacks (empty = it may start here, or the card declares nothing).
   */
  function localMissing(t: Task): string[] {
    if (!Array.isArray(t.requires) || t.requires.length === 0 || !deps.localCapabilities) return [];
    try { return missingCapabilities(deps.localCapabilities(), t.requires); } catch { return []; }
  }

  /**
   * The wait reason of a declared card no free machine can take, naming one that
   * has what it needs. When the browser its text adds is what no machine has, the
   * line says so: «waits for Cloud Claude» held a card 20 hours (27/12/2026).
   */
  function capabilityWait(t: Task, missing: readonly string[]): string {
    const card = { ...t, description: t.description ?? t.descriptionPreview ?? null };
    let others: OverflowMachine[] = [];
    let bridged = false;
    try {
      let localId: string | null = null;
      try { localId = deps.node?.localMachineId?.() ?? null; } catch { /* unknown */ }
      others = deps.overflowMachines?.().filter((m) => m.id !== localId) ?? [];
      bridged = needsMacBridge(card, repoOf(t)) && !!macBridgeFor(t)?.covers(card);
    } catch { /* no name: the generic reason */ }
    const holder = others.find((m) => fitsCard(m, card, bridged));
    if (holder) return capabilityWaitReason(missing, holder.name);
    const pictureless = others.find((m) => machineFitsRequires(m, requiresWithoutPictures(card)));
    if (!pictureless) return capabilityWaitReason(missing, null);
    return `serve ${describeMissing(missing)} e un browser, perché il testo o la barra chiede una foto: nessuna macchina ha entrambi` + // allow-italian: text a person reads
      `. Per sbloccarla: dichiara il browser (TOPICS_DECLARED_TOOLS=browser) su una macchina che ha ${describeMissing(missing)}, oppure togli il requisito`; // allow-italian: text a person reads
  }

  return { macBridgeFor, anyOverflowSeatElsewhere, capabilityWait, localMissing, repoOf, beginOverflowRound, forgetOverflowClock, isRemoteTask, machineLoad, markMemoryHeld, overflowCardToFreeSeat, overflowOriginUnresolved, pinnedMachineDrained, pinnedMachineFull, pruneOverflowClocks, pruneOverflowClocksOutside, reassignFromForbidden, seatForCard, machineFitsElsewhere, pictureMachineExists, stealQueued };
}
