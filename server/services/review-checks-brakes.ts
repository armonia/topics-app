/**
 * THE TWO BRAKES OF A PRE-REVIEW ROUND THAT DO NOT LIVE IN THE COMMAND.
 *
 * `slot.ts` holds a command back while another run of the same gate is alive;
 * the governor pauses a run already going. Neither of them could stop a NEW
 * command from starting on a machine out of memory, and nothing stopped a
 * running tree when the server itself went away. Both are here, and
 * `runReviewChecks` (review-checks.ts) consults them around every command.
 */
import { SWAP_EPISODE_CALM_MS } from "../../shared/swap-freeze";
import { freezableRuns, type FreezableRun } from "./budget-governor";
import { ChecksInterruptedError } from "./checks-gate";
import { killProcessTree } from "../lib/process-tree";
import { swapReasonIt, swapSigns, type HeldMemory, type SwapVerdict } from "./mem-signal";
import { CHECKS_MEM_FLOOR_DEFAULT_GB } from "../../shared/checks-memory-floor";

/**
 * NO NEW CHECK STARTS UNDER THE MEMORY FLOOR, INTO SUSTAINED SWAP, OR IN A HERD.
 *
 * Every brake in front of a check counted something other than free memory:
 * the lanes of the gate (2 on 12 cores), the slots and names of `slot.ts`, the
 * load of the unit runner. The admission cannot price it either: a card is
 * admitted while memory is free and delivers tens of minutes later, and its
 * check tree is a child of the server, not of the session the admission
 * measured. Measured 15/09/2026: `availableMemGB` 5.9 with 9.9 GB of swap.
 *
 * The first version of this waiter released on the first reading over the
 * floor, and that morning typecheck, lint and deadcode were each released by
 * one poll at 5.0-6.0 GB while four commands of different deliveries left on
 * the same poll. So each declared command now waits, before it is spawned, for
 * (`releaseDecision`):
 *  - no sustained swap, with no fail-open: a round restarted after a swap
 *    interruption must not start straight into the thrash that is under way;
 *  - 120 s since a command of ANOTHER round was released, while it still runs:
 *    one release per window across rounds;
 *  - its turn: a round that has been waiting since before this wait began goes
 *    first. The next command of a round asks the moment the previous one exits,
 *    in the same microtask turn, while the other round only reads again at its
 *    next 5 s poll: without the turn a three-command round took the spacing
 *    back every time and the other round waited for its whole local phase
 *    (95 s instead of 35 with three 30 s commands);
 *  - a full 2-minute window whose lowest reading is over the floor.
 * The command's deadline is not running during the wait: it is armed at spawn.
 *
 * THE FLOOR HOLDS, CALM OR SWAPPING; WHAT DEPENDS ON THE VERDICT IS THE VALVE.
 * A first version of this moved the floor INSIDE the sustained branch, so that a
 * calm Mac under the floor started the command. An adversarial check ran it and
 * showed it did not weaken the floor, it deleted it: the sustained branch
 * already returns before the floor is read, so calm was the only state where the
 * floor had any force.
 *
 * THE FLOOR IS A SETTING, NOT A CONSTANT, and what it is worth is measured.
 * `MemoryFloor.floorGB` is a function read at every poll: the value lives on the
 * reserved '*' settings row (`checks_mem_floor_gb`), defaults to 3 GB
 * (`shared/checks-memory-floor.ts`) and `0` switches this whole branch off,
 * "measuring" included. It used to be `DISPATCH_MEM_FLOOR_NATIVE_GB` = 6, which
 * is the floor for ADMITTING AN AGENT - sized beside `GB_PER_AGENT_NATIVE` for
 * how much room one more session needs - borrowed by this brake and never
 * measured against a check. What a check actually costs, sampled every 250 ms on
 * 17/09/2026, one command at a time: `bun run lint` cold 1.91 GB (the most
 * expensive command on this machine), `typecheck` cold 1.31, `static-rails`
 * 0.31, `check:deadcode` 0.33; cold is what counts, because `.cache/checks` is
 * not tracked and an agent's worktree always starts without it. Six gigabytes
 * held the round back in 86.2% of 1828 `[memsig]` readings while the lowest
 * reading in the whole log was 2.7 GB: a brake that always fires is a timer in
 * disguise.
 *
 * AND THE REASON WRITTEN HERE FOR THOSE 6 GB WAS FALSE, which is why the number
 * is now a setting with its measurement beside it. This header used to argue
 * that board `dancerooms-intq6i` declares `pnpm verify:all --only typecheck,unit`
 * as its only local check, "exactly the 4-11 GB tree this brake exists to keep
 * off an empty Mac". That script does not exist in that repo - it has `verify`
 * and `verify:product` - so the command exits 254 in 275 ms holding 2 MB, and
 * has been red every round for days. The same paragraph priced tsc at 460 MB and
 * a vite build at 316 MB with no measurement behind either figure.
 *
 * TWO ROADS ARE CLOSED, and they are written down so they are not reopened.
 * DELETING the floor was refuted by replaying the 1828 readings through
 * `releaseDecision`: between `floorGB: 6` and `floorGB: 0` the decision differs
 * in 1157 of them (63.3%), every one at `swap=calm`, and those states are
 * measurably worse machines (swap used p50 7.8 GB against 3.4 where the floor
 * lets through). This is the only brake that decides anything in the two thirds
 * of the log where the swap verdict is silent. Making `swapVictim` read a run's
 * PEAK instead of its latest sample was refuted too: what a SIGKILL gives back is
 * the CURRENT footprint (`treeFootprintKB` sums `phys_footprint`, resident plus
 * compressed), so a tsc that peaked at 1.31 GB and now sits at 0.4 returns 0.4 -
 * killing it would burn one of a delivery's two interruptions for nothing.
 *
 * IT FAILS OPEN AFTER A BUDGET SPENT ACROSS THE ROUND, whatever holds it - swap
 * included, which it did not do before. A sustained verdict used to be
 * self-limiting: it implied a debt growing by at least 0.5 GB/min, a state no
 * machine holds for long. The ceiling door (`mem-signal.ts`) removes that
 * invariant, and the ceiling is where this Mac LIVES: 566 of the 874 `[memsig]`
 * lines of 15-16/09 sit over 90% of the swap file, and the longest unbroken
 * sustained episode goes from 4 minutes under the old rule to 19 under the new
 * one. A brake with no way out is not a brake: the swap branch sat in front of
 * the budget, so one chronic false positive held every checks round for ever,
 * and a round that never starts records no verdict at all - the delivery just
 * goes round again (`checks-gate.ts`). Memory that cannot be measured (off
 * macOS) never waits.
 *
 * THAT BUDGET IS THREE MINUTES WHEN THE FLOOR HOLDS A CALM MAC, thirty when the
 * Mac is swapping, because the two waits do not buy the same thing. Under thrash
 * the machine is giving memory back and waiting works. On a calm Mac the reading
 * improves only when somebody frees memory by hand, and until they do it does not
 * improve for hours: over the 1589 `[memsig]` windows of 16-17/09/2026 that carry
 * a reading (07:27Z to 12:33Z, 29.1 hours) `held2m >= 6 GB` reads 241 times,
 * 15.2% of them, and the longest unbroken stretch UNDER the floor is 854 samples,
 * 16.2 hours end to end - it reopened when a person closed a parked UAT server
 * holding 3.3 GB. Thirty minutes and three end identically inside a stretch like
 * that, which is where this Mac spends most of its day; the 15.2% is why the
 * floor keeps a budget at all instead of being read once and given up on. An
 * earlier draft of this paragraph said 15.5% of 1553 and "about fourteen hours":
 * the share was counted against lines rather than readings and the stretch was
 * converted from its sample count instead of its timestamps. Measured on card c4f53a85
 * (23:41:29Z-00:26Z of 16-17/09), the first delivery to go through the CI rows:
 * four local commands, 80 s of execution inside a 32-minute round, `swap=calm`
 * in 40 of the 42 samples that were under the floor - typecheck released by the
 * budget, `check:deadcode` and `static-rails` never waiting at all because the
 * round had already spent it.
 * Not less than three: `swapVerdict` needs a base sample at least
 * `SWAP_WINDOW_MS` (60 s) old, and the ceiling door a further window before it,
 * so a thrash that starts right after a release is invisible for 60-120 s. Three
 * minutes leaves the verdict one full window to see it, and stays clear of the
 * 120 s release spacing, which is not cut short by this budget at all: the short
 * valve applies only when what holds the round is the floor on a calm Mac.
 *
 * AND THE TWO BUDGETS ARE SPENT APART, one clock each. Pooled in a single
 * `spentMs`, the wait of one condition paid for the other: a round that spent ten
 * minutes in sustained swap, with its reading unchanged at 5.2 GB under a 6 GB
 * floor, was released THE INSTANT the verdict turned calm - the ten minutes it
 * had spent waiting for the swap already covered the three-minute valve, so the
 * floor never held it at all. An episode of thrash bought the round its exemption
 * from the floor for the rest of the round, which is the opposite of what either
 * brake is for. What a wait buys is what it waited FOR: time spent on the swap is
 * charged to the thirty-minute budget, time spent under the floor on a calm Mac
 * to the three-minute one, and each command's wait is charged to the condition in
 * force while it elapsed, not to the one it ends on.
 *
 * SO THE ROUND'S OWN CEILING IS THE TWO BUDGETS ADDED, and that is on purpose.
 * With one clock the round could not wait longer than `maxWaitMs`; with a clock
 * each it can wait `maxWaitMs` on everything else AND the calm floor's three
 * minutes on top - 33 minutes in production, where the floor is mounted
 * (`server.ts`) without a `maxWaitMs` and takes the 30-minute default. It is the
 * price of not letting one condition pay for the other: a swap that ends at the
 * twenty-ninth minute leaves a floor that has held the round for zero seconds,
 * and charging it the swap's wait is exactly the exemption the two clocks exist
 * to remove. Three minutes is what that costs in the worst case.
 * And `maxWaitMs` can only SHORTEN the calm valve, never lengthen it: the budget
 * is `Math.min(MEMORY_WAIT_CALM_MAX_MS, maxWaitMs)`, so a caller asking for an
 * hour still gets three minutes on a calm Mac under the floor. There is no seam
 * to raise it, and nobody has asked for one: the floor is mounted once for the
 * whole server, and the three minutes are the answer to "how long is waiting for
 * a calm Mac worth", which does not change with the caller.
 */
export interface MemoryFloor {
  held: () => HeldMemory;
  swap: () => SwapVerdict;
  /**
   * Under this, a new command waits, calm or swapping. `0` = no floor at all.
   *
   * A FUNCTION AND NOT A NUMBER, like `held` and `swap` beside it, because it is
   * a SETTING now (`board_settings['*'].checks_mem_floor_gb`) and not a
   * constant: read at every poll, so moving it in the panel takes effect on the
   * next round instead of at the next restart. A number here would have been
   * captured at mount and quietly ignored every change.
   */
  floorGB: () => number;
  /** One-minute load divided by core count; above `LOAD_CEILING_PER_CORE` a new command waits. Absent = not read. */
  loadPerCore?: () => number;
  /** What one round may wait on anything but the floor of a calm Mac, before
   *  running anyway. Default `MEMORY_WAIT_MAX_MS`; the calm floor's own budget is
   *  `MEMORY_WAIT_CALM_MAX_MS`, or this one when this one is shorter. */
  maxWaitMs?: number;
  /** How often the signal is read again while waiting. */
  pollMs?: number;
  /**
   * When this server process started. Absent = no restart window. Within
   * `BOOT_GRACE_MS` of it, a round held by sustained swap does not fail open:
   * a restart (18 chats resuming at once) is when the Mac swaps hardest, and
   * the budget spent by then says nothing about the swap clearing.
   */
  bootedAt?: () => number;
  /** Test seams. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Thirty minutes, the same limit as a gate waiting for another run of itself
 *  (`defaultNameMaxWaitMs`). Added up, the waits of one round can outlast the 50
 *  minutes `update_task` polls; the verdict still lands, re-issued by the route
 *  (`pendingDeliveries`) once the client has given up. */
const MEMORY_WAIT_MAX_MS = 30 * 60_000;
/** The budget while the floor alone holds a Mac that is NOT swapping: see the
 *  third paragraph of the header. */
const MEMORY_WAIT_CALM_MAX_MS = 3 * 60_000;
const MEMORY_POLL_MS = 5_000;
/** After a restart the swap valve stays shut this long: the server went mute
 *  for 8 minutes when checks fail-opened into swap right after a land restart. */
export const BOOT_GRACE_MS = 10 * 60_000;
/** One release per window across rounds: the herd of 15/09 (four commands on one poll) cannot recur. */
export const RELEASE_SPACING_MS = 120_000;

/** The floor the server mounts for pre-review checks. Built here, not inline in the router, so a test can
 *  hold the boot-window wiring: a floor without `bootedAt` silently turns the restart cure off. */
/**
 * Where the check brakes READ the memory window. Only macOS, on purpose, even
 * though the card floor now measures Linux too (MACHINE-25, T21): these brakes
 * (120 s after boot, 120 s between deliveries, load 2 per core, 3 GB floor) are
 * calibrated on the Mac, and on the server the CI load passes 32 in 5.8% of the
 * samples, so a check would wait up to 30 minutes. On Linux a window that is not
 * measurable releases every command at once, which is what main did. Turning them
 * on there is an F1 decision (note on T21 in `nodo-principale-a-mano/tasks.md`).
 */
export function checksBrakesMeasure(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

const CHECKS_NOT_MEASURED: HeldMemory = { measurable: false, latestGB: null, heldGB: null, coveredMs: 0 };

export function serverChecksMemoryFloor(deps: {
  held: MemoryFloor["held"]; swap: MemoryFloor["swap"]; floorGB: () => number; loadPerCore: () => number;
  uptimeSec?: () => number; nowMs?: () => number; platform?: NodeJS.Platform;
}): MemoryFloor {
  const uptimeSec = deps.uptimeSec ?? (() => process.uptime());
  const nowMs = deps.nowMs ?? Date.now;
  const held = checksBrakesMeasure(deps.platform) ? deps.held : () => CHECKS_NOT_MEASURED;
  return { held, swap: deps.swap, floorGB: deps.floorGB, loadPerCore: deps.loadPerCore, bootedAt: () => nowMs() - uptimeSec() * 1000 };
}

export type WaitReason = "swap" | "load" | "measuring" | "room" | "spacing" | "turn";

/**
 * One-minute load per core above which no NEW check command starts (card
 * 9fecea98). On 25-26/11/2026 the guardian found the server mute 31 times, every
 * one at a load of 9-58 on 12 cores with the swap file 84-95% full: the check
 * trees (4-7 GB each) were the part of that load the server itself spawned, and
 * nothing in the admission read the load. 2 per core is under the machine-wide
 * ceiling (3 per core) so this brake fires first. It spends the long budget, so
 * a load nobody here causes still lets the round through after 30 minutes.
 */
export const LOAD_CEILING_PER_CORE = 2;
/** Above this no command starts, whatever was already waited: no budget opens it. */
const LOAD_HARD_CEILING_PER_CORE = 3;

/**
 * The three budgets, and the three clocks that spend them. `calmFloor` is the
 * floor on a Mac that is not swapping - the only state the short valve is for;
 * `load` is the load ceiling alone; `other` is every remaining reason to hold,
 * the swap and the spacing included. Separate because a wait buys
 * what it waited FOR: see the last paragraph of the header.
 */
export type WaitBudget = "calmFloor" | "load" | "other";

/** Which of the two a reason spends. `room` reaches here only on a calm Mac:
 *  `holdReason` answers "swap" first, so a sustained verdict is never the floor. */
function budgetOf(reason: WaitReason | null): WaitBudget {
  if (reason === "room") return "calmFloor";
  // The load has a clock of its own: exhausting it releases the load reason
  // alone, and the swap and the spacing keep holding on theirs.
  return reason === "load" ? "load" : "other";
}

type Release = { round: symbol; name: string; at: number; running: boolean };
/** The last command released by any round: the spacing reads it. */
let lastRelease: Release | null = null;
/** Rounds waiting right now, with the moment their current wait began: the turn reads it. */
const waitingSince = new Map<symbol, number>();
/**
 * Waiting rounds the load holds right now. They keep their place only among
 * rounds the load holds too: one whose load budget is spent can start, and it
 * must not queue behind one that cannot (23/12/2026, card 86a333b0: up to
 * thirty more minutes for a command of a few seconds).
 */
const heldByLoad = new Set<symbol>();
/** The card each waiting round belongs to, for the board's queue weight. */
const waitingTask = new Map<symbol, string | undefined>();

/** Checks held back by the memory gate right now, before any process exists: the queue the board shows. */
export function memoryWaiting(): { taskId?: string }[] {
  return [...waitingSince.keys()].map((r) => ({ taskId: waitingTask.get(r) }));
}

interface DecisionInput {
  held: HeldMemory;
  swap: SwapVerdict;
  floorGB: number;
  /** Load per core at this poll; undefined = not measured. */
  loadPerCore?: number;
  /** The last release, when it belongs to ANOTHER round. */
  otherRoundRelease: { at: number; running: boolean } | null;
  /** Another round has been waiting since before this wait began. */
  olderWaiter?: boolean;
  now: number;
  /**
   * What this round has already waited, ONE CLOCK PER BUDGET. Pooled in a single
   * number the clocks paid for each other, and ten minutes of swap released the
   * next command from a floor it had never waited a second for.
   */
  spent: Record<WaitBudget, number>;
  maxWaitMs: number;
  /** Ms since the server booted; under `BOOT_GRACE_MS` sustained swap never fails open. Undefined = unknown. */
  sinceBootMs?: number;
}

/**
 * What holds the round back right now, budget aside - null = nothing does.
 *
 * SINCE THE TWO CLOCKS, THIS ORDER IS A BUDGET AND NOT JUST A LABEL: whichever
 * reason answers first decides which valve the state is measured against. The
 * spacing comes before the floor for that reason. A round under the floor while
 * ANOTHER round's command is still running is held by the spacing, on the long
 * budget it has not spent; read as "room" it would be measured against the calm
 * three minutes, which this same round has usually just spent waiting for the
 * floor - and it would start THROUGH the 120 s spacing, which is the herd of
 * 15/09 (four commands of different deliveries released on one poll) that the
 * spacing exists to prevent. With a single pooled `spentMs` the two orders were
 * indistinguishable, and the test that holds this one down is the only thing
 * that separates them now.
 */
function loadOver(i: DecisionInput): boolean {
  return i.loadPerCore != null && i.loadPerCore > LOAD_CEILING_PER_CORE;
}

function holdReason(i: DecisionInput): WaitReason | null {
  if (i.swap.sustained) return "swap";
  if (loadOver(i) && i.spent.load < i.maxWaitMs) return "load";
  if (i.otherRoundRelease?.running && i.now - i.otherRoundRelease.at < RELEASE_SPACING_MS) return "spacing";
  // FLOOR OFF: neither of the two memory reasons applies, and that includes
  // "measuring". Waiting for a window to fill so it can be compared against a
  // floor of zero is waiting for a number nobody will read - a switch that says
  // off has to stop the whole branch, not only its last line.
  if (i.floorGB > 0) {
    // Still no release on a single reading: an empty window is not a roomy one.
    if (i.held.heldGB == null) return "measuring";
    if (i.held.heldGB < i.floorGB) return "room";
  }
  return i.olderWaiter ? "turn" : null;
}

/**
 * Does the machine hold back a NEW heavy run right now (sustained swap, load over the ceiling, memory under the
 * floor)? Read once, no waiting: the scheduled review skips its turn and the next sweep asks again. An empty
 * memory window ("measuring") does not hold: an unmeasured machine is not a busy one.
 */
export function memoryBrakeHolds(floor: MemoryFloor | undefined): boolean {
  if (!floor) return false;
  const read = <T>(f: () => T, fallback: T): T => { try { return f(); } catch { return fallback; } };
  const reason = holdReason({
    held: read(floor.held, { measurable: false, latestGB: null, heldGB: null, coveredMs: 0 }),
    swap: read(floor.swap, { sustained: false, pagesReadBackPerS: null, debtGBPerMin: null, swapPct: null, coveredMs: 0 }),
    floorGB: read(floor.floorGB, 0),
    loadPerCore: floor.loadPerCore ? read(floor.loadPerCore, undefined as number | undefined) : undefined,
    otherRoundRelease: null, now: Date.now(), spent: { calmFloor: 0, load: 0, other: 0 }, maxWaitMs: 1,
  });
  return reason === "swap" || reason === "load" || reason === "room";
}

export function releaseDecision(i: DecisionInput): {
  release: boolean;
  wait: WaitReason | null;
  anyway: boolean;
  /** What was holding the round when the budget let it go: the fail-open line
   *  names it instead of guessing from the last reason it logged. */
  heldBy: WaitReason | null;
  /** The budget that applied to this decision, for that same line. */
  budgetMs: number;
  /** And what the round had spent OF THAT budget, the other half of the line. */
  spentMs: number;
} {
  const held = holdReason(i);
  // The short valve is for the floor on a calm Mac and for nothing else: the
  // spacing and the turn resolve by themselves within 120 s, and cutting them
  // short would bring back the herd of four commands on one poll (15/09).
  const budget = budgetOf(held);
  const budgetMs = budget === "calmFloor"
    ? Math.min(MEMORY_WAIT_CALM_MAX_MS, i.maxWaitMs)
    : i.maxWaitMs;
  // Each budget answers to its own clock: what the round spent waiting for
  // something else is not spent here.
  const spentMs = i.spent[budget];
  if (!i.held.measurable) return { release: true, wait: null, anyway: false, heldBy: null, budgetMs, spentMs };
  if ((i.loadPerCore ?? 0) > LOAD_HARD_CEILING_PER_CORE && (!held || spentMs >= budgetMs)) {
    return { release: false, wait: "load", anyway: false, heldBy: "load", budgetMs: i.maxWaitMs, spentMs: i.spent.load };
  }
  // The budget comes before every reason to hold: see the fail-open paragraph
  // above. Nothing here can hold a round longer than its budget.
  const bootGrace = held === "swap" && i.sinceBootMs != null && i.sinceBootMs >= 0 && i.sinceBootMs < BOOT_GRACE_MS;
  if (spentMs >= budgetMs && !bootGrace) return { release: true, wait: null, anyway: held != null, heldBy: held, budgetMs, spentMs };
  if (!held) {
    // The load clock ran out and nothing else holds: that release is the load's.
    if (loadOver(i)) return { release: true, wait: null, anyway: true, heldBy: "load", budgetMs: i.maxWaitMs, spentMs: i.spent.load };
    return { release: true, wait: null, anyway: false, heldBy: null, budgetMs, spentMs };
  }
  return { release: false, wait: held, anyway: false, heldBy: held, budgetMs, spentMs };
}

function waitLine(name: string, reason: WaitReason, held: HeldMemory, swap: SwapVerdict, floorGB: number, now: number): string {
  const gb = (n: number | null) => (n == null ? "?" : n.toFixed(1));
  switch (reason) {
    case "swap":
      return `[review-checks] "${name}" waits: the Mac is in sustained swap (${swapSigns(swap)})`;
    case "load":
      return `[review-checks] "${name}" waits: the Mac load is over ${LOAD_CEILING_PER_CORE} per core`;
    case "spacing":
      return `[review-checks] "${name}" waits: "${lastRelease?.name ?? "?"}" of another delivery started ${Math.round((now - (lastRelease?.at ?? now)) / 1000)} s ago, one release per 2 min`;
    case "turn":
      return `[review-checks] "${name}" waits: another delivery has been waiting longer, it starts first`;
    case "measuring":
      return `[review-checks] "${name}" waits: free memory measured for ${Math.round(held.coveredMs / 1000)} s of the 120 s window`;
    case "room":
      return `[review-checks] "${name}" waits: lowest free memory of the last 2 min ${gb(held.heldGB)} GB, under the ${floorGB} GB floor`;
  }
}

/** Seconds up to 90, minutes above: a command that waited nothing must not read
 *  as "0 min", which is what a budget printed as a duration made it say. */
const duration = (ms: number): string =>
  (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/**
 * The fail-open line says which condition held the command AND HOW LONG THIS
 * COMMAND ACTUALLY WAITED, both read from the state at that instant. It used to
 * read the last reason THIS command had logged, which is null for a command that
 * never waited, and to print the round's BUDGET where the duration goes: on
 * 17/09 the round of card c4f53a85 printed "no room after 30 min" for
 * `check:deadcode` and again for `static-rails`, neither of which had waited a
 * poll. The error log carries no timestamp, so that line is the only trace left
 * of the round: it says what this command waited, and then what the round had
 * spent of the budget that let it go - which is how a wait of 0 s explains
 * itself.
 */
function failOpenLine(name: string, heldBy: WaitReason, waitedMs: number, spentMs: number, budgetMs: number): string {
  const said: Record<WaitReason, string> = {
    swap: "still in swap",
    load: "still over the load ceiling",
    room: "no room",
    measuring: "still measuring free memory",
    spacing: "still spaced from another delivery",
    turn: "still waiting its turn",
  };
  return `[review-checks] ${said[heldBy]} after ${duration(waitedMs)} (round: ${duration(spentMs)} of a ${duration(budgetMs)} budget): "${name}" starts anyway`;
}

/**
 * One waiter per round: its two budgets are spent across the round, a clock
 * each, and every stretch of wait is charged to the condition that was in force
 * while it elapsed. The promise resolves with the callback to call when the
 * released command exits, which ends its hold on the spacing.
 */
export function memoryWaiter(floor: MemoryFloor | undefined, signal?: AbortSignal, taskId?: string): (name: string) => Promise<() => void> {
  if (!floor) return async () => () => {};
  const maxWaitMs = floor.maxWaitMs ?? MEMORY_WAIT_MAX_MS;
  const pollMs = Math.max(1, floor.pollMs ?? MEMORY_POLL_MS);
  const now = floor.now ?? Date.now;
  const sleep = floor.sleep ?? ((ms: number) => Bun.sleep(ms));
  const round = Symbol("round");
  const spent: Record<WaitBudget, number> = { calmFloor: 0, load: 0, other: 0 };
  const read = <T>(f: () => T, fallback: T): T => { try { return f(); } catch { return fallback; } };
  const unmeasured: HeldMemory = { measurable: false, latestGB: null, heldGB: null, coveredMs: 0 };
  const calm: SwapVerdict = { sustained: false, pagesReadBackPerS: null, debtGBPerMin: null, swapPct: null, coveredMs: 0 };
  return async (name) => {
    const from = now();
    let said: WaitReason | null = null;
    /** The start of the stretch not yet charged, and the budget it is spending. */
    let sinceAt = from;
    let spending: WaitBudget | null = null;
    waitingSince.set(round, from);
    waitingTask.set(round, taskId);
    try {
      for (;;) {
        const t = now();
        // The stretch that just elapsed belongs to the condition in force WHILE
        // it elapsed, not to the one read now: a wait that begins in sustained
        // swap and ends on a calm Mac pays the swap, and the floor's three
        // minutes start from zero the moment the verdict turns.
        if (spending) spent[spending] += t - sinceAt;
        sinceAt = t;
        const held = read(floor.held, unmeasured);
        const swap = read(floor.swap, calm);
        // ONE read per poll, shared by the decision and the line it prints: two
        // reads could straddle a write from the panel and log a floor that is
        // not the one that held the command.
        const floorGB = read(floor.floorGB, CHECKS_MEM_FLOOR_DEFAULT_GB);
        const loadPerCore = floor.loadPerCore ? read(floor.loadPerCore, undefined as number | undefined) : undefined;
        const other = lastRelease && lastRelease.round !== round ? lastRelease : null;
        // Only while the load is over: once it drops, whoever came first goes first again.
        const loadHolds = loadPerCore != null && loadPerCore > LOAD_CEILING_PER_CORE;
        const olderWaiter = [...waitingSince].some(([r, since]) => r !== round && since < from && !(loadHolds && heldByLoad.has(r)));
        const bootedAt = floor.bootedAt ? read(floor.bootedAt, undefined as number | undefined) : undefined;
        const sinceBootMs = bootedAt == null ? undefined : t - bootedAt;
        const d = releaseDecision({ held, swap, floorGB, loadPerCore, otherRoundRelease: other, olderWaiter, now: t, spent, maxWaitMs, sinceBootMs });
        // A round being stopped starts nothing, so it holds no release either.
        if (signal?.aborted || stopping) return () => {};
        if (d.release) {
          const waited = t - from;
          if (d.anyway && d.heldBy) console.warn(failOpenLine(name, d.heldBy, waited, d.spentMs, d.budgetMs));
          else if (said) console.warn(`[review-checks] "${name}" starts after ${Math.round(waited / 1000)} s`);
          const mine: Release = { round, name, at: t, running: true };
          lastRelease = mine;
          return () => { mine.running = false; };
        }
        if (d.wait === "load") heldByLoad.add(round); else heldByLoad.delete(round);
        spending = budgetOf(d.wait);
        if (d.wait !== said) {
          said = d.wait;
          console.warn(waitLine(name, d.wait!, held, swap, floorGB, t));
        }
        await sleep(pollMs);
      }
    } finally {
      waitingSince.delete(round);
      heldByLoad.delete(round);
      waitingTask.delete(round);
    }
  };
}

/** @internal Test seam: the spacing is process-wide, a test file is not. */
export function _resetReleaseSpacing(): void {
  lastRelease = null;
  waitingSince.clear();
  heldByLoad.clear();
  waitingTask.clear();
}

/**
 * A SERVER THAT STOPS TAKES ITS CHECK TREES WITH IT, and records no verdict.
 *
 * `slot.ts` spawns the command in a process group of its own, and nothing
 * killed it when the server exited: after a reload the whole tree was
 * reparented to pid 1 and ran to the end, holding its memory, with nobody left
 * to read the verdict. Seen live on 15/09/2026 at 02:04: four
 * `test:unit:shards` trees at once, two of them orphans of the server that had
 * restarted at 01:51, beside the two the new server had started for the same
 * cards.
 *
 * A run killed here is not a red: the code was never measured. So after the
 * kill the round throws `ChecksInterruptedError` instead of returning the
 * killed run, and the gate turns it into an INTERRUPTED outcome (checks-gate.ts):
 * nothing is recorded, the delivery waiting on the round answers like a leg
 * still in flight without moving the card, and the client's next leg, retried
 * across the restart, measures it again. The same flag stops any command that
 * has not started yet.
 */
let stopping = false;

/** `signal` is the round's own: aborted when the gate cancels it (`ChecksGate.cancel`). */
export function throwIfStopping(signal?: AbortSignal): void {
  if (stopping) throw new ChecksInterruptedError();
  if (signal?.aborted) throw new ChecksInterruptedError("cancelled");
}

/** The server is on its way out: a delivery that would start a new round (and
 *  realign its branch first) is held for its leg instead. */
export function reviewChecksStopping(): boolean {
  return stopping;
}

/** A check command is spawned `detached` (review-checks.ts `runOne`): its kill
 *  signals the process group too, which holds what the shell forked after the
 *  descendants snapshot or reparented to pid 1 before it. */
export const killCheckTree = (pid: number): Promise<void> => killProcessTree(pid, undefined, { group: true });

/** Kills every running check tree and stops the rounds from starting another
 *  command. Resolves once the SIGTERMs are sent; returns how many trees. */
export async function stopReviewChecks(kill: (pid: number) => Promise<void> = killCheckTree): Promise<number> {
  stopping = true;
  const live = freezableRuns();
  await Promise.all(live.map((run) => kill(run.pid).catch(() => { /* already gone */ })));
  return live.length;
}

/** @internal Test seam: a stop is for the life of the process, a test file is not. */
export function _resetReviewChecksStop(): void {
  stopping = false;
}

/**
 * UNDER SUSTAINED SWAP TOPICS INTERRUPTS THE YOUNGEST HEAVY CHECK ROUND BY ITSELF.
 *
 * The owner's answer (15/09/2026): a round already running on a Mac in swap is
 * interrupted by Topics, as interrupted and never red, and restarts by itself.
 * Nothing else takes memory back from work in flight: the governor freezes for
 * CPU only, and a SIGSTOP gives no memory back.
 *
 * On each 10 s beat, after the memory signal is sampled:
 *  - not sustained: nothing (the end of an episode is logged once);
 *  - less than 120 s since the last interruption: nothing, to see its effect
 *    (5 s SIGKILL grace, a beat, and a 60 s swap window still holding the
 *    samples from before the kill);
 *  - candidates: registered runs of a card whose tree holds >= 1 GB RIGHT NOW,
 *    interrupted fewer than 2 times on their delivery `taskId@commit`. The
 *    reading is the LATEST sample and not the run's peak, deliberately: what a
 *    SIGKILL gives back is what the tree holds at that instant, so killing a tsc
 *    that peaked at 1.31 GB and has since settled to 0.4 returns 0.4 and costs a
 *    whole round. `static-rails` (0.31 GB measured) never qualifies at all. A
 *    delivery interrupted twice runs to the end, or it could be killed forever;
 *  - victim: the youngest round, whose rerun wastes the least.
 * The round throws `ChecksInterruptedError("swap")` before the killed command
 * becomes a run, so no verdict and no card peak are recorded; the route re-issues
 * the delivery, which waits in `memoryWaiter` until the swap is over.
 */
export const SWAP_INTERRUPT_SPACING_MS = 120_000;
export const SWAP_INTERRUPTS_PER_DELIVERY = 2;
export const SWAP_VICTIM_MIN_GB = 1;

/** Interruptions per delivery `taskId@commit`, forgotten when a verdict is recorded. */
const interruptionsByDelivery = new Map<string, number>();
/** Cards whose running command was just killed by the brake: their round throws once. */
const interruptedTasks = new Set<string>();

const deliveryKey = (taskId: string, commit: string | null | undefined) => `${taskId}@${commit ?? ""}`;
const treeGB = (run: FreezableRun) => ((run.treeKB ?? 0) * 1024) / 1e9;

export function swapVictim(i: {
  sustained: boolean;
  runs: readonly FreezableRun[];
  now: number;
  /**
   * The last moment ANY swap lever acted, not just this one. The freezer
   * (`services/swap-freeze.ts`) stops an agent's heaviest background command on
   * the same 60 s window this brake reads: with a clock each, the second lever
   * would act ten seconds after the first and then measure the first one's
   * effect as its own.
   */
  lastActionAt: number;
  interruptions: (delivery: string) => number;
}): { victim: FreezableRun | null; skipped: "spacing" | "noHeavyRun" | "exhausted" | null } {
  if (!i.sustained) return { victim: null, skipped: null };
  if (i.now - i.lastActionAt < SWAP_INTERRUPT_SPACING_MS) return { victim: null, skipped: "spacing" };
  const heavy = i.runs.filter((r) => r.taskId && treeGB(r) >= SWAP_VICTIM_MIN_GB);
  if (heavy.length === 0) return { victim: null, skipped: "noHeavyRun" };
  const open = heavy.filter((r) => i.interruptions(deliveryKey(r.taskId!, r.commit)) < SWAP_INTERRUPTS_PER_DELIVERY);
  if (open.length === 0) return { victim: null, skipped: "exhausted" };
  const victim = open.reduce((a, b) => ((b.roundStartedAt ?? b.startedAt) > (a.roundStartedAt ?? a.startedAt) ? b : a));
  return { victim, skipped: null };
}

/**
 * What the brake did on this beat, read by the swap freezer: it acts only when
 * the brake found nothing to interrupt, so the lever that gives memory back is
 * always tried first.
 */
export interface SwapBrakeOutcome {
  interrupted: boolean;
  skipped: "spacing" | "noHeavyRun" | "exhausted" | null;
}

export function createSwapBrake(deps: {
  kill: (pid: number) => Promise<void>;
  note: (taskId: string, text: string) => void;
  log: (line: string) => void;
  now?: () => number;
}): { tick(v: SwapVerdict, runs: readonly FreezableRun[], lastForeignActionAt?: number): SwapBrakeOutcome } {
  const now = deps.now ?? Date.now;
  let lastInterruptAt = Number.NEGATIVE_INFINITY;
  let episodeSince: number | null = null;
  let calmSince: number | null = null;
  let saidNothing = false;
  let saidExhausted = false;
  const gb = (n: number | null) => (n == null ? "?" : n.toFixed(1));
  return {
    tick(v, runs, lastForeignActionAt = Number.NEGATIVE_INFINITY) {
      const t = now();
      if (!v.sustained) {
        if (episodeSince == null) return { interrupted: false, skipped: null };
        calmSince ??= t;
        if (t - calmSince < SWAP_EPISODE_CALM_MS) return { interrupted: false, skipped: null };
        deps.log(`[checks-swap] swap no longer sustained after ${Math.round((calmSince - episodeSince) / 1000)} s`);
        episodeSince = null;
        calmSince = null;
        saidNothing = false;
        saidExhausted = false;
        return { interrupted: false, skipped: null };
      }
      calmSince = null;
      episodeSince ??= t;
      const signs = swapSigns(v);
      const { victim, skipped } = swapVictim({
        sustained: true, runs, now: t,
        lastActionAt: Math.max(lastInterruptAt, lastForeignActionAt),
        interruptions: (key) => interruptionsByDelivery.get(key) ?? 0,
      });
      if (!victim) {
        if (skipped === "noHeavyRun" && !saidNothing) {
          saidNothing = true;
          deps.log(`[checks-swap] swap sustained (${signs}) and no Topics check tree holds >= ${SWAP_VICTIM_MIN_GB} GB: nothing to interrupt`);
        }
        if (skipped === "exhausted" && !saidExhausted) {
          saidExhausted = true;
          for (const r of runs.filter((x) => x.taskId && treeGB(x) >= SWAP_VICTIM_MIN_GB)) {
            deps.log(`[checks-swap] "${r.name}" of ${r.taskId!.slice(0, 8)} not interrupted: already interrupted ${SWAP_INTERRUPTS_PER_DELIVERY} times on this commit, it runs to the end`);
          }
        }
        return { interrupted: false, skipped };
      }
      const taskId = victim.taskId!;
      const key = deliveryKey(taskId, victim.commit);
      const n = (interruptionsByDelivery.get(key) ?? 0) + 1;
      lastInterruptAt = t;
      interruptionsByDelivery.set(key, n);
      interruptedTasks.add(taskId);
      void deps.kill(victim.pid).catch(() => { /* already gone */ });
      const roundAge = Math.round((t - (victim.roundStartedAt ?? victim.startedAt)) / 1000);
      deps.log(`[checks-swap] interrupted "${victim.name}" of ${taskId.slice(0, 8)} (round started ${roundAge} s ago, tree ${gb(treeGB(victim))} GB): ${signs}; interruption ${n} of ${SWAP_INTERRUPTS_PER_DELIVERY}`);
      try {
        deps.note(taskId,
          `Check interrotti, non rossi: ${swapReasonIt(v)} e \`${victim.name}\` teneva ${gb(treeGB(victim))} GB. ` + // allow-italian: board notes are written in Italian like every other service comment
          "Nessun verdetto registrato: il giro riparte da solo quando il Mac è fuori dallo swap e c'è memoria per il primo comando da 2 minuti. " + // allow-italian: board notes are written in Italian like every other service comment
          `Interruzione ${n} di ${SWAP_INTERRUPTS_PER_DELIVERY}: dopo la seconda il giro va fino in fondo comunque.`); // allow-italian: board notes are written in Italian like every other service comment
      } catch { /* a note that cannot be written must not stop the brake */ }
      return { interrupted: true, skipped: null };
    },
  };
}

/** Right after each command (and before the next one): a round whose tree the brake killed stops, once. */
export function throwIfInterrupted(taskId: string | undefined): void {
  if (taskId && interruptedTasks.delete(taskId)) throw new ChecksInterruptedError("swap");
}

/** The delivery on this commit was interrupted by the brake and has no verdict yet:
 *  its restart is the same delivery, and does not realign on main again. */
export function swapInterruptedDelivery(taskId: string, commit: string | null): boolean {
  return (interruptionsByDelivery.get(deliveryKey(taskId, commit)) ?? 0) > 0;
}

/** How many times the brake has already interrupted this delivery. The route
 *  reads it to decide whether a FURTHER local round is worth starting, instead
 *  of letting the brake's own "it runs to the end" exemption spend a whole
 *  round under swap for a check the CI has already verified. */
export function deliveryInterruptionCount(taskId: string, commit: string | null): number {
  return interruptionsByDelivery.get(deliveryKey(taskId, commit)) ?? 0;
}

/** A verdict was recorded for the card: its interruptions are over. */
export function forgetDelivery(taskId: string): void {
  interruptedTasks.delete(taskId);
  for (const key of [...interruptionsByDelivery.keys()]) if (key.startsWith(`${taskId}@`)) interruptionsByDelivery.delete(key);
}

/** @internal Test seam: the counts are process-wide, a test file is not. */
export function _resetSwapBrake(): void {
  interruptionsByDelivery.clear();
  interruptedTasks.clear();
}
