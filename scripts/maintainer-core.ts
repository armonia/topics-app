/**
 * Generic core of a single supervision loop. A caller reads its own signals (machines, CI,
 * disks...) into `Finding`s; this core decides what to do: a safe cure, or one fault card per
 * key (opened once the fault lasted long enough, refreshed while it lasts, closed when the
 * signal turns green). It knows no machine, no board and no host: effects go through `act`.
 * `deadManSwitch` flags a loop whose heartbeat went silent.
 */
export interface Finding {
  key: string;
  title: string;
  facts: string;
  /** consecutive rounds before acting */
  persist?: number;
  /** wall-clock minutes the fault must also last */
  minMinutes?: number;
  /** a safe, already decided cure: applied instead of opening a card */
  cure?: { kind: string; target: string };
  /** when set, the fault also needs a person's decision */
  decision?: string;
}

export interface MaintainerState {
  open: Record<string, { since: number; updated: number }>;
  streak: Record<string, number>;
  first: Record<string, number>;
}

export type Action =
  | { kind: "card"; key: string; title: string; description: string; update?: boolean }
  | { kind: "resolved"; key: string; note: string }
  | { kind: "ask"; key: string; title: string; why: string }
  | { kind: "cure"; cure: string; target: string; command?: string[]; log?: string };

export const CARD_PREFIX = "fault-maint-";
export const REFRESH_HOURS = 6;

export function emptyState(): MaintainerState {
  return { open: {}, streak: {}, first: {} };
}

export function processFindings(
  findings: Finding[],
  state: MaintainerState,
  nowSec: number,
  act: (a: Action) => void,
  dry = false,
): string[] {
  const keys = new Set(findings.map((f) => f.key));
  for (const d of [state.streak, state.first]) for (const k of Object.keys(d)) if (!keys.has(k)) delete d[k];
  const said: string[] = [];
  for (const k of Object.keys(state.open)) {
    if (keys.has(k)) continue;
    said.push(`recovered: ${k}`);
    if (!dry) {
      act({ kind: "resolved", key: CARD_PREFIX + k, note: "The signal is back to green." });
      delete state.open[k];
    }
  }
  for (const f of findings) {
    state.streak[f.key] = (state.streak[f.key] ?? 0) + 1;
    state.first[f.key] ??= nowSec;
    if ((state.streak[f.key] as number) < (f.persist ?? 1)) continue;
    if (nowSec - (state.first[f.key] as number) < (f.minMinutes ?? 0) * 60) continue;
    if (f.cure) {
      said.push(`cure: ${f.cure.kind} ${f.cure.target} (${f.title})`);
      if (!dry) act({ kind: "cure", cure: f.cure.kind, target: f.cure.target });
      continue;
    }
    const open = state.open[f.key];
    const description = `${f.facts}\n\nOpened by the maintainer loop; it closes by itself when the signal turns green.`;
    if (!open) {
      said.push(`card: ${f.title}`);
      if (dry) continue;
      act({ kind: "card", key: CARD_PREFIX + f.key, title: f.title, description });
      if (f.decision) act({ kind: "ask", key: `maint-${f.key}`, title: f.title, why: f.decision });
      state.open[f.key] = { since: nowSec, updated: nowSec };
    } else if (nowSec - open.updated >= REFRESH_HOURS * 3600) {
      said.push(`updated: ${f.title}`);
      if (dry) continue;
      const hours = Math.round((nowSec - open.since) / 3600);
      act({ kind: "card", key: CARD_PREFIX + f.key, title: f.title, description: `${description}\n\nLasting ${hours} hours.`, update: true });
      open.updated = nowSec;
    }
  }
  return said;
}

/** Returns the actions to take when the heartbeat is older than `maxMinutes`. */
export function deadManSwitch(beatAgeMinutes: number, maxMinutes: number, label = "maintainer"): Action[] {
  if (beatAgeMinutes <= maxMinutes) return [];
  const since = Number.isFinite(beatAgeMinutes) ? `has not run for ${Math.round(beatAgeMinutes)} minutes` : "has no heartbeat file";
  const why = `The ${label} loop ${since}: nobody is watching.`;
  return [
    { kind: "card", key: `${CARD_PREFIX}stopped`, title: `The ${label} loop is stopped`, description: why, update: true },
    { kind: "ask", key: "maint-stopped", title: `The ${label} loop is stopped`, why },
  ];
}

/** Cure kind for a runner whose worker outlives a job GitHub already closed. */
export const RESTART_RUNNER = "restart-runner";
export const ORPHAN_PREFIX = "ci-orfano-";

/**
 * Finding for a node runner that keeps a worker on a job already closed on GitHub (stuck listener).
 * The cure is a restart of that one runner after two rounds, and only when GitHub shows it no open
 * job: a restart would kill real work. `openJobs` is read by the caller; null means "unknown" and
 * counts as busy.
 */
export function orphanRunnerFinding(runner: string, openJobs: number | null): Finding | null {
  if (openJobs !== 0) return null;
  return {
    key: ORPHAN_PREFIX + runner,
    title: `Runner ${runner} holds a worker on a closed job`,
    facts: `Runner.Worker alive on ${runner} while GitHub lists no open job for it.`,
    persist: 2,
    cure: { kind: RESTART_RUNNER, target: runner },
  };
}

/** Command and log line that apply a cure; only `restart-runner` on a plain unit instance is known. */
export function cureCommand(cure: string, target: string): { command: string[]; log: string } | null {
  if (cure !== RESTART_RUNNER || !/^[A-Za-z0-9._-]+$/.test(target)) return null;
  const unit = `ci-runner@${target}`;
  return { command: ["systemctl", "restart", unit], log: `restarted ${unit}: orphan worker on a job closed on GitHub` };
}
