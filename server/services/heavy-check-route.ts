/**
 * THE HEAVY CHECKS GO WHERE THE MAC IS NOT, UNLESS THEY MEASURED LIGHT.
 *
 * A card's delivery runs its local checks in its worktree, on the owner's Mac.
 * Most are scans that cost seconds and little memory; a few (the unit suite,
 * the e2e, a build) are what took one card's tree to 1.5-11 GB (card 709a23c4,
 * 15/09/2026). Those already have a second home: the pull request CI, read by
 * the CI evidence rows (`ci-evidence.ts`, KANBAN-84), where the card waits with
 * no process alive between two polls.
 *
 * THE RULE. A check stays local only when its measured median peak, over its
 * last completed runs on this machine, is below `HEAVY_CHECK_LOCAL_MAX_GB`. A
 * check that is heavy by kind (unit, e2e, build) and has not been measured yet
 * is presumed heavy (fail closed: the Mac is what is protected); a check of any
 * other kind is presumed light and is measured the first time it runs. A heavy
 * check moves only to a CI row of ITS kind that the board ALREADY declares: the
 * board chose to push and open a draft pull request, this module never decides
 * that for it. Without one, the check stays local, behind the memory floor
 * that already gates every local command, and the queue says so.
 *
 * The peaks are per command line, recorded by the round runner
 * (`review-checks.ts`) at the end of each command that completed: a cut command
 * measured half of itself, and is not a sample.
 */
import { E2E_CI_CHECK, UNIT_CI_CHECK, isCiEvidenceCheck, type ReviewCheck } from "../../shared/board";
import type { HeavyCheckEntry, HeavyCheckQueueView } from "../../shared/card-live-weight";

/**
 * 1 GB. A card at rest is ~50 MB and an agent turn host ~45 MB; the light gates
 * (lint, static rails) stay well under; one unit shard was measured at ~1.5 GB.
 * Env `TOPICS_HEAVY_CHECK_LOCAL_MAX_GB` overrides it for a machine with room.
 */
export const HEAVY_CHECK_LOCAL_MAX_GB_DEFAULT = 1;
/** Completed runs a check needs before its median decides. Below: the presumption by kind. */
export const HEAVY_CHECK_MIN_SAMPLES = 3;
/** Runs kept per check. */
const PEAKS_KEPT = 9;

export type HeavyKind = "unit" | "e2e" | "build";

export function heavyCheckLocalMaxGB(env: Record<string, string | undefined> = process.env): number {
  const v = Number(env.TOPICS_HEAVY_CHECK_LOCAL_MAX_GB);
  return Number.isFinite(v) && v > 0 ? v : HEAVY_CHECK_LOCAL_MAX_GB_DEFAULT;
}

/** The heavy kind of a command, by what it runs; null for everything else. A CI row is not a command. */
export function heavyKindOf(check: ReviewCheck): HeavyKind | null {
  if (isCiEvidenceCheck(check)) return null;
  const cmd = check.cmd;
  if (/\b(?:test:e2e[\w:-]*|playwright\s+test|check:e2e[\w-]*)\b/.test(cmd)) return "e2e";
  if (/\b(?:test:unit[\w:-]*|test:touched|bun\s+test)\b/.test(cmd)) return "unit";
  if (/\b(?:run\s+build[\w:-]*|build-client)\b/.test(cmd)) return "build";
  return null;
}

/** The CI row that measures the same kind, when there is one. Builds have no well-known row. */
function ciRowFor(kind: HeavyKind): ReviewCheck | null {
  if (kind === "unit") return UNIT_CI_CHECK;
  if (kind === "e2e") return E2E_CI_CHECK;
  return null;
}

const peaks = new Map<string, number[]>();

/** One completed local run of `cmd` peaked at `gb`. */
export function recordCheckPeak(cmd: string, gb: number): void {
  if (!cmd || !Number.isFinite(gb) || gb <= 0) return;
  const list = peaks.get(cmd) ?? [];
  list.push(gb);
  if (list.length > PEAKS_KEPT) list.splice(0, list.length - PEAKS_KEPT);
  peaks.set(cmd, list);
}

/** Median of the kept peaks of `cmd`, GB, or null under the minimum count. */
export function checkP50PeakGB(cmd: string): number | null {
  const list = peaks.get(cmd);
  if (!list || list.length < HEAVY_CHECK_MIN_SAMPLES) return null;
  const v = [...list].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

export interface CheckRoute {
  check: ReviewCheck;
  where: "local" | "offloaded" | "local-no-offload";
  /** The CI row the verdict is read from, when offloaded. */
  via?: ReviewCheck;
  p50GB: number | null;
  why: "measured-light" | "presumed-light" | "measured-heavy" | "presumed-heavy";
}

/** Where one local check runs, given the CI rows the board declares. */
export function routeCheck(check: ReviewCheck, declared: readonly ReviewCheck[], maxGB: number, p50: (cmd: string) => number | null = checkP50PeakGB): CheckRoute {
  const measured = p50(check.cmd);
  const kind = heavyKindOf(check);
  if (measured != null && measured < maxGB) return { check, where: "local", p50GB: measured, why: "measured-light" };
  if (measured == null && kind == null) return { check, where: "local", p50GB: null, why: "presumed-light" };
  const why = measured != null ? "measured-heavy" : "presumed-heavy";
  const row = kind ? ciRowFor(kind) : null;
  if (row && declared.some((c) => c.cmd.trim() === row.cmd)) return { check, where: "offloaded", via: row, p50GB: measured, why };
  return { check, where: "local-no-offload", p50GB: measured, why };
}

/**
 * The round's list with every heavy check that has a declared CI row of its
 * kind taken out: that row already gives its verdict. Returns the routes too,
 * for the note on the card and the queue on the board.
 */
export function routeHeavyChecks(checks: readonly ReviewCheck[], maxGB: number = heavyCheckLocalMaxGB(), p50?: (cmd: string) => number | null): { checks: ReviewCheck[]; routes: CheckRoute[] } {
  const declaredCi = checks.filter(isCiEvidenceCheck);
  const routes = checks.filter((c) => !isCiEvidenceCheck(c)).map((c) => routeCheck(c, declaredCi, maxGB, p50));
  const out = checks.filter((c) => !routes.some((r) => r.where === "offloaded" && r.check.cmd === c.cmd));
  return { checks: out, routes };
}

/** The card note for the checks that left the Mac, or null when none did. */
export function offloadNote(routes: readonly CheckRoute[], maxGB: number): string | null {
  const moved = routes.filter((r) => r.where === "offloaded");
  if (!moved.length) return null;
  const items = moved.map((r) => `\`${r.check.name}\` → \`${r.via!.name}\` (${r.p50GB == null ? "non ancora misurato, pesante per tipo" : `picco mediano ${r.p50GB.toFixed(1)} GB`})`); // allow-italian: board notes are written in Italian like every other service comment
  return `Check pesanti fuori dal Mac (soglia ${maxGB} GB): ${items.join(", ")}. Il verdetto lo dà la CI della PR; qui non gira niente mentre la card aspetta.`; // allow-italian: board notes are written in Italian like every other service comment
}

/**
 * A delivery round's list after the heavy checks left (the delivery route's one
 * call): the touched-tests command, kept apart by that route, is dropped too
 * when it went to CI; the card gets the note; the board's queue gets the rows.
 * A note that cannot be written never stops the round.
 */
export function routeDeliveryChecks(
  taskId: string,
  checks: readonly ReviewCheck[],
  touched: ReviewCheck | null,
  note: (content: string) => void,
  maxGB: number = heavyCheckLocalMaxGB(),
): { checks: ReviewCheck[]; touched: ReviewCheck | null } {
  const routed = routeHeavyChecks(checks, maxGB);
  markOffloaded(taskId, routed.routes);
  const text = offloadNote(routed.routes, maxGB);
  if (text) { try { note(text); } catch { /* a trace, not the gate */ } }
  return { checks: routed.checks, touched: touched && routed.checks.some((c) => c.cmd === touched.cmd) ? touched : null };
}

// ── The queue the board shows ────────────────────────────────────────────────

const offloaded = new Map<string, { taskId: string; name: string; p50GB: number | null }>();

/** The round of `taskId` handed these checks to CI; replaces what the card had. */
export function markOffloaded(taskId: string, routes: readonly CheckRoute[]): void {
  for (const k of [...offloaded.keys()]) if (k.startsWith(`${taskId}\u0000`)) offloaded.delete(k);
  for (const r of routes) if (r.where === "offloaded") offloaded.set(`${taskId}\u0000${r.check.cmd}`, { taskId, name: r.check.name, p50GB: r.p50GB });
}

/** The round of `taskId` is over: its offloaded checks leave the queue. */
export function clearOffloaded(taskId: string): void {
  for (const k of [...offloaded.keys()]) if (k.startsWith(`${taskId}\u0000`)) offloaded.delete(k);
}

/** A local check run alive now, as the check registry knows it. */
export interface LiveCheckRun { taskId?: string; name: string; cmd?: string; treeKB?: number }

/** The board's view: local runs with their trees, and the offloaded checks waiting on CI. */
export function heavyCheckQueueView(local: readonly LiveCheckRun[], maxGB: number = heavyCheckLocalMaxGB()): HeavyCheckQueueView {
  const entries: HeavyCheckEntry[] = [];
  let localMB = 0;
  for (const r of local) {
    if (!r.taskId) continue;
    const mb = r.treeKB ? Math.round((r.treeKB * 1024) / 1e6) : null;
    localMB += mb ?? 0;
    const p50 = r.cmd ? checkP50PeakGB(r.cmd) : null;
    entries.push({ taskId: r.taskId, name: r.name, where: "local", memMB: mb, p50PeakMB: p50 == null ? null : Math.round(p50 * 1000) });
  }
  for (const o of offloaded.values()) {
    entries.push({ taskId: o.taskId, name: o.name, where: "offloaded", memMB: null, p50PeakMB: o.p50GB == null ? null : Math.round(o.p50GB * 1000) });
  }
  return { entries, localMB, localMaxMB: Math.round(maxGB * 1000) };
}

/** @internal Test seam. */
export function _resetHeavyChecks(): void {
  peaks.clear();
  offloaded.clear();
}
