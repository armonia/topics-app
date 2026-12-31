/**
 * WHAT A CARD WEIGHS, MEASURED ON THE CARDS THAT RAN, PER BOARD.
 *
 * `dispatch-card-price.ts` prices a card by its board's KIND: the agent alone
 * (1 GB native) for a board in place without local checks, the price list of
 * the check peaks (4 GB whenever no check runs here, which is now always) for
 * every other board. Both are constants. The cards that actually ran say
 * something else: the whole server tree with one turn in flight was measured at
 * p50 0.83 GB on 26/10/2026, and the idle server is part of that figure, so the
 * card itself sits around 0.4-0.6 GB. Four gigabytes per card is a line nobody
 * reaches (6 + 4 = 10 GB of `held2m`: 0.3% of the samples of 24-26/10), and
 * the queue stays serial on a machine with room for two.
 *
 * HOW A CARD IS WEIGHED. On the `[memsig]` minute the host reads the footprint
 * of the server's whole process tree (`treeFootprintKB(process.pid)`): native
 * agents live inside it, CLI agents and every command and check of a card are
 * its children. With no local turn in flight the reading is the BASELINE; with
 * N local turns in flight, `(tree - baseline) / N` is what each one adds, and
 * every card keeps the highest it reached in its life. With no baseline the
 * tree weighs nothing and only the session's own measured peak can vote. A card that ran its
 * pre-review checks also has their peak (`card-memory-peaks.ts`, sampled much
 * more often than once a minute): its weight is the higher of the two, read
 * when the price is asked, since the checks can end after the turn.
 *
 * THE PRICE is the median of the board's last cards (the same estimator as the
 * price list, `estimatedAgentMemCost`), over 72 hours, only once three cards are
 * in: below that the board keeps the price it had. Floor 0.4 GB, the measured
 * peak of one CLI agent, so a measurement that reads near zero (a baseline
 * taken while a terminal was heavier) never hands out unlimited seats; ceiling
 * the price list's own. A card flagged heavy never reads this: it pays the list.
 *
 * The votes are written to a file: the server restarts often, and a ledger kept
 * only in memory left every board unmeasured (cards reserving the 4 GB floor)
 * until three more cards had ended. Readings of turns in flight and the idle
 * baseline stay in memory, since they describe the process that took them.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";
import { AGENT_COST_CEILING_MEM_GB } from "../../shared/board";
import { CLI_AGENT_PEAK_GB } from "./dispatch-capacity";

/** How far back a card still votes on its board's price. */
export const MEASURED_WEIGHT_WINDOW_MS = 72 * 60 * 60_000;
/** Cards a board needs before its measured weight replaces its price. */
export const MEASURED_WEIGHT_MIN_CARDS = 3;
/** Cards kept per board: one pathological card is outvoted, a change of work shows within a day. */
export const MEASURED_WEIGHT_KEPT = 9;
/** The machine-wide weight needs this many cards of the last 24 hours, else the list price holds (fail closed). */
export const MACHINE_WEIGHT_MIN_CARDS = 5;
export const MACHINE_WEIGHT_WINDOW_MS = 24 * 60 * 60_000;
/** With no idle baseline the session peak is the only measure: under this many readings it is no vote. */
export const MEASURED_WEIGHT_MIN_READINGS = 3;
/** Never under one CLI agent's measured peak, whatever the subtraction says. */
export const MEASURED_WEIGHT_FLOOR_GB = CLI_AGENT_PEAK_GB;
/** Idle readings the baseline is the median of. */
const BASELINE_KEPT = 5;
/** An idle reading older than this no longer describes the server under a turn. */
const BASELINE_MAX_AGE_MS = 6 * 60 * 60_000;

/** A local turn in flight at the instant of the reading. */
export interface WeighedTurn {
  taskId: string;
  projectId: string;
}

interface CardWeight { taskId: string; gb: number; at: number }

/** Where the votes outlive the process; a failing read or write leaves the ledger in memory. */
export interface CardWeightStore {
  load(): string | null;
  save(text: string): void;
}

export function fileCardWeightStore(path: string): CardWeightStore {
  return {
    load: () => { try { return readFileSync(path, "utf8"); } catch { return null; } },
    // Nothing else creates `<app data>/data`: without this every save failed and a restart lost the votes.
    save: (text) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileAtomic(path, text);
    },
  };
}

/** The saved ledger, entry by entry: anything malformed is no vote. */
function parseVotes(text: string | null): Map<string, CardWeight[]> {
  const boards = new Map<string, CardWeight[]>();
  try {
    for (const [projectId, list] of Object.entries(JSON.parse(text ?? "{}") as Record<string, CardWeight[]>)) {
      const valid = list.filter((c) => typeof c?.taskId === "string" && Number.isFinite(c.gb) && c.gb >= 0 && Number.isFinite(c.at));
      boards.set(projectId, valid.slice(-MEASURED_WEIGHT_KEPT));
    }
  } catch { /* unreadable: start empty, which prices as before */ }
  return boards;
}

function median(values: readonly number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

/** The 90th percentile, linearly interpolated: with ten cards one heavy outlier still lifts it. */
function percentile90(values: readonly number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const pos = 0.9 * (v.length - 1);
  const lo = Math.floor(pos);
  return lo + 1 < v.length ? v[lo]! + (v[lo + 1]! - v[lo]!) * (pos - lo) : v[lo]!;
}

export function createCardWeightMeter(deps: {
  now?: () => number;
  /** The peak of the card's pre-review checks in GB, or null when none ran (`cardMemPeakGB`). */
  checkPeakGB?: (taskId: string) => number | null;
  /** The peak of the card's whole session in GB (`card-live-weight.ts`), or null when read fewer than `minReadings` times. */
  livePeakGB?: (taskId: string, minReadings: number) => number | null;
  store?: CardWeightStore;
} = {}) {
  const now = deps.now ?? Date.now;
  const idle: { gb: number; at: number }[] = [];
  /** `gb` is the card's highest tree reading, or null while no baseline let the tree weigh it. */
  const running = new Map<string, { projectId: string; gb: number | null }>();
  const boards = parseVotes(deps.store?.load() ?? null);

  function persist(): void {
    try { deps.store?.save(JSON.stringify(Object.fromEntries(boards))); } catch (err) {
      console.warn("[card-weight] votes not saved", err); // memory only until a save goes through
    }
  }

  function baselineGB(at: number): number | null {
    while (idle.length > 0 && at - idle[0]!.at > BASELINE_MAX_AGE_MS) idle.shift();
    return idle.length > 0 ? median(idle.map((r) => r.gb)) : null;
  }

  /** A clamped statistic of the recent votes (tree or check peak, the higher), or null under the minimum count. */
  function priced(
    cards: readonly CardWeight[],
    rule: { windowMs: number; minCards: number; stat: (weights: readonly number[]) => number } =
      { windowMs: MEASURED_WEIGHT_WINDOW_MS, minCards: MEASURED_WEIGHT_MIN_CARDS, stat: median },
  ): number | null {
    const since = now() - rule.windowMs;
    const recent = cards.filter((c) => c.at >= since);
    if (recent.length < rule.minCards) return null;
    let raised = false;
    const weights = recent.map((c) => {
      let checks: number | null = null;
      try { checks = deps.checkPeakGB?.(c.taskId) ?? null; } catch { /* no check peak: the tree alone */ }
      // Check peaks are lost at a restart and arrive after the turn ended: fold them into the saved vote.
      if (checks != null && Number.isFinite(checks) && checks > c.gb) {
        c.gb = checks;
        raised = true;
      }
      return c.gb;
    });
    if (raised) persist();
    return Math.min(AGENT_COST_CEILING_MEM_GB, Math.max(MEASURED_WEIGHT_FLOOR_GB, rule.stat(weights)));
  }

  return {
    /** One reading of the server tree, with the local turns in flight at that instant. */
    sample(treeGB: number | null, turns: readonly WeighedTurn[]): void {
      if (treeGB == null || !Number.isFinite(treeGB) || treeGB <= 0) return;
      const at = now();
      if (turns.length === 0) {
        idle.push({ gb: treeGB, at });
        if (idle.length > BASELINE_KEPT) idle.shift();
        return;
      }
      // No baseline (restart with cards in flight, a queue never idle): the tree
      // weighs nothing, but the card is still tracked so its session peak can vote.
      const base = baselineGB(at);
      const each = base == null ? null : Math.max(0, treeGB - base) / turns.length;
      for (const { taskId, projectId } of turns) {
        const seen = running.get(taskId)?.gb ?? null;
        running.set(taskId, { projectId, gb: each == null ? seen : Math.max(seen ?? 0, each) });
      }
    },

    /** The turn ended: its highest reading becomes one vote on its board. A turn never measured is no vote. */
    finish(taskId: string): void {
      const card = running.get(taskId);
      if (!card) return;
      running.delete(taskId);
      // The server tree cannot see a CLI session (it is not our child): its own
      // measured peak, when read, is the vote too.
      const blind = card.gb == null; // no idle baseline ever weighed this turn
      let live: number | null = null;
      try { live = deps.livePeakGB?.(taskId, blind ? MEASURED_WEIGHT_MIN_READINGS : 1) ?? null; } catch { /* unread: the tree alone */ }
      const session = live != null && Number.isFinite(live) && live > 0 ? live : null;
      if (card.gb == null && session == null) return;
      // A turn the tree could not weigh never lowers the vote already saved: its
      // session peak misses what the card took when it really ran.
      const saved = blind ? (boards.get(card.projectId)?.find((c) => c.taskId === taskId)?.gb ?? 0) : 0;
      const gb = Math.max(card.gb ?? 0, session ?? 0, saved);
      const list = (boards.get(card.projectId) ?? []).filter((c) => c.taskId !== taskId);
      list.push({ taskId, gb, at: now() });
      if (list.length > MEASURED_WEIGHT_KEPT) list.splice(0, list.length - MEASURED_WEIGHT_KEPT);
      boards.set(card.projectId, list);
      persist();
    },

    /** The board's measured weight in GB, or null while it has too few recent cards. */
    measuredGB(projectId: string | null | undefined): number | null {
      if (!projectId) return null;
      return priced(boards.get(projectId) ?? []);
    },

    /**
     * The weight of a card on THIS machine, whatever its board: the 90th
     * percentile of every board's votes of the last 24 hours, or null under
     * five. It prices the machine-wide verdict, which has no board in hand: a
     * median would under-price half the cards by definition, and a heavy card
     * or an unmeasured standard board must still fit the line it starts on.
     */
    machineMeasuredGB(): number | null {
      return priced([...boards.values()].flat(), { windowMs: MACHINE_WEIGHT_WINDOW_MS, minCards: MACHINE_WEIGHT_MIN_CARDS, stat: percentile90 });
    },
  };
}
