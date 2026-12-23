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
 * runs alive here) takes nothing more, and one round sends each machine at most
 * `OVERFLOW_MAX_PER_ROUND` cards: a full Mac must not empty its queue onto a PC
 * that has its own floor.
 *
 * A card that already has a branch (`carriedBranch`: its delivery branch, or
 * the `prior_branch` kept when a review sent it back to the queue) carries it:
 * the remote run starts FROM that branch, pushed to origin first. A branch that
 * cannot reach origin keeps the card here (`overflowBranchReady`).
 */
import { citedCardAttachments } from "./mac-bridge";
import { CLAUDE_CODING_PROVIDERS, taskModelSelection } from "../../shared/task-coding-models";
import { missingCapabilities, osOfPlatform, type MachineCapabilities } from "./machine-capabilities";
import { DEFAULT_WORKTREE_DISK_FLOOR_GB } from "../../shared/worktree-settings";

/**
 * How many overflowed or hand-sent cards a machine runs at once before the
 * overflow stops adding: no node declares a capacity yet, so this is the
 * declaration. `slots` on the machine overrides it.
 */
export const OVERFLOW_SLOTS: Readonly<Record<OverflowMachine["kind"], number>> = { cloud: 4, node: 2 };

/** How many cards a single round may send to ONE machine (MACHINE-71): a full Mac does not empty its queue onto a node with its own floor, and a cloud with many free seats is not fed one card a round. */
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
  /** Free disk the node last reported, in GB; absent = not reported, which never closes it. */
  freeDiskGb?: number;
  /** CPU busy % the node last reported; absent = not reported, which opens no seat. */
  cpuBusyPercent?: number;
  /** A node only: its daemon declared `resourceReport: 1` on its last probe, so the fail-closed rule applies (MACHINE-35). */
  resourceReport?: true;
  /** A node only: its daemon does not declare the RAM+CPU report, so main's seats apply; the client words it. */
  daemonOutdated?: true;
  /** The CPU gate after hysteresis (`cpuGateClosed`); absent = unknown, which opens no seat. */
  cpuClosed?: boolean;
  /** When the older of the RAM and CPU readings arrived (epoch ms); absent or stale = no new seat. */
  resourcesAtMs?: number;
  /** Cards sent to this node since that reading: they are not in its free RAM yet. */
  sentSinceReading?: number;
  /** A node only: the machine reported no RAM figure, so its declared slots apply; the client words it (never zero in silence). */
  ramUnreported?: true;
  /** A node only: its disk is under the dispatch floor, the reason its seats are 0; the client words it (never zero in silence). */
  diskUnderFloor?: DiskUnderFloor;
  /** Coding model ids the node reported it runs; absent = not reported, which never excludes it. */
  models?: readonly string[];
  /** Coding runtimes the node reported ready (`codex`, `jcode`...); absent = not reported, which excludes it for a card that needs one. */
  runtimes?: readonly string[];
  /** MACHINE-20: what the machine has; a declared card goes only where nothing is missing. */
  capabilities?: MachineCapabilities;
  /** A node only: when its last heartbeat arrived (epoch ms); absent = unknown, which never reads as silent. */
  lastHeartbeatMs?: number;
}

/** A cloud session: a Linux box with the repo, and nothing of ours reported on it. */
const CLOUD_CAPABILITIES: MachineCapabilities = { os: "linux", tools: [], secrets: [] };

/** Whether a machine has everything a declared card needs (an undeclared card fits anywhere). */
export function machineFitsRequires(m: Pick<OverflowMachine, "capabilities">, requires: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(requires) || requires.length === 0) return true;
  return missingCapabilities(m.capabilities ?? null, requires).length === 0;
}

/** Free RAM kept for the node's own use. */
const NODE_RESERVE_MB = 4096;
/**
 * What one more card is priced at on a node, in MB: the list price of a card
 * (`AGENT_COST_FLOOR_MEM_GB`, 4 GB) until the measured card weight reaches the
 * nodes. Never the 150 MB of a bare reasoning session: a card on a node runs a
 * CLI, its tools and its gates.
 */
export const NODE_CARD_PRICE_MB = 4096;
/**
 * CPU hysteresis, in busy %: a node closes at 60 (the threshold `offload`
 * applies to the PC, `OFFLOAD_MAX_PC`) and reopens only under 50, so a node
 * hovering at the line does not flap open and shut on every heartbeat.
 */
export const NODE_CPU_CLOSE_PERCENT = 60;
export const NODE_CPU_REOPEN_PERCENT = 50;
/** New cards a node may take per fresh reading, whatever its room: growth is stepped, like an HPA scale-up policy. */
export const NODE_STEP_PER_READING = 2;
/** The primary probes every node every 30 s; a reading older than two probes no longer opens a seat. */
export const NODE_READING_MAX_AGE_MS = 2 * 30_000;
/** The cap on a node's cards: no declared figure lifts it. */
export const NODE_SAFETY_CEILING = 50;

/** Legacy daemons: the seats main computed before MACHINE-35 (declared, or running + RAM at 150 MB a card up to max(declared, 50)). */
const LEGACY_CARD_MB = 150;
function legacyNodeSlots(m: OverflowMachine, running: number, declared: number): number {
  if (m.freeMemoryMb === undefined) return declared;
  const ceiling = Math.max(declared, NODE_SAFETY_CEILING);
  const extra = Math.max(0, Math.floor((m.freeMemoryMb - NODE_RESERVE_MB) / LEGACY_CARD_MB));
  return Math.min(ceiling, Math.max(0, running) + extra);
}

/**
 * Cards sent to each node since its last RAM/CPU reading: they are not in its
 * free RAM yet, so they spend the step that reading opened (MACHINE-35). A new
 * reading (a new `resourcesAtMs`) starts the count again.
 */
export function createSentLedger() {
  const sent = new Map<string, { at: number; n: number }>();
  const countFor = (m: OverflowMachine) => {
    const s = sent.get(m.id);
    return s && s.at === m.resourcesAtMs ? s.n : 0;
  };
  return {
    withSent(m: OverflowMachine): OverflowMachine {
      return m.kind !== "node" || m.resourcesAtMs === undefined ? m : { ...m, sentSinceReading: countFor(m) };
    },
    noteSent(m: OverflowMachine): void {
      if (m.kind !== "node" || m.resourcesAtMs === undefined) return;
      sent.set(m.id, { at: m.resourcesAtMs, n: countFor(m) + 1 });
    },
  };
}

/** Whether a node's CPU gate is closed, given whether it was closed before (hysteresis, MACHINE-35). */
export function cpuGateClosed(busyPercent: number, wasClosed: boolean): boolean {
  if (busyPercent >= NODE_CPU_CLOSE_PERCENT) return true;
  if (busyPercent < NODE_CPU_REOPEN_PERCENT) return false;
  return wasClosed;
}

/**
 * Cards a machine may run now. Cloud: its declared seats. Node: the cards it
 * runs plus a STEP, and the step opens only on a fresh reading of BOTH its RAM
 * and its CPU: step = min(2 per reading minus the cards already sent on it,
 * cards its free RAM can price at `cardMb`, the predicted weight of the card
 * being placed (`dispatch-fleet-plan.ts`), 0 when the CPU gate is closed). No
 * reading, a stale one, or a CPU gate closed: no new card (fail closed). Never
 * above the ceiling, never under what runs (except a drain or a full disk).
 */
export function effectiveSlots(m: OverflowMachine, running = 0, now: number = Date.now(), cardMb: number = NODE_CARD_PRICE_MB): number {
  const declared = m.slots ?? OVERFLOW_SLOTS[m.kind];
  // A node whose disk is under the floor takes no new card: a full disk does not reabsorb itself.
  if (m.kind === "node" && m.freeDiskGb !== undefined && m.freeDiskGb < DEFAULT_WORKTREE_DISK_FLOOR_GB) return 0;
  if (m.kind !== "node") return declared;
  if (declared === 0) return 0; // an explicit drain stays a drain
  // REMOVE with `legacyNodeSlots` once every node declares the report.
  if (m.resourceReport !== true) return legacyNodeSlots(m, running, declared);
  const runs = Math.min(NODE_SAFETY_CEILING, Math.max(0, running));
  const fresh = m.resourcesAtMs !== undefined && now - m.resourcesAtMs <= NODE_READING_MAX_AGE_MS;
  if (!fresh || m.freeMemoryMb === undefined || m.cpuBusyPercent === undefined || m.cpuClosed !== false) return runs;
  const byRam = Math.max(0, Math.floor((m.freeMemoryMb - NODE_RESERVE_MB) / Math.max(1, cardMb)));
  // The reading is of free memory before the cards sent since: each of them already took its price out of it.
  const sent = Math.max(0, m.sentSinceReading ?? 0);
  const step = Math.max(0, Math.min(NODE_STEP_PER_READING - sent, byRam - sent));
  return Math.min(NODE_SAFETY_CEILING, runs + step);
}

/**
 * Does this machine lack the card's model? Only a node that REPORTED its models and a full model id
 * outside that list says yes: an alias (`sonnet`), an empty choice and a node that never reported
 * all read as «can run», because refusing on a guess would strand cards. A card that names a
 * runtime (`codex`, `jcode`) also needs that runtime reported ready there (MACHINE-45).
 */
export function machineLacksModel(m: OverflowMachine, selection: string | null | undefined): boolean {
  if (m.kind !== "node") return false;
  // Same reading as the runner: `gpt-*`, `codex` and `codex:`/`muse:` cards say nothing about a Claude list.
  const { provider, model: picked } = taskModelSelection(selection?.trim().toLowerCase());
  if (machineLacksRuntime(m, provider)) return true;
  if (!m.models || m.models.length === 0) return false;
  if (provider && !CLAUDE_CODING_PROVIDERS.includes(provider)) return false;
  const model = (picked ?? "").trim();
  if (!model || model === "auto" || model === "opus" || model === "sonnet" || model === "haiku") return false;
  return !m.models.some((id) => id.toLowerCase() === model);
}

/** Runtimes every node runs a Claude card with: a card on them goes wherever the model check allows. */
const DEFAULT_RUNTIMES: readonly string[] = ["topics", "claude-code"];

/**
 * Does this node lack the runtime the card names (`codex`, `jcode`, `muse`)? Fail closed: a node
 * that did not report its ready runtimes is not trusted with one (18/12/2026: Codex cards sent to a
 * node without Codex were refused there and parked after repeated failed starts). A Claude card,
 * or one with no runtime named, never lacks one.
 */
function machineLacksRuntime(m: OverflowMachine, provider: string | undefined): boolean {
  if (!provider || DEFAULT_RUNTIMES.includes(provider)) return false;
  return !(m.runtimes ?? []).some((r) => r.toLowerCase() === provider);
}

/**
 * Is this text a machine saying «I have no coding agent for that model»? It is a verdict on the
 * machine, not a failed start: the same card starts fine elsewhere. Matches the node's own words,
 * also those of a node that retried twice before parking.
 */
export function isModelUnavailable(text: unknown): boolean {
  const s = text instanceof Error ? text.message : typeof text === "string" ? text : "";
  return /No coding agent is available for model|selected coding runtime .* cannot run model|is unavailable\. Connect it in Settings before starting the task/i.test(s);
}

/** How long a machine that lacked a model stays skipped for that card. */
export const MODEL_SKIP_MS = 6 * 60 * 60_000;

/** What the overflow knows about one card when it chooses where to send it. */
export interface OverflowChoice {
  /** The Claude plan has credit (no provider hold, and the weekly verdict is not «over»). */
  cloudCredit: boolean;
  /** The cloud account burns faster than its pace and this card is not urgent: the cloud is not chosen for it. */
  cloudPaced?: boolean;
  /**
   * The weekly verdict (`cloud-quota.ts`) is a fresh «under the threshold»: the cloud,
   * when it has a seat, is chosen BEFORE any node (decision of 14/12/2026, saving).
   * Absent or false = the previous order, nodes first.
   */
  cloudFirst?: boolean;
  /** The project's origin is a GitHub repository: the cloud clones nothing else. */
  githubOrigin: boolean;
  /** The card's model, or the board's: the cloud runs only Claude models. */
  model: string | null;
  /** Live cards on that machine (Todo or in progress, this round's moves included). */
  load: (machineId: string) => number;
  /** A machine, node or cloud, with a breaker open (`wake-breaker.ts`): not chosen for now. */
  wakeBlocked?: (machineId: string) => boolean;
  /** What the card declared it needs (`requires`): a machine missing any of it is not chosen when reassigning. */
  requires?: readonly string[] | null;
  /** The card's predicted weight in MB (`predictCardMb`): a node's free RAM is priced at it. Absent = the list price. */
  cardMb?: number;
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
  // `auto` (a board's `claude-code:auto`) is no choice: the cloud's own default runs it.
  return !model || model === "auto" || model === "opus" || model === "sonnet" || model === "haiku" || model.startsWith("claude-");
}

/** Linux nodes first: the server box has the toolchain; a Windows PC sleeps and lacks tools. */
const NODE_OS_RANK: Readonly<Record<string, number>> = { linux: 0, macos: 1, windows: 2 };

/**
 * The order nodes are tried in, stable whatever heartbeat arrived last (11/12: the PC,
 * listed first 3 times in 5, took half the cards with the Linux node free): Linux before
 * any other OS, then the most free seats, then the id.
 */
export function nodePreference(load: (machineId: string) => number) {
  const free = (m: OverflowMachine) => effectiveSlots(m, load(m.id)) - load(m.id);
  const rank = (m: OverflowMachine) => NODE_OS_RANK[m.capabilities?.os ?? ""] ?? 3;
  return (a: OverflowMachine, b: OverflowMachine) =>
    rank(a) - rank(b) || free(b) - free(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * The machine a held card goes to, or `null` when there is none. The cloud
 * first when `cloudFirst` says its weekly quota is fresh and under the threshold
 * (and it has a seat, credit, a GitHub origin, a Claude model). Otherwise an online
 * node first, in `nodePreference` order (never the store's heartbeat order),
 * then the cloud when it can take this card (credit, a GitHub origin, a Claude
 * model). A sleeping node is never chosen here (`pickNodeToWake`). A machine
 * at its slots is skipped.
 */
export function pickOverflowMachine(
  machines: readonly OverflowMachine[],
  opts: OverflowChoice,
): OverflowMachine | null {
  const room = (m: OverflowMachine) => opts.load(m.id) < effectiveSlots(m, opts.load(m.id), Date.now(), opts.cardMb);
  // A machine with a breaker open is never chosen, ONLINE included and the cloud
  // included: the heartbeat says the machine answers, not that a run starts there
  // (14/11: a cloud node online with a refusing hook, one card bounced 542 times
  // in 47 h). The cloud's breakers open too (its `node-run` hook, its buried runs),
  // and the remote lane takes an overflowed card off a blocked machine at once on
  // the word of this filter: chosen anyway, the card came back every tick (21/11).
  const online = machines.filter((m) => m.online && room(m) && !opts.wakeBlocked?.(m.id) && !machineLacksModel(m, opts.model));
  // Nodes first: fixed cost and many seats, while the cloud spends plan quota on 8 seats
  // (11/12: node at 0-2/50 while the cloud sat at 5-6/8). The cloud takes what no node can:
  // a card the caller already narrowed to the cloud, or every node full, offline or blocked.
  // Since 14/12/2026 the cloud goes first while its weekly quota is fresh and under the
  // placement threshold (`cloudFirst`): the plan quota is already paid for, so it is spent first.
  const cloudOk = opts.cloudCredit && !opts.cloudPaced && opts.githubOrigin && cloudRunsModel(opts.model);
  const cloud = cloudOk ? online.find((m) => m.kind === "cloud") ?? null : null;
  if (cloud && opts.cloudFirst) return cloud;
  const node = online.filter((m) => m.kind === "node").sort(nodePreference(opts.load))[0];
  return node ?? cloud;
}

/**
 * The sleeping node worth a wake probe, or `null`. Waking and assigning are separate: a sleeping
 * node is never a target (`pickOverflowMachine`), the card waits and the node is only woken,
 * at the pace of `wakeProbe`; the card goes there once the node beats.
 */
export function pickNodeToWake(
  machines: readonly OverflowMachine[],
  opts: Pick<OverflowChoice, "model" | "load"> & { due: (machineId: string) => boolean },
): OverflowMachine | null {
  return machines.find((m) => m.kind === "node" && !m.online && m.wakeable && opts.due(m.id)
    && opts.load(m.id) < effectiveSlots(m, opts.load(m.id)) && !machineLacksModel(m, opts.model)) ?? null;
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

/** How long an offline node may stay silent before a card pinned to it is moved elsewhere. */
export const MACHINE_MUTE_MS = 15 * 60_000;

/** An offline node whose last heartbeat is older than `MACHINE_MUTE_MS`; the cloud row and an unknown heartbeat never are. */
export function machineMute(m: OverflowMachine, now: number): boolean {
  if (m.kind !== "node" || m.online || m.lastHeartbeatMs === undefined) return false;
  return now - m.lastHeartbeatMs > MACHINE_MUTE_MS;
}

/**
 * Why a card pinned to a mute machine must stay there, or null when it may move:
 * «this Mac only», a `requires` no other machine satisfies, or a text that names the machine.
 */
export function pinBoundReason(
  task: { stayLocal?: boolean | null; requires?: readonly string[] | null; text?: string | null; description?: string | null },
  pinned: Pick<OverflowMachine, "name">,
  others: readonly Pick<OverflowMachine, "capabilities">[],
): string | null {
  if (task.stayLocal) return "è segnata «solo questo Mac»"; // allow-italian: text a person reads
  if (Array.isArray(task.requires) && task.requires.length > 0 && !others.some((m) => machineFitsRequires(m, task.requires))) {
    return `chiede ${task.requires.join(", ")} e solo quella macchina lo ha`; // allow-italian: text a person reads
  }
  const name = pinned.name.trim().toLowerCase();
  if (name.length >= 3 && `${task.text ?? ""}\n${task.description ?? ""}`.toLowerCase().includes(name)) {
    return `il suo testo nomina ${pinned.name}`; // allow-italian: text a person reads
  }
  return null;
}

/** The one line when a card stays on a silent machine, and why. */
export function pinBoundNote(machineName: string, reason: string): string {
  return `Resta su ${machineName} anche se non risponde: ${reason}.`; // allow-italian: text a person reads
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
  const allowed = machines.filter((m) => m.id !== pinnedId && !machineForbidden(m, opts.wakeBlocked) && machineFitsRequires(m, opts.requires));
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
 * comes back empty. The channel store of the messaging service (`channels.sqlite`, `jarvis-channels`, `com.jarvis.*`, `reliability.py`) lives on the Mac too: a node cannot measure it (card 4c870665). Measured 10/11: five cards on <harness-home> came back empty from the PC twice in 2-5 min.
 */
const MAC_ONLY_PATH = /(^|[\s`'"(])(~\/|\/Users\/)|\bLaunchAgents\b|\blaunchd\b|\blaunchctl\b|\bchannels\.sqlite\b|\bjarvis-channels\b|\bcom\.jarvis\.|\breliability\.py\b/;
/**
 * A card that SAYS it needs macOS in its own words («serve macOS», «solo su Mac», «giro su Mac», «needs a Mac»,
 * «macOS only», a macOS-only tool). Agents open such cards from a node for the Mac round (card 6fb9b4dd): without
 * a declared `requires` the text is all the dispatcher has, and a Linux or Windows node would take the card and
 * come back empty. A card that declared `requires` never gets here (the declaration is the whole answer).
 */
const MAC_ONLY_DECLARED = new RegExp([
  String.raw`\b(?:serve|servono|richiede|richiedono|necessita)\s+(?:di\s+)?(?:macOS|(?:il\s+|un\s+)?Mac\b)`, // allow-italian: the words a card is written with
  String.raw`\b(?:solo|soltanto|esclusivamente)\s+(?:su|con|per)\s+(?:macOS|(?:il\s+|un\s+)?Mac\b)`, // allow-italian: the words a card is written with
  String.raw`\b(?:giro|prova|verifica|test|run|round)\s+(?:su|sul|on(?:\s+the)?)\s+(?:macOS|Mac\b)`, // allow-italian: the words a card is written with
  String.raw`\b(?:needs?|requires?)\s+(?:macOS|(?:a\s+|the\s+)?Mac\b)`,
  String.raw`\b(?:macOS|Mac)[- ]only\b`,
  String.raw`\bonly\s+(?:on|for|with)\s+(?:macOS|(?:a\s+|the\s+)?Mac\b)`,
  String.raw`\b(?:xcodebuild|xcrun|osascript|simctl)\b`,
].join("|"), "i");
export function namesMacOnlyPaths(
  task: { text?: string | null; description?: string | null },
  repo?: { root?: string | null; home?: string | null },
): boolean {
  return macOnlyMatch(task, repo) != null;
}


const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What the text rule matched, or null. A path inside the card's own project
 * repo never counts (absolute or `~/` form): the node has the repo too.
 */
export function macOnlyMatch(
  task: { text?: string | null; description?: string | null },
  repo?: { root?: string | null; home?: string | null },
): string | null {
  let text = `${task.text ?? ""}\n${task.description ?? ""}`;
  const root = repo?.root?.replace(/\/+$/, "");
  if (root) {
    const forms = [root];
    const home = repo?.home?.replace(/\/+$/, "");
    if (home && root.startsWith(`${home}/`)) forms.push(`~${root.slice(home.length)}`);
    for (const f of forms) text = text.replace(new RegExp(`${escapeRe(f)}(?=$|[/\\s\`'"),.:;])[^\\s\`'")]*`, "g"), " ");
  }
  const declared = MAC_ONLY_DECLARED.exec(text);
  const m = MAC_ONLY_PATH.exec(text);
  if (!m && declared) return declared[0];
  if (!m) {
    // Another card's attachments live under this machine's media folder, which a node never receives.
    return citedCardAttachments(text);
  }
  const at = m.index + (m[1]?.length ?? 0);
  return text.slice(at).split(/[\s`'")]/)[0] || m[0].trim();
}

/** The opening of the text-rule line: the slot `addComment` replaces. */
export const TEXT_HOLD_OPENING = "Resta su questa macchina: il testo cita"; // allow-italian: text a person reads

/** The one line on a card the text rule keeps here, with what it matched and how to free it. */
export function textHoldNote(matched: string): string {
  return `${TEXT_HOLD_OPENING} ${matched}, che di solito sta solo qui. ` + // allow-italian: text a person reads
    "Se la card non deve toccare i file di questa macchina, dichiara cosa le serve (requires, anche vuoto) e potrà andare su un'altra."; // allow-italian: text a person reads
}

/** The one line when the classifier says the card must touch this machine's own files outside its repo. */
export function verdictHoldNote(): string {
  return `${TEXT_HOLD_OPENING} file di questa macchina fuori dal repo, e il classificatore dice che la card deve toccarli: per questo resta qui.`; // allow-italian: text a person reads
}

/** The requirement list a card declared, or null when it declared none. */
function declaredRequires(task: { requires?: readonly string[] | null }): readonly string[] | null {
  return Array.isArray(task.requires) ? task.requires : null;
}

/** Words that say a card talks to GitHub through `gh` or reads CI runs from it. */
const GH_TEXT = /(^|[^\w-])gh (auth|run|pr|api|issue|workflow|release)\b|ci-queue-report|github actions/i;

/** Words that make a nearby before/after a pair of pictures: without one it may be two timings or two counts. */
const IMAGE_WORD = String.raw`\b(?:screen ?shots?|screens?|photos?|pictures?|images?|visual(?:ly)?|visiv[aeio]|videos?|captures?|cattur[ae]|side[- ]by[- ]side|affianc(?:a|are|at[aeio])|foto|immagin[ei]|schermat[ae]|(?:375|390|1440)(?:px)?)\b`; // allow-italian: the words a card is written with
const BEFORE_AFTER = String.raw`\b(?:prima\s*(?:\/|e)\s*(?:il\s+)?dopo|before\s*(?:\/|and)\s*after)\b`; // allow-italian: the words a card is written with
/** How far on the same line an image word may sit from the before/after it explains. */
const NEAR = String.raw`[^\n]{0,40}?`;

/** A card whose own text asks for a visual proof (screenshots, `visual-proof.json`): a node has no browser to take it. */
const VISUAL_PROOF_TEXT = new RegExp([
  String.raw`\bscreen ?shots?\b|visual[- ]proof|prova visiva`, // allow-italian: the words a card is written with
  `${IMAGE_WORD}${NEAR}${BEFORE_AFTER}`,
  `${BEFORE_AFTER}${NEAR}${IMAGE_WORD}`,
  String.raw`\b(?:a|at)\s+1440\b.{0,20}\b375\b`,
  String.raw`\b(?:foto|immagini|screens?)\s+(?:prima|before)\b`, // allow-italian: the words a card is written with
].join("|"), "i");

/**
 * What a card needs from a machine (MACHINE-20): its declared list, or, when it
 * declared none, `tool:gh` if its title, description or bar call `gh` or read the CI.
 * A visual proof asked in the text or the bar adds `tool:browser`, even to a declared
 * (or empty) list: a node with no browser would deliver «no photo» every time.
 */
export function effectiveRequires(
  task: { requires?: readonly string[] | null; text?: string | null; description?: string | null; bar?: string | null },
): readonly string[] | null {
  const all = `${task.text ?? ""}\n${task.description ?? ""}\n${task.bar ?? ""}`;
  const declared = declaredRequires(task);
  const base = declared ?? (GH_TEXT.test(all) ? ["tool:gh"] : null);
  if (!VISUAL_PROOF_TEXT.test(all) || base?.includes("tool:browser")) return base;
  return [...(base ?? []), "tool:browser"];
}

/** Whether the bridge, when on, can carry what keeps this card on the Mac (`mac-bridge.ts#bridgeCovers`). */
export interface MacBridgeCheck { covers: (task: { text?: string | null; description?: string | null }) => boolean }

/**
 * An undeclared card the text rules keep on this Mac: it names the Mac's own
 * files or asks for a visual proof. Such a card leaves only through the bridge,
 * so only to the cloud (a paired node has neither those files nor the bridge).
 */
export function needsMacBridge(
  task: { text?: string | null; description?: string | null; bar?: string | null; requires?: readonly string[] | null },
  repo?: { root?: string | null; home?: string | null },
): boolean {
  const declared = declaredRequires(task);
  const visual = VISUAL_PROOF_TEXT.test(`${task.text ?? ""}\n${task.description ?? ""}\n${task.bar ?? ""}`);
  // A declared list replaces the path rule, but not the visual proof: without tool:browser a node cannot take the photo.
  if (declared != null) return visual && !declared.includes("tool:browser");
  return namesMacOnlyPaths(task, repo) || visual;
}

export function overflowEligible(
  task: {
    machineId: string | null;
    stayLocal?: boolean;
    delegated?: boolean;
    /** SCHED-14: a registry agent's card runs in that agent's workspace on this machine. */
    agentId?: string | null;
    claudeTaskId?: string | null;
    deliveryUncommittedFiles?: number | null;
    priorUncommittedFiles?: number | null;
    planFirst?: boolean;
    text?: string | null;
    description?: string | null;
    /** MACHINE-20: a declared list (even empty) replaces the text rule. */
    requires?: readonly string[] | null;
  },
  board: { dispatchOverflow?: boolean; dispatchStayLocal?: boolean },
  localMachineId: string | null,
  repo?: { root?: string | null; home?: string | null },
  bridge?: MacBridgeCheck,
): boolean {
  if (board.dispatchOverflow === false || board.dispatchStayLocal) return false;
  if (task.stayLocal || task.delegated || task.planFirst) return false;
  // SCHED-14: the agent's workspace exists only here; a node would run the card in a board worktree.
  if (task.agentId) return false;
  // What would keep the card here is the Mac's own files or a visual proof: the
  // bridge (`mac-bridge.ts`) carries both to the cloud, and only to the cloud.
  if (needsMacBridge(task, repo) && !bridge?.covers(task)) return false;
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
export function reassignNote(fromName: string, toName: string | null, muteMinutes?: number): string {
  if (muteMinutes !== undefined) {
    return `Spostata da ${fromName} a ${toName ?? "questo Mac"}: ${fromName} non dà segni di vita da ${muteMinutes} minuti.`;
  }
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
  /** The node's daemon declared the RAM+CPU report on its last probe. */
  resourceReport?: boolean | null;
  /** Models the node reported on its last probe. */
  models?: readonly string[] | null;
  /** Coding runtimes the node reported ready on its last probe. */
  runtimes?: readonly string[] | null;
  /** Free RAM the node reported on its last probe, in MB; absent = not reported. */
  freeMemoryMb?: number | null;
  /** Free disk the node reported on its last probe, in GB; absent = not reported. */
  freeDiskGb?: number | null;
  /** CPU busy % the node reported on its last probe; absent = not reported. */
  cpuBusyPercent?: number | null;
  /** The CPU gate after hysteresis. */
  cpuClosed?: boolean | null;
  /** When the older of the RAM and CPU readings arrived, epoch ms. */
  resourcesAtMs?: number | null;
  /** MACHINE-20: what the node reported it has; absent = never reported. */
  capabilities?: MachineCapabilities | null;
  /** The OS column of the row (`darwin`, `linux`, `win32`), the fallback when nothing was reported. */
  platform?: string | null;
  /** ISO time of the node's last heartbeat; absent or unreadable = never seen. */
  lastHeartbeatAt?: string | null;
}

/** Free and floor GB of a node closed by its disk: data only, the client turns it into words in the user's language. */
export interface DiskUnderFloor { freeGb: number; floorGb: number }

/** The disk figures of a node under the floor that closes it to new cards; null when the disk is fine or not reported. */
export function diskUnderFloor(freeDiskGb: number | null | undefined): DiskUnderFloor | null {
  if (freeDiskGb == null || freeDiskGb >= DEFAULT_WORKTREE_DISK_FLOOR_GB) return null;
  return { freeGb: freeDiskGb, floorGb: DEFAULT_WORKTREE_DISK_FLOOR_GB };
}

function withDiskUnderFloor(freeDiskGb: number | null | undefined): { diskUnderFloor?: DiskUnderFloor } {
  const d = diskUnderFloor(freeDiskGb);
  return d ? { diskUnderFloor: d } : {};
}

/** The cloud row's seats: the measured number, unless the row declares a drain. */
function cloudSeats(declared: number | null | undefined, measured: number | null | undefined): { slots?: number } {
  if (declared === 0) return { slots: 0 };
  if (measured != null) return { slots: measured };
  return declared != null ? { slots: declared } : {};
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
  /**
   * Seats the cloud account was measured to take (0 while a quota refusal holds them down); null = not
   * measured. It beats the row's own number, which is capped at 8 like a real machine's, except a
   * deliberate drain (0).
   */
  cloudSlots?: number | null;
}): OverflowMachine[] {
  const out: OverflowMachine[] = [];
  for (const m of input.rows) {
    if (!m.baseUrl) continue;
    out.push(input.isCloud(m.baseUrl)
      ? { id: m.id, name: m.name, kind: "cloud", online: input.cloudEnabled && m.status === "online" && input.environmentOk !== false, ...(input.environmentOk === false ? { refused: true } : {}), ...cloudSeats(m.slots, input.cloudSlots), capabilities: CLOUD_CAPABILITIES }
      : { id: m.id, name: m.name, kind: "node", online: m.status === "online", wakeable: input.wakeable, ...(m.resourceReport === true ? { resourceReport: true as const } : { daemonOutdated: true as const }), ...(m.slots != null ? { slots: m.slots } : {}), ...(m.models ? { models: m.models } : {}), ...(m.runtimes ? { runtimes: m.runtimes } : {}), ...(m.freeMemoryMb != null ? { freeMemoryMb: m.freeMemoryMb } : { ramUnreported: true as const }), ...(m.freeDiskGb != null ? { freeDiskGb: m.freeDiskGb } : {}), ...(m.cpuBusyPercent != null ? { cpuBusyPercent: m.cpuBusyPercent } : {}), ...(m.cpuClosed != null ? { cpuClosed: m.cpuClosed } : {}), ...(m.resourcesAtMs != null ? { resourcesAtMs: m.resourcesAtMs } : {}), ...withDiskUnderFloor(m.freeDiskGb), capabilities: m.capabilities ?? { os: osOfPlatform(m.platform), tools: [], secrets: [] }, ...(m.lastHeartbeatAt && Number.isFinite(Date.parse(m.lastHeartbeatAt)) ? { lastHeartbeatMs: Date.parse(m.lastHeartbeatAt) } : {}) });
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
