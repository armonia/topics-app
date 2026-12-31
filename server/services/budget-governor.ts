/**
 * THE PART THAT ACTS ON WHAT IS ALREADY RUNNING.
 *
 * Refusing the next agent is half a brake. On 2026-09-07 this machine went from
 * load 12 to load 155 with 13.4 GB of swap WITHOUT dispatching anything new: the
 * work that did it had all started earlier, and nothing in the dispatcher could
 * reduce it. The three levers that brought it back (pause the dispatch, lower
 * the cap, stop the cards) were all pulled by hand, at 20:15, by a person.
 *
 * WHAT GETS FROZEN, and it is not the agents. A check runner is a `tsc`, an
 * `eslint`, a `bun test`, a `vite` build or the Chromium of an e2e run: no
 * network peer is waiting on it, nobody is watching it, and the only thing it
 * cares about is its own wall clock, which this module hands back to it (see
 * `onFreeze` / `onThaw`). It survives a pause with nothing lost. That is also
 * where the CPU actually is: measured with eight agents in flight, the agents
 * themselves summed to 5.7% of this machine while their gates ran seven full
 * suites, three `tsc` and an `eslint`.
 *
 * AGENTS ARE NOT SIGSTOPPED, and that is a decision (card 363bbbc8). A `claude`
 * CLI paused in the middle of a streaming response may lose the connection, and
 * how long it survives has not been measured; freezing the cheap thing to risk
 * a broken stream buys nothing. What holds the agents is the admission gate,
 * which stops giving out new ones until the use is back under the budget.
 *
 * NEVER, under any reading: the server, the sidecars, the pty bridge, the
 * user's browser. Only what is in this registry can be frozen, and only check
 * runners ever enter it.
 */
import type { FreezeCause } from "../../shared/freeze-cause";
import { EMPTY_FREEZE_STATE, freezePlan, type FreezeState, type FreezeTarget } from "../../shared/board";
import { getDescendantPids } from "../lib/process-tree";
import { weighingCommands, type HeatRow } from "../../scripts/lib/usage/heat-jobs";

/** A check run that may be paused. Registered by whoever spawned it. */
export interface FreezableRun {
  /** Stable id for the plan and the log. */
  id: string;
  /** Head of the process tree to pause. Its descendants go with it. */
  pid: number;
  /** The check's name ("lint", "typecheck"): it goes in the log line. */
  name: string;
  /** The card this run belongs to, when there is one: the note goes there. */
  taskId?: string;
  startedAt: number;
  /** When the round this command belongs to started: the swap brake interrupts the youngest round. */
  roundStartedAt?: number;
  /** The commit the round measures: a delivery is `taskId@commit`. */
  commit?: string | null;
  /** Latest footprint of the whole tree in KB, written by the runner's sampler. */
  treeKB?: number;
  /** Waiting for a gate slot: it burns no CPU, so freezing it gives nothing back. */
  queued?: boolean;
  /** Called when the run is paused, so its own deadline can stop counting.
   *  A frozen gate that times out would be this module inventing a red. */
  onFreeze?: () => void;
  /** Told which brake let it go: the governor's own pause, or the hot computer's. */
  onThaw?: (cause: FreezeCause) => void;
}

const runs = new Map<string, FreezableRun>();

/** Declare a pausable run. Returns the deregistration, which the caller MUST
 *  call when the command ends: a registry that outlives its processes would
 *  send signals to recycled pids. */
export function registerFreezableRun(run: FreezableRun): () => void {
  runs.set(run.id, run);
  return () => { runs.delete(run.id); };
}

/** @internal Test seam and shutdown: forget everything without signalling anything. */
export function _resetFreezableRuns(): void {
  runs.clear();
}

export function freezableRuns(): FreezableRun[] {
  return [...runs.values()];
}

/** The heaviest check tree alive now, in GB (`[memsig]`); `null` when none has been sampled. */
export function liveCheckTreeGB(): number | null {
  const kb = Math.max(0, ...[...runs.values()].map((r) => r.treeKB ?? 0));
  return kb > 0 ? (kb * 1024) / 1e9 : null;
}

export interface GovernorDeps {
  /** Core-units our own tree is burning now, and the budget it has
   *  (`governorReading`: the CPU only, never memory). `null` = not measured,
   *  and a governor that cannot measure freezes nothing. */
  read: () => { used: number; budget: number; at?: number } | null;
  /** SIGSTOP / SIGCONT on a whole process tree. */
  signalTree: (pid: number, sig: "SIGSTOP" | "SIGCONT") => Promise<void>;
  /**
   * The process table as the brakes weigh it, with the command that routes work
   * elsewhere. Only what loads this computer is stopped, check or command; with
   * no table (`null`) nothing new is.
   */
  table: () => { rows: readonly HeatRow[]; launcher: string } | null;
  log: (message: string) => void;
  /** One line in the card's thread, so the person does not read the pause as a
   *  hung agent. Best effort: a note that fails must not stop the freeze. */
  note?: (taskId: string, text: string) => void;
  /**
   * The commands the agents run inside their own tree (a gate with `parallel.ts`
   * and five `tsc`, the tests), already screened for what may be paused. They
   * come AFTER the checks the server launched: these are where the CPU is when
   * no server check is running. Only asked while
   * the budget is exceeded or one of them is frozen; a failure keeps the last
   * list, so a frozen command is never forgotten and left stopped.
   */
  agentCommands?: () => Promise<FreezableRun[]>;
  /**
   * Writes the tree to disk BEFORE it is stopped (the swap freezer's ledger):
   * a server killed while a tree is stopped is the only thing that could have
   * continued it. If it throws, the tree is NOT stopped. `release` runs after the
   * SIGCONT, or when the stop failed.
   */
  record?: (id: string, pid: number) => Promise<void>;
  release?: (id: string) => void | Promise<void>;
}

export interface BudgetGovernor {
  /** One sample: decide, and act on at most one target. */
  sampleOnce: () => Promise<void>;
  frozenCount: () => number;
  /** The frozen checks of the cards alone, without the commands of the chats. */
  frozenCheckCount: () => number;
  frozenIds: () => string[];
  /** Continue everything this governor paused. Called on shutdown: leaving a
   *  process STOPped after the server exits is a process nobody will ever
   *  continue. */
  thawAll: () => Promise<void>;
}

/** Longest a run stays frozen for the CPU, under the 5 min per-file cap inside the test runner. */
export const BUDGET_FREEZE_MAX_MS = 4 * 60_000;
/** Freezes per run before it is left alone. */
export const BUDGET_FREEZES_PER_RUN = 2;

export const FROZEN_NOTE = "Congelata per carico: riprende da sola quando la macchina scende.";

export function createBudgetGovernor(deps: GovernorDeps): BudgetGovernor {
  let state: FreezeState = EMPTY_FREEZE_STATE;

  /** When each frozen run was stopped. */
  const frozenSince = new Map<string, number>();
  /** Runs that hit the cap or the per-run freeze count: never frozen again. */
  const immune = new Set<string>();
  const freezeCounts = new Map<string, number>();
  /** Runs whose card already got the note: one per run, not one per freeze. */
  const noted = new Set<string>();

  /** The agent commands of the last sample that asked, by id: what `apply` signals. */
  let commandRuns = new Map<string, FreezableRun>();

  /** Checks and commands under one rule of weight; a frozen one stays, or nobody would continue it. */
  function targets(over: boolean): FreezeTarget[] {
    // Weighed only when something may be stopped.
    const seen = over ? (() => { try { return deps.table(); } catch { return null; } })() : null;
    const weighed = (list: readonly FreezableRun[]) =>
      seen ? weighingCommands(list, seen.rows, seen.launcher, state.frozen) : list.filter((r) => state.frozen.includes(r.id));
    const as = (kind: FreezeTarget["kind"]) => (r: FreezableRun): FreezeTarget => ({ id: r.id, kind, startedAt: r.startedAt });
    return [
      ...weighed(freezableRuns().filter((r) => (!r.queued && !immune.has(r.id)) || state.frozen.includes(r.id))).map(as("check")),
      // A frozen one stays in even when immune: the plan must still see it alive to thaw it.
      ...weighed([...commandRuns.values()].filter((r) => !immune.has(r.id) || state.frozen.includes(r.id))).map(as("agent-command")),
    ];
  }

  async function refreshCommands(over: boolean): Promise<void> {
    if (!deps.agentCommands) return;
    if (!over && !state.frozen.some((id) => commandRuns.has(id))) { commandRuns = new Map(); return; }
    try {
      const fresh = new Map((await deps.agentCommands()).map((r) => [r.id, r]));
      // A screen that doubts answers with fewer commands, not with an error: a
      // frozen one missing from the answer is kept, or it would be forgotten
      // while still stopped. If it really exited, the SIGCONT finds nobody.
      for (const id of state.frozen) {
        const known = commandRuns.get(id);
        if (known && !fresh.has(id)) fresh.set(id, known);
      }
      commandRuns = fresh;
    } catch { /* the last list stands */ }
  }

  /** Fail open: a run frozen past the cap is continued and left alone. */
  async function releaseExpired(): Promise<void> {
    const now = Date.now();
    for (const id of [...state.frozen]) {
      const since = frozenSince.get(id);
      if (since === undefined || now - since < BUDGET_FREEZE_MAX_MS) continue;
      immune.add(id);
      state = { ...state, frozen: state.frozen.filter((f) => f !== id) };
      await apply(id, "SIGCONT");
    }
  }

  async function sampleOnce(): Promise<void> {
    const reading = (() => { try { return deps.read(); } catch { return null; } })();
    await releaseExpired();
    if (!reading) return;
    const over = reading.used > reading.budget;
    await refreshCommands(over);
    const held = state.frozen;
    const plan = freezePlan({ used: reading.used, budget: reading.budget, targets: targets(over), at: reading.at }, state);
    state = plan.state;
    // A run that ended while stopped: what it left stopped is continued from the ledger.
    for (const id of held) if (id !== plan.thaw && !state.frozen.includes(id)) await apply(id, "SIGCONT");
    if (plan.freeze) await apply(plan.freeze, "SIGSTOP");
    if (plan.thaw) await apply(plan.thaw, "SIGCONT");
  }

  async function apply(id: string, sig: "SIGSTOP" | "SIGCONT"): Promise<void> {
    const run = runs.get(id) ?? commandRuns.get(id);
    if (!run) {
      // Gone from the registry: its root has exited, its children may still be stopped.
      if (sig === "SIGCONT") {
        frozenSince.delete(id);
        try { await deps.release?.(id); } catch { /* the orphan round continues them later */ }
      }
      return;
    }
    if (sig === "SIGSTOP" && deps.record) {
      try { await deps.record(id, run.pid); } catch { return; }
    }
    try {
      await deps.signalTree(run.pid, sig);
    } catch {
      if (sig === "SIGSTOP") { try { await deps.release?.(id); } catch { /* nothing recorded to undo */ } }
      // A signal that cannot be delivered (the process just exited) is not an
      // error worth a line: the next sample will find it gone from the registry.
      return;
    }
    if (sig === "SIGSTOP") {
      frozenSince.set(id, Date.now());
      const n = (freezeCounts.get(id) ?? 0) + 1;
      freezeCounts.set(id, n);
      if (n >= BUDGET_FREEZES_PER_RUN) immune.add(id);
      try { run.onFreeze?.(); } catch { /* the deadline stays as it was */ }
      deps.log(`congelo "${run.name}" per carico: Topics e' sopra il budget da due letture`);
      if (run.taskId && !noted.has(id)) { noted.add(id); try { deps.note?.(run.taskId, FROZEN_NOTE); } catch { /* the freeze holds anyway */ } }
    } else {
      try { await deps.release?.(id); } catch { /* the boot thaw finds a running pid and does nothing */ }
      try { run.onThaw?.("cpu"); } catch { /* the deadline stays as it was */ }
      const since = frozenSince.get(id);
      frozenSince.delete(id);
      const secs = since === undefined ? 0 : Math.round((Date.now() - since) / 1000);
      deps.log(`scongelo "${run.name}" dopo ${secs} s: Topics e' rientrato nel budget`);
    }
  }

  return {
    sampleOnce,
    frozenCount: () => state.frozen.length,
    frozenCheckCount: () => freezableRuns().filter((run) => state.frozen.includes(run.id)).length,
    frozenIds: () => [...state.frozen],
    async thawAll() {
      // Last frozen, first continued, like the ordinary thaw: the order is not
      // observable to a process being continued, but two ways of undoing the
      // same list is how the two start disagreeing.
      const frozen = [...state.frozen].reverse();
      state = { ...state, frozen: [] };
      for (const id of frozen) await apply(id, "SIGCONT");
    },
  };
}

/**
 * SIGSTOP/SIGCONT to a pid and every descendant of it.
 *
 * The whole tree, in both directions, because a check is never one process: it
 * is `/bin/sh`, the runner, and whatever the runner spawned. Pausing only the
 * shell would leave the compiler burning the cores this exists to give back.
 *
 * SIGCONT goes to the same set: a child continued while its parent is still
 * stopped would sit there having lost the pipe reader on the other side.
 */
export async function signalProcessTree(pid: number, sig: "SIGSTOP" | "SIGCONT"): Promise<void> {
  if (!pid || pid <= 0) return;
  // The check is detached, so it leads its own group: the group catches
  // children born after the snapshot and grandchildren re-adopted by init.
  const hitGroup = () => { try { process.kill(-pid, sig); } catch { /* no such group */ } };
  const hitPids = (pids: Iterable<number>) => {
    for (const p of pids) {
      try { process.kill(p, sig); } catch { /* already gone */ }
    }
  };
  if (sig === "SIGSTOP") {
    hitGroup();
    const seen = new Set<number>();
    for (let round = 0; round < 2; round++) {
      const fresh = [...(await getDescendantPids(pid, { fresh: true }))].filter((p) => !seen.has(p));
      if (!fresh.length) break;
      fresh.forEach((p) => seen.add(p));
      hitPids(fresh);
    }
  } else {
    hitPids(await getDescendantPids(pid, { fresh: true }));
    hitGroup();
  }
}

/**
 * THE ONE GOVERNOR OF THIS PROCESS, so the capacity endpoint can say how many
 * runs are frozen without the route having to be handed a reference through
 * four layers that do not care. Set once at startup; `null` in tests and in a
 * headless harness, where the answer is simply "none frozen".
 */
let active: BudgetGovernor | null = null;

export function setActiveBudgetGovernor(g: BudgetGovernor | null): void {
  active = g;
}

export function activeFrozenCount(): number {
  try { return active?.frozenCount() ?? 0; } catch { return 0; }
}

/**
 * The frozen runs a new card has to wait for. The command of a chat is not one of
 * them: while Topics stays over its budget some command is always stopped, and
 * the queue would never move again.
 */
export function activeFrozenCheckCount(): number {
  try { return active?.frozenCheckCount() ?? 0; } catch { return 0; }
}
