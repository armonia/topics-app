/**
 * TOPICS KEEPS THE COMPUTER USABLE BY ITSELF.
 *
 * On 24/12 the Mac sat at 97% with every existing brake in place: the governor
 * froze cards only, and the load came from chats, commands already running and
 * detached jobs. This is the one reading of the machine and the one ladder of
 * remedies for all of them, mildest first:
 *
 *   1. compiles and static checks move to the efficiency cores (never tests);
 *   2. new cards wait, or go to another machine;
 *   3. turns that start by themselves go one at a time (`turn-ceiling.ts`);
 *   4. work that can resume is paused, hobby projects first.
 *
 * Nothing here kills, and a person's message is never asked anything. When the
 * machine cools down, everything comes back a step and a few jobs at a time.
 *
 * The thresholds are judged on the mean of the last readings, so one reading out
 * of line neither starts nor restarts a count. And waiting only helps when the
 * load is ours: with somebody else's, nothing waits (step 1 stays). Both that
 * share and the pauses have hysteresis: a job is paused once per episode, or a
 * build that heats the computer by itself would be stopped again the moment it
 * resumes, for ever.
 */
import { causeKindOf, loadsThisComputer, ON_CPU_PCT, STANDS_OUT_CPU_PCT, type Heaviest, type HeatProcess } from "../../scripts/lib/usage/heat-jobs";
import type { HeatJobRef, HeatLevel, HeatSnapshot } from "../../shared/machine-heat";
import { FREEZE_MAX_MS } from "../../shared/swap-freeze";

export interface HeatSample {
  /** Whole-machine CPU, 0-100. */
  cpuPct: number | null;
  /** GPU utilisation, 0-100. */
  gpuPct: number | null;
  /** macOS thermal state: 0 nominal, 1 fair, 2 serious, 3 critical. */
  thermal: number | null;
  /** Processes in line: 1-minute load divided by the cores. */
  loadPerCore: number | null;
  /** Sustained swap. */
  memoryPressure: boolean;
}

export const HEAT_LIMITS = {
  /** Proposed, to be measured on the real machine. */
  cpuOnPct: 85,
  cpuOffPct: 70,
  /** A busy GPU heats too: with it, a CPU above the off threshold already counts. */
  gpuBusyPct: 40,
  loadOnPerCore: 2,
  loadOffPerCore: 1.5,
  /** CPU, GPU and load are judged on the mean of this last stretch. */
  averageMs: 30_000,
  /** Topics' own work taking this share of the whole machine: things may wait and be paused for it. */
  ownSharePct: 20,
  /** They stop only once it has stayed under this lower share for `ownShareHoldMs`. */
  ownShareOffPct: 10,
  ownShareHoldMs: 2 * 60_000,
  /** Load must last this long before anything is done. */
  onAfterMs: 60_000,
  /** And stay low this long before anything is undone. */
  offAfterMs: 2 * 60_000,
  /** Between one remedy and the next while still hot. */
  escalateEveryMs: 10_000,
  /** Between one step down and the next while cool. */
  releaseEveryMs: 30_000,
  /** Jobs resumed per reading. */
  resumePerTick: 2,
  /** No job stays paused longer than this; after it, it is left alone. */
  maxPauseMs: FREEZE_MAX_MS,
  /** Remedies not enough for this long: tell the owner, once. */
  stuckAfterMs: 10 * 60_000,
} as const;

/** Hot, cool, or in the band between the two thresholds (hold what is there). */
export function judgeHeat(s: HeatSample): "hot" | "cool" | "between" {
  const L = HEAT_LIMITS;
  const cpu = s.cpuPct ?? 0;
  const thermal = s.thermal ?? 0;
  const load = s.loadPerCore ?? 0;
  if (
    cpu > L.cpuOnPct
    || (cpu >= L.cpuOffPct && (s.gpuPct ?? 0) >= L.gpuBusyPct)
    || thermal >= 2
    || load >= L.loadOnPerCore
    || s.memoryPressure
  ) return "hot";
  if (s.cpuPct === null) return "between";
  return cpu < L.cpuOffPct && load < L.loadOffPerCore ? "cool" : "between";
}

export interface HeatState {
  level: HeatLevel;
  since: number | null;
  hotSince: number | null;
  coolSince: number | null;
  movedAt: number;
}

export const CALM_STATE: HeatState = { level: 0, since: null, hotSince: null, coolSince: null, movedAt: 0 };

/** The mean of the readings of the last `averageMs`; thermal state and swap are already steady. */
export function createHeatAverage() {
  let kept: { at: number; sample: HeatSample; ownPct: number }[] = [];
  const mean = (values: (number | null)[]): number | null => {
    const known = values.filter((v): v is number => v !== null);
    return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
  };
  return {
    add(sample: HeatSample, ownPct: number, at: number): { sample: HeatSample; ownPct: number } {
      kept = [...kept.filter((k) => at - k.at < HEAT_LIMITS.averageMs), { at, sample, ownPct }];
      return {
        sample: {
          ...sample,
          cpuPct: mean(kept.map((k) => k.sample.cpuPct)),
          gpuPct: mean(kept.map((k) => k.sample.gpuPct)),
          loadPerCore: mean(kept.map((k) => k.sample.loadPerCore)),
        },
        ownPct: mean(kept.map((k) => k.ownPct)) ?? 0,
      };
    },
    clear() { kept = []; },
  };
}

/** Whether Topics' own load is worth making things wait for. */
export function createOwnShare() {
  let matters = false;
  let lowSince: number | null = null;
  return {
    judge(pct: number, at: number): boolean {
      if (pct >= HEAT_LIMITS.ownSharePct) { matters = true; lowSince = null; }
      else if (pct >= HEAT_LIMITS.ownShareOffPct) lowSince = null;
      else if (matters) {
        lowSince ??= at;
        if (at - lowSince >= HEAT_LIMITS.ownShareHoldMs) { matters = false; lowSince = null; }
      }
      return matters;
    },
    clear() { matters = false; lowSince = null; },
  };
}

/** `ceiling` is the highest level that makes sense now; what is above it is lifted at once. */
export function stepHeat(state: HeatState, verdict: "hot" | "cool" | "between", now: number, ceiling: HeatLevel = 4): HeatState {
  const L = HEAT_LIMITS;
  const hotSince = verdict === "hot" ? state.hotSince ?? now : null;
  const coolSince = verdict === "cool" ? state.coolSince ?? now : null;
  let { level, since, movedAt } = state;
  if (level > ceiling) {
    level = ceiling;
    movedAt = now;
  }
  if (hotSince !== null) {
    const due = level === 0 ? now - hotSince >= L.onAfterMs : level < ceiling && now - movedAt >= L.escalateEveryMs;
    if (due) { level = (level + 1) as HeatLevel; movedAt = now; since ??= now; }
  } else if (coolSince !== null && level > 0 && now - coolSince >= L.offAfterMs && now - movedAt >= L.releaseEveryMs) {
    level = (level - 1) as HeatLevel;
    movedAt = now;
    if (level === 0) since = null;
  }
  return { level, since, hotSince, coolSince, movedAt };
}

/** A command the ladder may pause; `resume` undoes `pause`. */
export interface PausableJob {
  id: string;
  name: string;
  project: string | null;
  sessionKey: string | null;
  cpuPct: number;
  /** True for a hobby project: paused first. */
  hobby: boolean;
  pause(): Promise<void>;
  resume(): Promise<void>;
}

/** Past durations of a job, by project and name: the only honest source of an end time. */
export interface DurationStore {
  get(key: string): number[];
  add(key: string, ms: number): void;
}

export interface MachineHeatDeps {
  now?: () => number;
  sample: () => Promise<HeatSample>;
  /** Agent-owned processes, from the fleet's last table. */
  processes: () => Promise<HeatProcess[]>;
  /** The project name of a known folder. */
  projectName: (root: string | null) => string | null;
  /** Moves one process to the efficiency cores, or back. */
  efficiency: (pid: number, on: boolean) => void | Promise<void>;
  cores: number;
  /** A slowed process that is no longer among the agents' ones: it leaves the books. */
  forget?: (pid: number) => void | Promise<void>;
  /** The switch in the settings; off, every remedy is undone and nothing is read. */
  enabled?: () => boolean;
  /** What weighs most on the whole computer. */
  heaviest?: () => Heaviest | null;
  /** Turns in line for the computer to cool. */
  turnsWaiting?: () => number;
  /** Commands that survive a pause (no network peer, not an agent's CLI). */
  pausable: () => Promise<PausableJob[]>;
  durations: DurationStore;
  machine: "Mac" | "computer";
  onChange?: (snapshot: HeatSnapshot) => void;
  log?: (line: string) => void;
}

export interface MachineHeat {
  tick(): Promise<void>;
  snapshot(): HeatSnapshot;
  level(): HeatLevel;
  /** The machine as the last beat measured it; null with the ladder off or when the beats have stopped coming. */
  reading(): HeatSample | null;
  /** The jobs this ladder holds stopped: no other brake may take them, or its thaw would resume them. */
  pausedIds(): string[];
  /** «Resume now»: what this session has paused continues and is not paused again this episode. */
  resumeSession(sessionKey: string): Promise<void>;
  /** The same for everything that is held. */
  resumeAll(): Promise<void>;
  /** The owner's answer after ten minutes: pause what weighs most, or leave it. False when it cannot be paused. */
  choose(choice: "pause" | "leave"): Promise<boolean>;
  /** Undoes every remedy (shutdown). */
  restore(): Promise<void>;
}

/** Shorter runs teach nothing about when the next one ends. */
const MIN_RECORDED_MS = 30_000;
/** A reading older than this says nothing about now: the beat is every ten seconds. */
const READING_KEPT_MS = 60_000;

const median = (list: number[]): number | null => {
  if (list.length === 0) return null;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

export function createMachineHeat(deps: MachineHeatDeps): MachineHeat {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => {});
  let state = CALM_STATE;
  let reading: { at: number; sample: HeatSample } | null = null;
  const average = createHeatAverage();
  const ownShare = createOwnShare();
  let ticking: Promise<void> | null = null;
  /** pid → name, so a recycled pid is not taken for the one that was moved. */
  const demoted = new Map<number, string>();
  const paused = new Map<string, { job: PausableJob; at: number }>();
  const exemptJobs = new Set<string>();
  const exemptSessions = new Set<string>();
  /** Paused by the owner's choice: stays paused until the computer is calm. */
  const chosenPauses = new Set<string>();
  /** The owner answered this episode: not asked again. */
  let answered = false;
  /** Heavy processes being timed: pid → key and first sighting. */
  const timed = new Map<number, { key: string; since: number }>();
  let cause: { ref: HeatJobRef; pid: number } | null = null;
  let announced = "";
  let view: HeatSnapshot = { level: 0, since: null, cause: null, resumeAt: null, paused: [], stuckSince: null, machine: deps.machine };

  const keyOf = (p: HeatProcess) => `${p.root ?? ""}|${p.name}`;

  /** Times every heavy process, so the next run of the same job has an estimate. */
  function learn(processes: HeatProcess[], at: number): void {
    const alive = new Map(processes.map((p) => [p.pid, p]));
    for (const [pid, t] of timed) {
      const p = alive.get(pid);
      if (p && keyOf(p) === t.key) continue;
      timed.delete(pid);
      if (at - t.since >= MIN_RECORDED_MS) deps.durations.add(t.key, at - t.since);
    }
    for (const p of processes) {
      if (!timed.has(p.pid) && (p.kind !== "other" || p.cpuPct >= ON_CPU_PCT)) timed.set(p.pid, { key: keyOf(p), since: at });
    }
  }

  async function resume(id: string): Promise<void> {
    const entry = paused.get(id);
    if (!entry) return;
    paused.delete(id);
    chosenPauses.delete(id);
    try { await entry.job.resume(); log(`resumed ${entry.job.name}`); } catch { /* it exited meanwhile */ }
  }

  /** What a pause would cool: stopping a wait or a launch elsewhere frees nothing and costs its time. */
  async function weighing(): Promise<PausableJob[]> {
    return (await deps.pausable().catch(() => [] as PausableJob[])).filter((j) => loadsThisComputer(j.cpuPct));
  }

  async function pauseOne(at: number): Promise<void> {
    const candidates = (await weighing())
      .filter((j) => !paused.has(j.id) && !exemptJobs.has(j.id) && !(j.sessionKey && exemptSessions.has(j.sessionKey)))
      .sort((a, b) => Number(b.hobby) - Number(a.hobby) || b.cpuPct - a.cpuPct);
    const job = candidates[0];
    if (!job) return;
    try {
      await job.pause();
      paused.set(job.id, { job, at });
      log(`paused ${job.name} for load`);
    } catch { /* gone before it could be stopped */ }
  }

  async function remedy(processes: HeatProcess[], at: number): Promise<void> {
    const alive = new Set(processes.map((p) => p.pid));
    for (const pid of demoted.keys()) {
      if (alive.has(pid)) continue;
      demoted.delete(pid);
      await deps.forget?.(pid);
    }
    if (state.level >= 1) {
      for (const p of processes) {
        if (p.kind !== "compile" || demoted.get(p.pid) === p.name) continue;
        await deps.efficiency(p.pid, true);
        demoted.set(p.pid, p.name);
      }
    } else {
      for (const pid of demoted.keys()) await deps.efficiency(pid, false);
      demoted.clear();
      exemptJobs.clear();
      exemptSessions.clear();
      answered = false;
      for (const id of [...chosenPauses]) await resume(id);
    }
    for (const [id, entry] of paused) {
      if (at - entry.at < HEAT_LIMITS.maxPauseMs) continue;
      exemptJobs.add(id);
      await resume(id);
    }
    if (state.level >= 4) {
      if (state.hotSince !== null) await pauseOne(at);
    } else {
      // Back a few at a time, never all in the same second.
      for (const id of [...paused.keys()].filter((id) => !chosenPauses.has(id)).slice(0, HEAT_LIMITS.resumePerTick)) {
        // Had its pause: stepping down again must not be the start of the next one.
        if (state.level > 0) exemptJobs.add(id);
        await resume(id);
      }
    }
  }

  function describe(processes: HeatProcess[], at: number): HeatSnapshot {
    if (state.level === 0) {
      cause = null;
      return { level: 0, since: null, cause: null, resumeAt: null, paused: [], stuckSince: null, machine: deps.machine };
    }
    const top = [...processes].sort((a, b) => b.cpuPct - a.cpuPct)[0];
    // The named cause stays while it is still close to the heaviest: the line must not change job every reading.
    const held = cause && processes.find((p) => p.pid === cause!.pid && p.cpuPct >= ON_CPU_PCT && p.cpuPct * 1.5 >= (top?.cpuPct ?? 0));
    const most = deps.heaviest?.() ?? null;
    // Named only when it is what weighs: a small build beside a busy browser is not why the computer is slow.
    const named = (p: HeatProcess): boolean => {
      const kind = causeKindOf(p);
      return !most || (kind ? most.kind === kind : most.kind === "agents" && p.cpuPct * 2 >= most.cpuPct);
    };
    const candidate = held ?? (top && top.cpuPct >= ON_CPU_PCT ? top : null);
    const chosen = candidate && named(candidate) ? candidate : null;
    cause = chosen ? { pid: chosen.pid, ref: { name: chosen.name, kind: causeKindOf(chosen), project: deps.projectName(chosen.root), sessionKey: chosen.sessionKey } } : null;
    let resumeAt: number | null = null;
    const running = chosen ? timed.get(chosen.pid) : undefined;
    if (running) {
      const usual = median(deps.durations.get(running.key));
      // Past its usual length the estimate is wrong: say nothing rather than a stale time.
      if (usual !== null && running.since + usual > at) resumeAt = running.since + usual;
    }
    const stuck = !answered && state.level >= 2 && state.hotSince !== null && state.since !== null && at - state.since >= HEAT_LIMITS.stuckAfterMs;
    return {
      level: state.level,
      since: state.since,
      cause: cause?.ref ?? null,
      causeSince: running?.since ?? null,
      heaviest: most && most.cpuPct >= STANDS_OUT_CPU_PCT ? { kind: most.kind, name: most.name } : null,
      waiting: paused.size + (deps.turnsWaiting?.() ?? 0),
      resumeAt,
      paused: [...paused.values()].map(({ job }) => ({ name: job.name, project: job.project, sessionKey: job.sessionKey })),
      stuckSince: stuck ? state.since! + HEAT_LIMITS.stuckAfterMs : null,
      machine: deps.machine,
    };
  }

  function announce(): void {
    // The estimate moves by seconds between readings: only the minute is said.
    const key = JSON.stringify({ ...view, resumeAt: view.resumeAt && Math.round(view.resumeAt / 60_000) });
    if (key !== announced) { announced = key; deps.onChange?.(view); }
  }

  async function restore(): Promise<void> {
    for (const id of [...paused.keys()]) await resume(id);
    for (const pid of demoted.keys()) await deps.efficiency(pid, false);
    demoted.clear();
    exemptJobs.clear();
    exemptSessions.clear();
    answered = false;
    average.clear();
    ownShare.clear();
    state = CALM_STATE;
    cause = null;
    view = { level: 0, since: null, cause: null, resumeAt: null, paused: [], stuckSince: null, machine: deps.machine };
  }

  async function run(): Promise<void> {
    if (deps.enabled?.() === false) {
      reading = null;
      if (state.level === 0 && paused.size === 0 && demoted.size === 0) return;
      await restore();
      announce();
      return;
    }
    const sample = await deps.sample();
    const processes = await deps.processes();
    const at = now();
    // What is held stopped reads zero: it still counts as ours, or pausing it would look like the load was never ours.
    const ours = processes.reduce((n, p) => n + p.cpuPct, 0) + [...paused.values()].reduce((n, e) => n + e.job.cpuPct, 0);
    const mean = average.add(sample, ours / Math.max(1, deps.cores), at);
    reading = { at, sample: mean.sample };
    const oursMatter = ownShare.judge(mean.ownPct, at) || sample.memoryPressure;
    const before = state.level;
    state = stepHeat(state, judgeHeat(mean.sample), at, oursMatter ? 4 : 1);
    if (state.level !== before) log(`level ${before} -> ${state.level} (cpu ${sample.cpuPct ?? "?"}%, ours ${Math.round(mean.ownPct)}%, gpu ${sample.gpuPct ?? "?"}%)`);
    learn(processes, at);
    await remedy(processes, at);
    view = describe(processes, at);
    announce();
  }

  return {
    tick() {
      // Two beats never act on the same machine at once.
      ticking ??= run().finally(() => { ticking = null; });
      return ticking;
    },
    snapshot: () => view,
    level: () => state.level,
    reading: () => (reading && now() - reading.at < READING_KEPT_MS ? reading.sample : null),
    pausedIds: () => [...paused.keys()],
    async resumeSession(sessionKey) {
      exemptSessions.add(sessionKey);
      for (const [id, { job }] of [...paused]) if (job.sessionKey === sessionKey) await resume(id);
      view = { ...view, paused: view.paused.filter((p) => p.sessionKey !== sessionKey) };
      announced = "";
      deps.onChange?.(view);
    },
    async resumeAll() {
      for (const [id, { job }] of [...paused]) {
        if (job.sessionKey) exemptSessions.add(job.sessionKey); else exemptJobs.add(id);
        await resume(id);
      }
      view = { ...view, paused: [], waiting: 0 };
      announced = "";
      deps.onChange?.(view);
    },
    async choose(choice) {
      const target = cause?.ref;
      // Only an answer to the question: before it is asked, the same words are just words.
      if (!target || view.stuckSince === null) return false;
      const candidates = choice === "pause" ? await weighing() : [];
      const job = candidates.find((j) => j.sessionKey === target.sessionKey && j.name === target.name)
        ?? (target.sessionKey ? candidates.find((j) => j.sessionKey === target.sessionKey) : undefined);
      if (choice === "pause") {
        if (!job) return false;
        if (!paused.has(job.id)) {
          try { await job.pause(); } catch { return false; }
          paused.set(job.id, { job, at: now() });
          log(`paused ${job.name} by the owner's choice`);
        }
        chosenPauses.add(job.id);
        view = { ...view, paused: [...paused.values()].map(({ job: j }) => ({ name: j.name, project: j.project, sessionKey: j.sessionKey })) };
      } else {
        if (target.sessionKey) exemptSessions.add(target.sessionKey);
      }
      answered = true;
      view = { ...view, stuckSince: null };
      announced = "";
      deps.onChange?.(view);
      return true;
    },
    restore,
  };
}

let shared: MachineHeat | null = null;
/** The server's heat keeper, set once at boot. Null (tests, tools): nothing is slowed. */
export function sharedMachineHeat(): MachineHeat | null { return shared; }
export function setSharedMachineHeat(heat: MachineHeat | null): void { shared = heat; }
