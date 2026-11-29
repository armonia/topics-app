/**
 * OVERFLOW DISPATCH: a card held by THIS machine's memory floor goes to another
 * machine instead of waiting for hours.
 *
 * The floor (`dispatch-capacity.ts`) answers "can THIS Mac take one more agent",
 * and a card that runs on a paired node or on Cloud Claude does not answer to it
 * (`isRemoteTask` in the dispatcher). So while the Mac reads under its line, a
 * card that could run elsewhere is waiting for memory it does not need. On
 * 26/10/2026 eight cards moved by hand (PATCH `machineId`) went from 1 to 9 at
 * work in one minute; on 30/10 three cards sat still for the same reason with
 * the PC and the cloud online.
 *
 * WHAT MOVES: a card that would run here (no machine, or this machine's own
 * row - the board default meaning "here", chosen by hand or not: the row does
 * not say which), as soon as a free seat exists on a node or on the cloud,
 * whatever this Mac's memory floor is doing: a seat elsewhere beats a wait
 * here, and the card never answers to the floor over there. WHAT STAYS: a card or
 * a board explicitly marked "this Mac only" (`stayLocal` / `dispatchStayLocal`) -
 * local processes, Jarvis, sessions, macOS. A mark and not a guess on the
 * text: a heuristic that sends a macOS card to the cloud fails over there,
 * after the wait. Also a delegated card, a node's mirror card and a card with
 * uncommitted work: their run is bound to this machine (`overflowEligible`).
 *
 * WHERE: Cloud Claude while the Claude plan has credit (no provider hold), the
 * project's origin is on GitHub (the only host a cloud session clones from) and
 * the card's model is a Claude one (the cloud has no other); otherwise the first
 * online paired node, and failing that a SLEEPING one this machine can wake (a
 * `node-run` hook is declared): the remote lane runs that hook before the run,
 * the same path a person's choice takes. A PC asleep goes offline five minutes
 * after its last heartbeat, and refusing it left the card on the full Mac, the
 * very problem this file exists for. A machine already carrying its share
 * (`OVERFLOW_SLOTS`, counted on every live card that names it, not only on the
 * runs alive here) takes nothing more, and one round moves at most
 * `OVERFLOW_MAX_PER_ROUND` cards: a full Mac must not empty its queue onto a PC
 * that has its own floor.
 *
 * A card that already has a branch (`carriedBranch`: its delivery branch, or
 * the `prior_branch` kept when a review sent it back to the queue) carries it:
 * the remote run starts FROM that branch, pushed to origin first. A branch that
 * cannot reach origin keeps the card here (`overflowBranchReady`).
 */
import { CLAUDE_CODING_PROVIDERS, taskModelSelection } from "../../shared/task-coding-models";
import type { TaskLocality } from "../../shared/board";

/**
 * How many overflowed or hand-sent cards a machine runs at once before the
 * overflow stops adding: no node declares a capacity yet, so this is the
 * declaration. `slots` on the machine overrides it.
 */
export const OVERFLOW_SLOTS: Readonly<Record<OverflowMachine["kind"], number>> = { cloud: 4, node: 2 };

/** How many cards a single round may move, all machines together. */
export const OVERFLOW_MAX_PER_ROUND = 2;

/** A machine the overflow can send a card to: never this one. */
export interface OverflowMachine {
  id: string;
  /** For the line a person reads ("moved to Cloud Claude: Mac full"). */
  name: string;
  /** `cloud` = the Claude cloud row, `node` = a paired computer (the PC). */
  kind: "cloud" | "node";
  /** The heartbeat's verdict. Cloud: online or never chosen. */
  online: boolean;
  /** A node only: offline, but the `node-run` hook wakes it before the run. */
  wakeable?: boolean;
  /** The machine's declared capacity, when it has one (default `OVERFLOW_SLOTS[kind]`). */
  slots?: number;
  /** Cloud only: the account is known to be refused (no environment, login refused). Never set on «not asked yet». */
  refused?: boolean;
  /** Free RAM the node last reported, in MB (optional heartbeat field). */
  freeMemoryMb?: number;
  /** Coding model ids the node reported it runs; absent = not reported, which never excludes it. */
  models?: readonly string[];
}

/** Free RAM kept for the node's own use, and what one working card takes (measured). */
const NODE_RESERVE_MB = 4096;
const CARD_WORKING_MB = 1700;

/**
 * Cards a machine may run now: the declared slots (default by kind), cut down
 * when a node reports its free RAM, to what that RAM can hold.
 */
export function effectiveSlots(m: OverflowMachine): number {
  const declared = m.slots ?? OVERFLOW_SLOTS[m.kind];
  if (m.kind !== "node" || m.freeMemoryMb === undefined) return declared;
  const byRam = Math.floor((m.freeMemoryMb - NODE_RESERVE_MB) / CARD_WORKING_MB);
  return Math.max(0, Math.min(declared, byRam));
}

/**
 * Does this machine lack the card's model? Only a node that REPORTED its models and a full model id
 * outside that list says yes: an alias (`sonnet`), an empty choice and a node that never reported
 * all read as «can run», because refusing on a guess would strand cards.
 */
export function machineLacksModel(m: OverflowMachine, selection: string | null | undefined): boolean {
  if (m.kind !== "node" || !m.models || m.models.length === 0) return false;
  // Same reading as the runner: `gpt-*`, `codex` and `codex:`/`muse:` cards say nothing about a Claude list.
  const { provider, model: picked } = taskModelSelection(selection?.trim().toLowerCase());
  if (provider && !CLAUDE_CODING_PROVIDERS.includes(provider)) return false;
  const model = (picked ?? "").trim();
  if (!model || model === "auto" || model === "opus" || model === "sonnet" || model === "haiku") return false;
  return !m.models.some((id) => id.toLowerCase() === model);
}

/**
 * Is this text a machine saying «I have no coding agent for that model»? It is a verdict on the
 * machine, not a failed start: the same card starts fine elsewhere. Matches the node's own words,
 * also those of a node that retried twice before parking.
 */
export function isModelUnavailable(text: unknown): boolean {
  const s = text instanceof Error ? text.message : typeof text === "string" ? text : "";
  return /No coding agent is available for model|selected coding runtime .* cannot run model/i.test(s);
}

/** How long a machine that lacked a model stays skipped for that card. */
export const MODEL_SKIP_MS = 6 * 60 * 60_000;

/** What the overflow knows about one card when it chooses where to send it. */
export interface OverflowChoice {
  /** The Claude plan has credit (no provider hold). */
  cloudCredit: boolean;
  /** The project's origin is a GitHub repository: the cloud clones nothing else. */
  githubOrigin: boolean;
  /** The card's model, or the board's: the cloud runs only Claude models. */
  model: string | null;
  /** Live cards on that machine (Todo or in progress, this round's moves included). */
  load: (machineId: string) => number;
  /** A machine, node or cloud, with a breaker open (`wake-breaker.ts`): not chosen for now. */
  wakeBlocked?: (machineId: string) => boolean;
}

/**
 * Does the cloud run this model? Empty = the cloud's own default (a Claude
 * one); otherwise a Claude alias or a `claude-*` id, provider prefix allowed.
 * `cloudModelFor` falls back to Claude in silence for anything else: a Codex
 * card sent there would run on another model than the one it asked for.
 */
export function cloudRunsModel(selection: string | null | undefined): boolean {
  const chosen = (selection ?? "").trim().toLowerCase();
  if (!chosen) return true;
  const parts = chosen.split(":");
  const model = parts.at(-1)!.trim();
  const provider = parts.length > 1 ? parts[0]!.trim() : "";
  if (provider && !provider.startsWith("claude")) return false;
  return !model || model === "opus" || model === "sonnet" || model === "haiku" || model.startsWith("claude-");
}

/**
 * The machine a held card goes to, or `null` when there is none. Cloud first
 * when it can take this card (credit, a GitHub origin, a Claude model: it needs
 * nobody and nothing to wake), then the first online node in the order given
 * (the store lists the freshest heartbeat first), then the first sleeping node
 * that can be woken. A machine at its slots is skipped.
 */
export function pickOverflowMachine(
  machines: readonly OverflowMachine[],
  opts: OverflowChoice,
): OverflowMachine | null {
  const room = (m: OverflowMachine) => opts.load(m.id) < effectiveSlots(m);
  // A machine with a breaker open is never chosen, ONLINE included and the cloud
  // included: the heartbeat says the machine answers, not that a run starts there
  // (14/11: a cloud node online with a refusing hook, one card bounced 542 times
  // in 47 h). The cloud's breakers open too (its `node-run` hook, its buried runs),
  // and the remote lane takes an overflowed card off a blocked machine at once on
  // the word of this filter: chosen anyway, the card came back every tick (21/11).
  const online = machines.filter((m) => m.online && room(m) && !opts.wakeBlocked?.(m.id) && !machineLacksModel(m, opts.model));
  if (opts.cloudCredit && opts.githubOrigin && cloudRunsModel(opts.model)) {
    const cloud = online.find((m) => m.kind === "cloud");
    if (cloud) return cloud;
  }
  return online.find((m) => m.kind === "node")
    ?? machines.find((m) => m.kind === "node" && !m.online && m.wakeable && !opts.wakeBlocked?.(m.id) && room(m) && !machineLacksModel(m, opts.model))
    ?? null;
}

/**
 * A machine no card may be pinned to right now: it declares zero slots (drained),
 * its wake breaker is open (recent runs failed to start there, online or not),
 * or a paired node is offline and nothing can switch it on (only a node with a `node-run`
 * hook can be woken). Decided from the machine row alone: no machine name or id is known here.
 */
export function machineForbidden(m: OverflowMachine, wakeBlocked?: (machineId: string) => boolean): boolean {
  if (m.slots === 0) return true;
  // The cloud row has no heartbeat and nothing to wake: its "online" only says
  // whether the overflow may CHOOSE it, so it never forbids a card already pinned there.
  // The one exception is an account the cloud is known to refuse: nothing pinned there can start.
  if (m.kind === "cloud") return m.refused === true;
  // The breaker before `online`: with the early return on online nodes it was never
  // read, and the card went back every 5 minutes to the node that kept refusing it.
  if (wakeBlocked?.(m.id)) return true;
  if (m.online) return false;
  return !m.wakeable;
}

/**
 * Where a card pinned to a forbidden machine goes: the best allowed machine
 * with free room (the same order as the overflow), or `null` meaning "this
 * machine" when none can take it.
 */
export function pickReassignTarget(
  machines: readonly OverflowMachine[],
  pinnedId: string,
  opts: OverflowChoice,
): OverflowMachine | null {
  const allowed = machines.filter((m) => m.id !== pinnedId && !machineForbidden(m, opts.wakeBlocked));
  return pickOverflowMachine(allowed, opts);
}

/** The idempotency key of a node's MIRROR card (`routes/nodes.ts`): it already runs where its origin sent it. */
const MIRROR_KEY_PREFIX = "node-run:";

/**
 * Whether a card may leave this machine at all, before any clock: the board's
 * switch, the two "this Mac only" marks, where the card runs today, and the
 * three cards whose run is bound to this machine:
 *  - a DELEGATED card: its authority names this machine (`policy.machineId`),
 *    and over there it would be parked as no longer valid;
 *  - a MIRROR card (`node-run:`): this machine is already the node another
 *    one sent it to, and sending it on would hand a third machine a run the
 *    origin is polling here;
 *  - a card with work never committed (`deliveryUncommittedFiles`, or
 *    `priorUncommittedFiles` once a review sent it back to the queue): what is
 *    not committed cannot be pushed, so the run over there would start without it;
 *  - a PLAN-FIRST card (`planFirst`): the "plan first, implement nothing"
 *    instruction is written only into the local prompt, and `CreateRunBody`
 *    does not carry it, so over there it would be implemented without an
 *    approved plan. Those cards stay here (decision of 31/10/2026).
 */
/**
 * A card whose text names this Mac's own files (the home folder, launchd): a node has none of them, and the run
 * comes back empty. Measured 10/11: five cards on <harness-home> came back empty from the PC twice in 2-5 min.
 *
 * REGEX FALLBACK ONLY. It cannot tell "the task must TOUCH this path" from
 * "the task QUOTES this path as an example of something else" — measured
 * 26/11: 3 of 10 "Mac only" cards in the overflow queue only cited a path to
 * describe a bug elsewhere in the project, and this regex held them here for
 * no reason. `requiresThisMachine` below prefers the classifier's own read
 * (`dispatchLocality`, which DOES read the context) and only reaches this
 * regex when the classifier never answered for that task.
 */
const MAC_ONLY_PATH = /(^|[\s`'"(])(~\/|\/Users\/)|\bLaunchAgents\b|\blaunchd\b|\blaunchctl\b/;
export function namesMacOnlyPaths(task: { text?: string | null; description?: string | null }): boolean {
  return MAC_ONLY_PATH.test(`${task.text ?? ""}\n${task.description ?? ""}`);
}

/**
 * Names that are bound to this machine whatever a classifier says: the OS
 * service managers, the user library and the server's own env file. A card
 * that names one of them cannot be moved on a mislabelled "generic" verdict.
 */
const HARD_MAC_ONLY = /\bLaunchAgents\b|\blaunchd\b|\blaunchctl\b|~\/Library\b|\.topics\/\.env\b/;

/** Why a card is bound to this machine: `hard-name`, the classifier's `verdict`, the `path` regex fallback, or `null`. */
export type MachineBindingSource = "hard-name" | "verdict" | "path";

export function machineBindingSource(task: {
  text?: string | null;
  description?: string | null;
  dispatchLocality?: TaskLocality | null;
}): MachineBindingSource | null {
  if (HARD_MAC_ONLY.test(`${task.text ?? ""}
${task.description ?? ""}`)) return "hard-name";
  if (task.dispatchLocality != null) return task.dispatchLocality === "local" ? "verdict" : null;
  return namesMacOnlyPaths(task) ? "path" : null;
}

/**
 * Whether a card's work is bound to THIS machine's own files outside every
 * repo. A hard name always binds; otherwise the classifier's verdict
 * (`dispatchLocality`, read once and remembered on the row) wins over the
 * blunt `namesMacOnlyPaths` regex, which only answers when the classifier
 * never spoke for this task.
 */
export function requiresThisMachine(task: {
  text?: string | null;
  description?: string | null;
  dispatchLocality?: TaskLocality | null;
}): boolean {
  return machineBindingSource(task) !== null;
}

export function overflowEligible(
  task: {
    machineId: string | null;
    stayLocal?: boolean;
    delegated?: boolean;
    claudeTaskId?: string | null;
    deliveryUncommittedFiles?: number | null;
    priorUncommittedFiles?: number | null;
    planFirst?: boolean;
    text?: string | null;
    description?: string | null;
    dispatchLocality?: TaskLocality | null;
  },
  board: { dispatchOverflow?: boolean; dispatchStayLocal?: boolean },
  localMachineId: string | null,
): boolean {
  if (board.dispatchOverflow === false || board.dispatchStayLocal) return false;
  if (task.stayLocal || task.delegated || task.planFirst) return false;
  if (requiresThisMachine(task)) return false;
  if (task.claudeTaskId?.startsWith(MIRROR_KEY_PREFIX)) return false;
  if ((task.deliveryUncommittedFiles ?? 0) > 0 || (task.priorUncommittedFiles ?? 0) > 0) return false;
  return task.machineId == null || (localMachineId != null && task.machineId === localMachineId);
}

/**
 * The one line on the card and in the thread: where it went and why. The card
 * moves because a MACHINE had a free seat, not because the Mac's floor held
 * it, so the line says nothing about a full Mac: this move happens whether or
 * not the Mac is full.
 */
export function overflowNoteImmediate(machineName: string): string {
  return `Spostata su ${machineName}: c'era un posto libero lì. Per tenerla sul Mac segnala «solo Mac» sulla card o sulla board: ` +
    `scegliere a mano questo Mac come macchina non basta, vale come la macchina predefinita.`;
}

/** The line on a card moved off a machine that cannot run it. */
export function reassignNote(fromName: string, toName: string | null): string {
  return `Spostata da ${fromName} a ${toName ?? "questo Mac"}: quella macchina non può accendersi o non prende più card, ` +
    `e la card sarebbe rimasta in coda senza fine.`;
}

/** What the overflow reads of one row of the machine store. */
export interface OverflowMachineRow {
  id: string;
  name: string;
  baseUrl: string | null;
  status: string;
  /** Declared cards-at-once, when the person set one. */
  slots?: number | null;
  /** Models the node reported on its last probe. */
  models?: readonly string[] | null;
}

/**
 * THE WIRING of `DispatcherDeps.overflowMachines` (server.ts): the store's rows
 * with an address, as overflow targets. The cloud row has no heartbeat of its
 * own: it is online only while the cloud is enabled here, its row says so and
 * the account has an active cloud environment (`environmentOk` false = known to
 * have none; `null` = not asked yet). A paired node is online by its heartbeat,
 * and a sleeping one is wakeable while a `node-run` hook is declared.
 */
export function overflowMachinesFrom(input: {
  rows: readonly OverflowMachineRow[];
  isCloud: (baseUrl: string) => boolean;
  cloudEnabled: boolean;
  environmentOk: boolean | null;
  wakeable: boolean;
}): OverflowMachine[] {
  const out: OverflowMachine[] = [];
  for (const m of input.rows) {
    if (!m.baseUrl) continue;
    out.push(input.isCloud(m.baseUrl)
      ? { id: m.id, name: m.name, kind: "cloud", online: input.cloudEnabled && m.status === "online" && input.environmentOk !== false, ...(input.environmentOk === false ? { refused: true } : {}) }
      : { id: m.id, name: m.name, kind: "node", online: m.status === "online", wakeable: input.wakeable, ...(m.slots != null ? { slots: m.slots } : {}), ...(m.models ? { models: m.models } : {}) });
  }
  return out;
}

/**
 * THE WIRING of `DispatcherDeps.githubOriginOf` (server.ts): the project's
 * origin resolves to a GitHub `owner/repo`. No origin, or a lookup that throws,
 * is "no": Cloud is then never chosen for it.
 */
export async function githubOriginFrom(
  origin: string | null,
  resolveSlug: (origin: string) => Promise<string | null> | string | null,
): Promise<boolean> {
  if (!origin) return false;
  try { return !!(await resolveSlug(origin)); } catch { return false; }
}
